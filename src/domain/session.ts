// src/session.ts
// Manages TorrentBD session cookies using CloakBrowser persistent context for stealth authentication.
// Handles Cloudflare bypass, reCAPTCHA v3, and TOTP 2FA.

import { launchPersistentContext } from "cloakbrowser";
import type { BrowserContext, Page } from "playwright-core";
import { TOTP } from "otpauth";
import { config } from "../core/config";
import { runtimeStatus } from "../core/status";
import { notify } from "../core/notify";
import { metrics } from "../core/metrics";
import { logger, safeError } from "../core/logger";

interface SessionCookie {
  name: string;
  value: string;
  expires?: number;
  domain?: string;
  path?: string;
}

interface Session {
  cookies: SessionCookie[];
  userAgent: string;
}

const CLOAK_FINGERPRINT = "12345";
const TOTP_PERIOD_SECONDS = 30;
const TOTP_HEADROOM_SECONDS = 5;

// TorrentBD's real auth cookie is `ts_argon`. `user`/`x_auth` are kept for
// compatibility with older site versions and profiles.
export const SESSION_COOKIE_NAMES = ["ts_argon", "user", "x_auth"] as const;

let session: Session | null = null;
let forceLogin = false;
let sessionSyncInProgress: Promise<void> | null = null;
let loginCooldownUntil = 0;
let generation = 0;
let profileUnusable = false;
let activeContext: BrowserContext | null = null;

function tbdHost(): string {
  try {
    return new URL(config.tbdBaseUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "torrentbd.net";
  }
}

/** Only forward cookies belonging to the TorrentBD origin, never third-party ones. */
function isTbdCookie(cookie: SessionCookie): boolean {
  if (!cookie.domain) return true;
  const domain = cookie.domain.toLowerCase().replace(/^\./, "");
  const host = tbdHost();
  return domain === host || domain.endsWith(`.${host}`);
}

export function hasSessionCookie(
  cookies: Array<{ name: string; value: string }>,
): boolean {
  return cookies.some(
    (c) =>
      (SESSION_COOKIE_NAMES as readonly string[]).includes(c.name) &&
      Boolean(c.value),
  );
}

export function getSessionCookieNames(
  cookies: Array<{ name: string; value?: string }>,
): string[] {
  return cookies
    .filter((cookie) =>
      (SESSION_COOKIE_NAMES as readonly string[]).includes(cookie.name),
    )
    .map((cookie) => cookie.name);
}

export function shouldReuseStoredCookies(
  cookies: Array<{ name: string; value: string }>,
  isForceLogin = false,
): boolean {
  if (isForceLogin) return false;
  return hasSessionCookie(cookies);
}

function generateTotp(): string {
  const totp = new TOTP({
    secret: config.tbdTotpSecret,
    algorithm: "SHA1",
    digits: 6,
    period: TOTP_PERIOD_SECONDS,
  });
  return totp.generate();
}

/** Avoid a code that expires while the AJAX round trip is still in flight. */
async function generateFreshTotp(): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const remaining = TOTP_PERIOD_SECONDS - (nowSec % TOTP_PERIOD_SECONDS);
  if (remaining < TOTP_HEADROOM_SECONDS) {
    await new Promise((resolve) => setTimeout(resolve, (remaining + 1) * 1000));
  }
  return generateTotp();
}

export function cookiesToHeader(cookies: SessionCookie[]): string {
  return cookies
    .filter(isTbdCookie)
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Scope all reads to the TorrentBD origin so third-party cookies stay in the profile. */
function getTbdCookies(context: BrowserContext): Promise<SessionCookie[]> {
  return context.cookies([config.tbdBaseUrl]) as Promise<SessionCookie[]>;
}

/**
 * Wait for a Cloudflare interstitial to clear and the page target to become
 * usable. When the browser's timezone matches the visitor's IP, the
 * interstitial clears on its own. Synthetic clicks/reloads inside the
 * challenge only add automation-like traffic and can prevent it from clearing.
 */
async function waitUntilResolved(
  isTargetResolved: () => Promise<boolean>,
  maxWaitMs = 45000,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (await isTargetResolved()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return isTargetResolved();
}

/** Submit TOTP once, waiting for either the home redirect or an error message. */
async function submitTotp(page: Page, code: string): Promise<string | null> {
  await page.fill("#otp", code);
  await page.click("#submit-btn");
  await page
    .waitForFunction(
      () =>
        window.location.pathname === "/" ||
        !!document.getElementById("error-message")?.innerText?.trim(),
      null,
      { timeout: 20000 },
    )
    .catch(() => {});
  if (!page.url().includes("account-login.php")) return null;
  const error = await page
    .locator("#error-message")
    .textContent({ timeout: 1000 })
    .catch(() => null);
  return error?.trim() || null;
}

async function syncSession(): Promise<void> {
  if (profileUnusable) {
    throw new Error(
      "[session] The persistent profile is locked by an unclean browser shutdown. " +
        "Delete the CLOAK_PROFILE_DIR volume or restart the container.",
    );
  }
  runtimeStatus.setSessionState("checking");
  runtimeStatus.record("info", "Opening CloakBrowser persistent profile...");
  const isHeadless = process.env.HEADLESS === "true" || !process.env.DISPLAY;
  const context = await launchPersistentContext({
    userDataDir: config.cloakProfileDir,
    headless: isHeadless,
    timezone: config.browserTimeZone,
    licenseKey: config.cloakLicenseKey || undefined,
    args: [
      "--no-sandbox",
      `--fingerprint=${CLOAK_FINGERPRINT}`,
      "--fingerprint-platform=windows",
    ],
  });
  activeContext = context;

  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const page = context.pages()[0] || (await context.newPage());
    const userAgent = await page.evaluate(() => navigator.userAgent);

    const storedCookies = await getTbdCookies(context);
    if (!forceLogin && shouldReuseStoredCookies(storedCookies, forceLogin)) {
      runtimeStatus.record(
        "info",
        "Verifying stored session cookies from persistent profile...",
      );
      try {
        await page.goto(`${config.tbdBaseUrl}/`, {
          waitUntil: "domcontentloaded",
          timeout: 25000,
        });
        await waitUntilResolved(
          async () => {
            const title = await page.title();
            return !title.includes("Just a moment");
          },
          15000,
        );
        const currentUrl = page.url();
        const title = await page.title();
        // A positive login-form signal is safer than relying on cookie names or
        // a specific username: if the site markup changes we simply keep using
        // the stored cookies instead of re-authenticating forever.
        const loginFormVisible = await page
          .locator("#username")
          .isVisible()
          .catch(() => false);
        const isValid =
          !currentUrl.includes("account-login.php") &&
          !title.includes("Just a moment") &&
          !loginFormVisible;

        if (isValid) {
          runtimeStatus.record(
            "info",
            "Stored session cookies verified successfully.",
          );
          session = { cookies: await getTbdCookies(context), userAgent };
          runtimeStatus.setSessionState("authenticated");
          return;
        }
        runtimeStatus.record(
          "warn",
          "Stored session expired or challenged; re-authenticating...",
        );
      } catch (err) {
        runtimeStatus.record(
          "warn",
          `Stored session check failed (${safeError(err)}); re-authenticating...`,
        );
      }
    }

    runtimeStatus.setSessionState("authenticating");
    runtimeStatus.record(
      "info",
      forceLogin
        ? "Session expired: clearing cookies and re-authenticating..."
        : "No stored session: performing initial login...",
    );
    for (const name of getSessionCookieNames(storedCookies)) {
      await context.clearCookies({ name });
    }

    const loginUrl = `${config.tbdBaseUrl}/account-login.php?returnto=%2F`;
    await page.goto(loginUrl, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    // Wait for the Cloudflare interstitial to clear and the login form to render.
    const usernameVisible = await waitUntilResolved(
      async () => {
        try {
          const el = await page.$("#username");
          if (!el) return false;
          return await el.isVisible();
        } catch {
          // Execution context destroyed mid-navigation — treat as not resolved yet
          return false;
        }
      },
      45000,
    );
    if (!usernameVisible) {
      throw new Error(
        "[session] Login form (#username) did not appear after 45s — Cloudflare challenge did not clear",
      );
    }
    // Ensure Google reCAPTCHA v3 script is loaded and ready
    await page.waitForFunction(
      () => {
        // SAFETY: grecaptcha is dynamically injected on window by Google reCAPTCHA script
        const win = window as unknown as {
          grecaptcha?: { execute?: () => void };
        };
        return typeof win.grecaptcha?.execute === "function";
      },
      null,
      { timeout: 30000 },
    );

    // Phase 1: fill credentials and submit
    runtimeStatus.record("info", "Submitting credentials (Phase 1)...");
    await page.fill("#username", config.tbdUsername);
    await page.fill("#password", config.tbdPassword);
    await page.click("#submit-btn");

    // Wait for Phase 1 AJAX response (unhidden #otp-container or error message)
    await page.waitForFunction(
      () => {
        const err = document.getElementById("error-message")?.innerText?.trim();
        if (err) return true;
        const otpContainer = document.getElementById("otp-container");
        return otpContainer && !otpContainer.classList.contains("hidden");
      },
      null,
      { timeout: 30000 },
    );

    const errorText = await page.textContent("#error-message");
    if (errorText?.trim()) {
      throw new Error(`[session] Phase 1 failed: ${errorText.trim()}`);
    }

    // Phase 2: submit TOTP, retrying once in the next period if it was rejected.
    runtimeStatus.record("info", "Submitting TOTP (Phase 2)...");
    let phase2Error: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      phase2Error = await submitTotp(page, await generateFreshTotp());
      if (!phase2Error) break;
      if (attempt === 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        const untilNext = TOTP_PERIOD_SECONDS - (nowSec % TOTP_PERIOD_SECONDS);
        runtimeStatus.record("warn", "TOTP rejected; retrying in the next period.");
        await new Promise((resolve) => setTimeout(resolve, (untilNext + 1) * 1000));
      }
    }
    if (phase2Error) {
      throw new Error(`[session] Phase 2 failed: ${phase2Error}`);
    }

    const cookies = await getTbdCookies(context);
    if (!hasSessionCookie(cookies)) {
      throw new Error(
        "[session] Login failed — session cookies not found after Phase 2.",
      );
    }

    session = { cookies, userAgent };
    forceLogin = false;
    runtimeStatus.markLogin();
    metrics.login();
    logger.info("session", "Login successful.");
    runtimeStatus.record("info", "Session established and profile persisted.");
  } catch (err) {
    runtimeStatus.setSessionState("error");
    runtimeStatus.record("error", `[session] Error: ${safeError(err)}`);
    throw err;
  } finally {
    // A timed-out close can leave Chromium running and holding the profile lock.
    // Mark the profile unusable so the next attempt fails loudly instead of
    // silently launching into a locked profile.
    try {
      await Promise.race([
        context.close(),
        new Promise<void>((_, reject) => {
          closeTimer = setTimeout(
            () => reject(new Error("context.close() timeout")),
            10000,
          );
        }),
      ]);
    } catch (closeErr) {
      profileUnusable = true;
      logger.error("session", `Could not close browser cleanly: ${safeError(closeErr)}`);
      runtimeStatus.record(
        "error",
        "Browser profile may be locked; restart required before another login.",
      );
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
      activeContext = null;
    }
  }
}

/** Shared single-flight login with a short cooldown after failures. */
async function ensureSession(): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (session) return;
    const cooldownMs = loginCooldownUntil - Date.now();
    if (cooldownMs > 0) {
      throw new Error(
        `[session] Login cooldown active for another ${Math.ceil(cooldownMs / 1000)}s after a failed attempt`,
      );
    }
    const myGeneration = generation;
    if (!sessionSyncInProgress) {
      sessionSyncInProgress = syncSession()
        .then(() => {
          if (myGeneration === generation) loginCooldownUntil = 0;
        })
        .catch((err) => {
          if (myGeneration === generation) {
            loginCooldownUntil = Date.now() + config.loginFailureCooldownMs;
          }
          throw err;
        })
        .finally(() => {
          sessionSyncInProgress = null;
        });
    }
    await sessionSyncInProgress;
    if (session) return;
    if (myGeneration === generation) break;
  }
  throw new Error("[session] Failed to establish session");
}

export async function getSessionHeaders(): Promise<Record<string, string>> {
  // Proactive expiry: re-login if any auth cookie expires within 5 minutes
  if (session) {
    const nowSec = Date.now() / 1000;
    const expiringSoon = session.cookies.some(
      (c) =>
        (SESSION_COOKIE_NAMES as readonly string[]).includes(c.name) &&
        c.expires !== undefined &&
        c.expires > 0 &&
        c.expires - nowSec < 300,
    );
    if (expiringSoon) {
      runtimeStatus.record(
        "warn",
        "Auth cookie expiring soon — proactively re-authenticating.",
      );
      invalidateSession();
    }
  }

  await ensureSession();
  if (!session) {
    throw new Error("[session] Failed to establish session");
  }
  return {
    Cookie: cookiesToHeader(session.cookies),
    "User-Agent": session.userAgent,
  };
}

export function invalidateSession(): void {
  generation += 1;
  runtimeStatus.record(
    "warn",
    "Session invalidated — will re-login on next request.",
  );
  notify("[TorrentBD] Session expired — re-login triggered");
  session = null;
  forceLogin = true;
}

/** Close the browser on graceful shutdown so the profile lock is released. */
export async function closeSessionContext(): Promise<void> {
  session = null;
  const current = activeContext;
  activeContext = null;
  if (!current) return;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      current.close(),
      new Promise((_, reject) => {
        closeTimer = setTimeout(
          () => reject(new Error("browser close timeout")),
          5000,
        );
      }),
    ]);
  } catch (err) {
    logger.warn("session", `Browser close failed: ${safeError(err)}`);
  } finally {
    if (closeTimer) clearTimeout(closeTimer);
  }
}
