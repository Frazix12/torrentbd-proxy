// src/health-check.ts
// Runs automated feature tests periodically and updates dashboard status.

import { config } from "../core/config";
import { runtimeStatus, type FeatureState } from "../core/status";
import { getSessionHeaders, SESSION_COOKIE_NAMES } from "./session";
import {
  searchTorrents,
  browseTorrents,
  checkDownloadConnectivity,
} from "./tbd-client";
import { parseSearchResults, parseBrowseResults } from "./parser";
import { buildCapsXml } from "./torznab";
import { notify } from "../core/notify";
import { logger, safeError } from "../core/logger";

const consecutiveFailures = new Map<string, number>();
const notifiedFailures = new Set<string>();

function setFeatureResult(
  id: string,
  name: string,
  startedAt: number,
  ok: boolean,
  details: string,
  latencyMs?: number,
  alert = false,
): void {
  const status: FeatureState = ok ? "operational" : "failing";
  runtimeStatus.setFeatureStatus(id, {
    status,
    latencyMs: latencyMs ?? Date.now() - startedAt,
    lastCheckedAt: new Date().toISOString(),
    details,
  });

  if (ok) {
    consecutiveFailures.set(id, 0);
    if (notifiedFailures.delete(id)) {
      notify(`[TorrentBD] Feature "${name}" recovered.`);
    }
    return;
  }

  const failures = (consecutiveFailures.get(id) ?? 0) + 1;
  consecutiveFailures.set(id, failures);
  // Alert only after two consecutive failures to avoid flapping on a single
  // transient upstream timeout.
  if (alert && failures >= 2 && !notifiedFailures.has(id)) {
    notifiedFailures.add(id);
    notify(`[TorrentBD] Feature "${name}" is failing: ${details}`);
  }
}

export async function runAllFeatureChecks(): Promise<void> {
  logger.info("health-check", "Starting automated feature verification");

  // 1. Session & Cloudflare Clearance — validate cookies AND session state.
  const sessionStart = Date.now();
  try {
    const headers = await getSessionHeaders();
    const hasAuthCookie = SESSION_COOKIE_NAMES.some((name) =>
      headers.Cookie?.includes(`${name}=`),
    );
    const state = runtimeStatus.snapshot().sessionState;
    if (!hasAuthCookie) {
      throw new Error("Missing auth cookies in session");
    }
    if (state !== "authenticated") {
      throw new Error(`Session state is "${state}"`);
    }
    setFeatureResult(
      "session",
      "session",
      sessionStart,
      true,
      "Authenticated & Cloudflare clearance active",
    );
  } catch (err) {
    setFeatureResult(
      "session",
      "session",
      sessionStart,
      false,
      safeError(err),
      undefined,
      true,
    );
  }

  // 2. Torznab Capabilities
  const capsStart = Date.now();
  try {
    const xml = buildCapsXml();
    if (!xml.includes("<caps>") || !xml.includes("<searching>")) {
      throw new Error("Invalid capabilities XML format");
    }
    setFeatureResult(
      "caps",
      "caps",
      capsStart,
      true,
      "Caps XML generated successfully",
    );
  } catch (err) {
    setFeatureResult("caps", "caps", capsStart, false, safeError(err));
  }

  // 3. Browse Feed
  let sampleTorrentId: string | null = null;
  const browseStart = Date.now();
  try {
    const html = await browseTorrents(1);
    const items = parseBrowseResults(html);
    if (items.length === 0) {
      throw new Error("0 items found in browse feed");
    }
    sampleTorrentId = items[0].id;
    setFeatureResult(
      "browse",
      "browse",
      browseStart,
      true,
      `${items.length} items parsed from page 1`,
    );
  } catch (err) {
    setFeatureResult(
      "browse",
      "browse",
      browseStart,
      false,
      safeError(err),
      undefined,
      true,
    );
  }

  // 4. Torrent Search — use a known-good probe term (override in .env with
  // HEALTH_SEARCH_QUERY if the account's catalogue differs). The old username
  // prefix probe was arbitrary and produced false failures.
  const searchStart = Date.now();
  const probe = process.env.HEALTH_SEARCH_QUERY || "Spider";
  try {
    const html = await searchTorrents(probe, []);
    const items = parseSearchResults(html);
    if (items.length === 0) {
      throw new Error(`0 items found for search query '${probe}'`);
    }
    if (!sampleTorrentId) sampleTorrentId = items[0].id;
    setFeatureResult(
      "search",
      "search",
      searchStart,
      true,
      `${items.length} items found for '${probe}'`,
    );
  } catch (err) {
    setFeatureResult(
      "search",
      "search",
      searchStart,
      false,
      safeError(err),
      undefined,
      true,
    );
  }

  // 5. Download Connectivity (Lightweight HEAD check)
  const dlStart = Date.now();
  try {
    if (!sampleTorrentId) {
      throw new Error("No torrent ID available from browse/search to test");
    }
    const check = await checkDownloadConnectivity(sampleTorrentId);
    if (!check.ok) {
      throw new Error(check.error || `Download returned HTTP ${check.status}`);
    }
    setFeatureResult(
      "download",
      "download",
      dlStart,
      true,
      "HEAD check passed (HTTP 200, .torrent ready)",
      check.latencyMs || Date.now() - dlStart,
    );
  } catch (err) {
    setFeatureResult(
      "download",
      "download",
      dlStart,
      false,
      safeError(err),
      undefined,
      true,
    );
  }

  logger.info("health-check", "Automated feature verification complete.");
}

let checkIntervalTimer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;

export function startPeriodicHealthChecks(intervalMinutes = 30): void {
  const intervalMs = Math.max(1, intervalMinutes) * 60 * 1000;

  // Run first check shortly after startup
  initialTimer = setTimeout(() => {
    runAllFeatureChecks().catch((err) => {
      logger.error("health-check", `Initial check error: ${safeError(err)}`);
    });
  }, 4000);

  if (checkIntervalTimer) {
    clearInterval(checkIntervalTimer);
  }

  checkIntervalTimer = setInterval(() => {
    runAllFeatureChecks().catch((err) => {
      logger.error("health-check", `Scheduled check error: ${safeError(err)}`);
    });
  }, intervalMs);
}

export function stopPeriodicHealthChecks(): void {
  if (initialTimer) clearTimeout(initialTimer);
  if (checkIntervalTimer) clearInterval(checkIntervalTimer);
  initialTimer = null;
  checkIntervalTimer = null;
}
