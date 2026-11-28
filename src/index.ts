// src/index.ts
// Hono app entry point. Exposes Torznab API, torrent download proxy and the
// dashboard UI used by Prowlarr and by humans.

import { Hono } from "hono";
import type { Context } from "hono";
import { config, validateRuntimeConfig } from "./config";
import { torznabCatsToGroups } from "./categories";
import {
  searchTorrents,
  browseTorrents,
  downloadTorrent,
  fetchReseedPage,
} from "./tbd-client";
import { parseSearchResults, parseBrowseResults, type TorrentItem } from "./parser";
import { parseReseedPage } from "./reseed-parser";
import { createReseedStore, type ReseedStore } from "./reseed-store";
import {
  createReseedSynchronizer,
  type ReseedSynchronizer,
} from "./reseed-sync";
import { buildCapsXml, buildSearchXml, buildErrorXml } from "./torznab";
import { cache } from "./cache";
import { runtimeStatus } from "./status";
import { renderDashboard } from "./dashboard";
import { renderReseedDashboard } from "./reseed-dashboard";
import {
  runAllFeatureChecks,
  startPeriodicHealthChecks,
  stopPeriodicHealthChecks,
} from "./health-check";
import { rateLimit, getClientIp } from "./rate-limit";
import {
  requireApiKey,
  requireDashboardAuth,
  dashboardAuthRequired,
} from "./auth";
import { logger, redact, safeError } from "./logger";
import { metrics, renderPrometheus } from "./metrics";
import { singleFlight } from "./inflight";
import { magnetFromTorrent } from "./torrent";
import { watchRules, evaluateWatchRules } from "./watch-rules";
import { invalidateSession, closeSessionContext } from "./session";

validateRuntimeConfig();

const XML_CT = { "Content-Type": "application/xml; charset=utf-8" };
const APP_VERSION = "1.2.0";

let reseedStore = createReseedStore(config.reseedDbPath);
let reseedSynchronizer = createReseedSynchronizer({
  baseUrl: config.tbdBaseUrl,
  fetchPage: fetchReseedPage,
  parsePage: parseReseedPage,
  store: reseedStore,
  record: (level, msg) => runtimeStatus.record(level, msg),
});

function setReseedSynchronizer(sync: ReseedSynchronizer): void {
  reseedSynchronizer = sync;
}

function setReseedStore(store: ReseedStore): void {
  reseedStore = store;
}

// Shared torrent download handler for proxy and reseed download routes
async function torrentDownloadResponse(
  id: string,
  downloader: typeof downloadTorrent = downloadTorrent,
): Promise<Response> {
  if (!/^\d+$/.test(id)) {
    return new Response("Invalid torrent id", { status: 400 });
  }
  try {
    metrics.download();
    const upstream = await downloader(id);
    const contentType =
      upstream.headers.get("Content-Type") ?? "application/x-bittorrent";
    // A Cloudflare challenge page must never be handed to a download client
    // with a .torrent filename.
    if (/text\/html|text\/plain/i.test(contentType)) {
      invalidateSession();
      return new Response("Upstream returned a challenge page", {
        status: 502,
      });
    }
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition":
        upstream.headers.get("Content-Disposition") ??
        `attachment; filename="${id}.torrent"`,
    };
    try {
      headers["X-Magnet-Link"] = magnetFromTorrent(bytes);
    } catch {
      // Upstream payload was not a valid .torrent; the body is still returned.
    }
    return new Response(bytes, { status: upstream.status, headers });
  } catch (err) {
    const message = safeError(err);
    logger.error("download", `Error downloading ${id}: ${message}`);
    runtimeStatus.record("error", `[download] Error: ${message}`);
    return new Response("Download failed", { status: 502 });
  }
}

export interface AppDeps {
  reseedStore?: ReseedStore;
  reseedSynchronizer?: ReseedSynchronizer;
  downloader?: typeof downloadTorrent;
}

/** Derive a safe absolute base URL for enclosure links. */
function getProxyBase(c: Context): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const rawHost = c.req.header("host") ?? new URL(c.req.url).host;
  // Reject anything that is not a plain host[:port] to avoid header injection.
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(rawHost)) {
    return `http://localhost:${config.port}`;
  }
  // Only honor forwarded headers from an explicitly trusted reverse proxy.
  const forwarded = config.trustProxy
    ? c.req.header("x-forwarded-proto")?.split(",")[0]?.trim()?.toLowerCase()
    : undefined;
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : "http";
  return `${scheme}://${rawHost}`;
}

/** Map Torznab search parameters onto a TorrentBD search string. */
function buildSearchQuery(c: Context): string {
  let q = c.req.query("q")?.trim() ?? "";
  const imdbid = c.req.query("imdbid");
  const tmdbid = c.req.query("tmdbid");
  const season = c.req.query("season");
  const episode = c.req.query("ep");
  const artist = c.req.query("artist");
  const album = c.req.query("album");
  const author = c.req.query("author");

  if (!q && imdbid) q = `imdb:${imdbid}`;
  if (!q && tmdbid) q = `tmdb:${tmdbid}`;
  if (!q && (artist || album)) q = [artist, album].filter(Boolean).join(" ");
  if (!q && author) q = author;

  if (season) {
    const seasonTag = `S${String(season).padStart(2, "0")}`;
    const epTag = episode ? `E${String(episode).padStart(2, "0")}` : "";
    const tag = `${seasonTag}${epTag}`;
    if (q && !q.toUpperCase().includes(tag)) q = `${q} ${tag}`;
  }
  return q;
}

interface SearchResult {
  items: TorrentItem[];
  proxyBase: string;
}

const PAGE_SIZE = 100;
const SEARCH_TYPES = ["search", "tvsearch", "movie", "music", "book"];
const SORTABLE_FIELDS = new Set(["added", "size", "seeders", "title"]);

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function sortItems(items: TorrentItem[], sort: string | undefined): TorrentItem[] {
  if (!sort || !SORTABLE_FIELDS.has(sort)) return items;
  return [...items].sort((a, b) => {
    if (sort === "title") return a.title.localeCompare(b.title);
    if (sort === "size") return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
    if (sort === "seeders") return (b.seeders ?? 0) - (a.seeders ?? 0);
    return b.publishDate.getTime() - a.publishDate.getTime();
  });
}

/** Shared search pipeline used by both Torznab XML and the UI JSON endpoint. */
async function runSearch(c: Context): Promise<SearchResult> {
  const query = buildSearchQuery(c);
  const cats = c.req.query("cat");
  const sort = c.req.query("sort") ?? undefined;
  const limit = clampInt(c.req.query("limit"), 100, 1, 100);
  const offset = clampInt(c.req.query("offset"), 0, 0, 10_000);
  const proxyBase = getProxyBase(c);

  // Fetch only the upstream pages that contain the requested window.
  const firstPage = Math.floor(offset / PAGE_SIZE) + 1;
  const lastPage = Math.ceil((offset + limit) / PAGE_SIZE);
  const cacheKey = `items|${query}|${cats ?? ""}|${firstPage}-${lastPage}`;

  type StoredItem = Omit<TorrentItem, "publishDate"> & {
    publishDate: string | number;
  };
  const revive = (raw: string): TorrentItem[] =>
    (JSON.parse(raw) as StoredItem[]).map((item) => ({
      ...item,
      publishDate: new Date(item.publishDate),
    }));

  let combined: TorrentItem[] | undefined;
  let stale: TorrentItem[] | undefined;
  const cached = cache.entry(cacheKey);
  const staleAge = cached?.ageSeconds ?? 0;
  if (cached) {
    try {
      combined = revive(cached.value);
      if (cached.fresh) metrics.cacheHit();
      else {
        stale = combined;
        combined = undefined;
      }
    } catch {
      // Corrupt entry — ignore and refetch.
    }
  }

  if (!combined) {
    metrics.cacheMiss();
    try {
      combined = await singleFlight(cacheKey, async () => {
        const groups = torznabCatsToGroups(cats);
        const useSearch = Boolean(query) || groups.length > 0;
        const seen = new Set<string>();
        const collected: TorrentItem[] = [];
        for (let page = firstPage; page <= lastPage; page++) {
          const html = useSearch
            ? await searchTorrents(query, groups, page)
            : await browseTorrents(page);
          const parsed = useSearch
            ? parseSearchResults(html)
            : parseBrowseResults(html);
          for (const item of parsed) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            collected.push(item);
          }
        }
        return collected;
      });
      cache.set(cacheKey, JSON.stringify(combined));
    } catch (err) {
      // Serve stale results on upstream failure rather than failing the request.
      if (!stale) throw err;
      metrics.cacheStaleHit(staleAge);
      logger.warn("search", `Using stale cache after upstream failure: ${safeError(err)}`);
      combined = stale;
    }
  }

  const start = offset % PAGE_SIZE;
  const items = sortItems(combined.slice(start, start + limit), sort);
  metrics.search();
  return { items, proxyBase };
}

async function withUiSecurityHeaders(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  // A per-response nonce keeps the legacy inline <script> blocks working while
  // still forbidding injected scripts. External scripts are covered by 'self'.
  const nonce = crypto.randomUUID().replace(/-/g, "");
  headers.set(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; ` +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; font-src 'self' data:",
  );
  const contentType = headers.get("Content-Type") ?? "";
  if (!contentType.includes("text/html")) {
    return new Response(response.body, { status: response.status, headers });
  }
  const html = await response.text();
  // Only inline scripts (no src=) need the nonce; adding it to external tags
  // would break the exact markup asserted by the legacy-page tests.
  const patched = html.replace(/<script(?![^>]*\bsrc=)([^>]*)>/gi, (_m, attrs: string) =>
    `<script nonce="${nonce}"${attrs}>`,
  );
  return new Response(patched, { status: response.status, headers });
}

async function serveUiFile(name: string, contentType: string): Promise<Response> {
  try {
    const file = Bun.file(new URL(`./ui/${name}`, import.meta.url));
    if (!(await file.exists())) throw new Error("not found");
    return await withUiSecurityHeaders(
      new Response(file, { headers: { "Content-Type": contentType } }),
    );
  } catch {
    // UI files are optional at test time — fall back to the legacy dashboard.
    return await withUiSecurityHeaders(
      new Response(renderDashboard(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
  }
}

function createApp(deps?: AppDeps): Hono {
  const app = new Hono();

  const getStore = () => deps?.reseedStore ?? reseedStore;
  const getSynchronizer = () => deps?.reseedSynchronizer ?? reseedSynchronizer;
  const getDownloader = () => deps?.downloader ?? downloadTorrent;

  // Request logging + metrics. Secrets are redacted before anything is logged.
  app.use("*", async (c, next) => {
    const startedAt = Date.now();
    logger.debug("http", `${c.req.method} ${redact(c.req.url)}`);
    await next();
    const durationMs = Date.now() - startedAt;
    metrics.request(c.res.status);
    const logMsg = `${c.req.method} ${c.req.path} -> ${c.res.status} (${durationMs}ms)`;
    logger.info("http", logMsg);
    if (
      ![
        "/status",
        "/health",
        "/metrics",
        "/metrics/prom",
        "/api/ui/status",
        "/api/ui/metrics",
        "/api/ui/config",
        "/api/ui/reseed-data",
      ].includes(c.req.path)
    ) {
      runtimeStatus.record("info", logMsg);
    }
  });

  // ---------------------------------------------------------------- Health
  // Liveness: the process is up. Readiness: authentication and core features
  // are usable — compose uses this so a broken session is visible to orchestrators.
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", (c) => {
    const snapshot = runtimeStatus.snapshot();
    const failing = Object.values(snapshot.features).filter(
      (f) => f.status === "failing",
    );
    const ready =
      (snapshot.sessionState === "authenticated" ||
        snapshot.sessionState === "verifying") &&
      failing.length === 0;
    return c.json(
      {
        status: ready ? "ready" : "not_ready",
        sessionState: snapshot.sessionState,
        failing: failing.map((f) => f.id),
        lastError: snapshot.lastError,
      },
      ready ? 200 : 503,
    );
  });

  // ------------------------------------------------------------ Dashboard UI
  app.get("/", () => serveUiFile("index.html", "text/html; charset=utf-8"));
  app.get("/ui", () => serveUiFile("index.html", "text/html; charset=utf-8"));
  app.get("/ui/index.html", () =>
    serveUiFile("index.html", "text/html; charset=utf-8"),
  );
  app.get("/ui/styles.css", () =>
    serveUiFile("styles.css", "text/css; charset=utf-8"),
  );
  app.get("/ui/app.js", () =>
    serveUiFile("app.js", "text/javascript; charset=utf-8"),
  );

  app.get("/status", requireDashboardAuth, (c) =>
    c.json(runtimeStatus.snapshot()),
  );

  app.get("/metrics", requireDashboardAuth, (c) =>
    c.json({ ...metrics.snapshot(), status: runtimeStatus.snapshot() }),
  );

  app.get("/metrics/prom", requireDashboardAuth, (c) =>
    c.text(renderPrometheus(), 200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    }),
  );

  app.post("/test", requireDashboardAuth, async (c) => {
    try {
      await runAllFeatureChecks();
      return c.json({ ok: true, features: runtimeStatus.snapshot().features });
    } catch (err) {
      return c.json({ ok: false, error: safeError(err) }, 500);
    }
  });

  // ------------------------------------------------ Legacy reseed dashboard
  app.get("/reseed", requireDashboardAuth, (c) =>
    c.html(renderReseedDashboard()),
  );

  app.get("/reseed-ui.js", requireDashboardAuth, () => {
    return new Response(Bun.file(new URL("./reseed-ui.js", import.meta.url)), {
      headers: { "Content-Type": "text/javascript; charset=utf-8" },
    });
  });

  app.get("/reseed-data", requireDashboardAuth, (c) => {
    const store = getStore();
    const requests = store.list();
    return c.json({
      requests,
      count: requests.length,
      totalSeedBonus: requests.reduce(
        (sum, r) => sum + (r.seedBonus ?? 0),
        0,
      ),
      sync: store.metadata(),
    });
  });

  app.get("/reseed-history", requireDashboardAuth, (c) => {
    return c.json({ requests: getStore().listHistory() });
  });

  app.post("/reseed-refresh", requireDashboardAuth, (c) => {
    const started = getSynchronizer().start();
    return c.json(
      { started, sync: getStore().metadata() },
      started ? 202 : 200,
    );
  });

  app.get("/reseed-download", requireDashboardAuth, async (c) => {
    if (!rateLimit(getClientIp(c))) {
      metrics.rateLimited();
      return c.text("Rate limit exceeded", 429);
    }
    const id = c.req.query("id");
    if (!id || !/^\d+$/.test(id)) {
      return c.text("Invalid or missing id", 400);
    }
    return torrentDownloadResponse(id, getDownloader());
  });

  // ------------------------------------------------------------- Torznab API
  app.get("/api", requireApiKey, async (c) => {
    const t = c.req.query("t");

    if (t === "caps") {
      return c.text(buildCapsXml(), 200, XML_CT);
    }

    if (t && SEARCH_TYPES.includes(t)) {
      const ip = getClientIp(c);
      if (!rateLimit(ip)) {
        metrics.rateLimited();
        return c.text(buildErrorXml(429, "Rate limit exceeded"), 429, XML_CT);
      }

      try {
        const { items, proxyBase } = await runSearch(c);
        return c.text(
          buildSearchXml(items, proxyBase, config.proxyApiKey),
          200,
          XML_CT,
        );
      } catch (err) {
        const message = safeError(err);
        logger.error("api", `Search failed: ${message}`);
        runtimeStatus.record("error", `[/api] Error: ${message}`);
        return c.text(buildErrorXml(100, "Search failed"), 500, XML_CT);
      }
    }

    return c.text(
      buildErrorXml(202, `Unknown function: ${t ?? ""}`),
      400,
      XML_CT,
    );
  });

  app.get("/download", requireApiKey, async (c) => {
    if (!rateLimit(getClientIp(c))) {
      metrics.rateLimited();
      return c.text("Rate limit exceeded", 429);
    }
    const id = c.req.query("id");
    if (!id) return c.text("Missing id", 400);
    return torrentDownloadResponse(id, getDownloader());
  });

  // ----------------------------------------------------------- UI JSON API
  const ui = new Hono();
  ui.use("*", requireDashboardAuth);

  ui.get("/config", (c) =>
    c.json({
      authRequired: dashboardAuthRequired(),
      version: APP_VERSION,
      baseUrl: getProxyBase(c),
    }),
  );

  ui.get("/status", (c) => c.json(runtimeStatus.snapshot()));
  ui.get("/metrics", (c) => c.json(metrics.snapshot()));

  ui.get("/reseed-data", (c) => {
    const requests = getStore().list();
    return c.json({
      requests,
      count: requests.length,
      totalSeedBonus: requests.reduce(
        (sum, r) => sum + (r.seedBonus ?? 0),
        0,
      ),
      sync: getStore().metadata(),
    });
  });

  ui.get("/reseed-history", (c) =>
    c.json({ requests: getStore().listHistory() }),
  );

  ui.post("/reseed-refresh", (c) => {
    const started = getSynchronizer().start();
    return c.json(
      { started, sync: getStore().metadata() },
      started ? 202 : 200,
    );
  });

  ui.post("/test", async (c) => {
    try {
      await runAllFeatureChecks();
      return c.json({ ok: true, features: runtimeStatus.snapshot().features });
    } catch (err) {
      return c.json({ ok: false, error: safeError(err) }, 500);
    }
  });

  ui.get("/download", async (c) => {
    if (!rateLimit(getClientIp(c))) {
      metrics.rateLimited();
      return c.json({ error: "Rate limit exceeded" }, 429);
    }
    const id = c.req.query("id");
    if (!id || !/^\d+$/.test(id)) {
      return c.json({ error: "Invalid or missing id" }, 400);
    }
    return torrentDownloadResponse(id, getDownloader());
  });

  ui.get("/magnet", async (c) => {
    if (!rateLimit(getClientIp(c))) {
      metrics.rateLimited();
      return c.json({ error: "Rate limit exceeded" }, 429);
    }
    const id = c.req.query("id");
    if (!id || !/^\d+$/.test(id)) {
      return c.json({ error: "Invalid or missing id" }, 400);
    }
    try {
      const upstream = await getDownloader()(id);
      const bytes = new Uint8Array(await upstream.arrayBuffer());
      return c.json({ magnet: magnetFromTorrent(bytes) });
    } catch (err) {
      return c.json({ error: safeError(err) }, 502);
    }
  });

  // Watched searches: notify the operator when results change.
  ui.get("/watch-rules", (c) => c.json({ rules: watchRules.list() }));
  ui.post("/watch-rules", async (c) => {
    const body = await c.req.json<{
      query?: string;
      category?: string;
      sort?: string;
    }>();
    const query = body.query?.trim();
    if (!query) return c.json({ error: "query is required" }, 400);
    const rule = watchRules.add(
      query.slice(0, 200),
      typeof body.category === "string" ? body.category.slice(0, 20) : "",
      typeof body.sort === "string" ? body.sort.slice(0, 20) : "added",
    );
    return c.json({ rule }, 201);
  });
  ui.delete("/watch-rules", async (c) => {
    const idRaw = c.req.query("id") ?? (await c.req.json<{ id?: number }>()).id;
    const id = Number(idRaw);
    if (!Number.isInteger(id)) return c.json({ error: "Invalid id" }, 400);
    return c.json({ removed: watchRules.remove(id) });
  });

  ui.get("/search", async (c) => {
    if (!rateLimit(getClientIp(c))) {
      metrics.rateLimited();
      return c.json({ error: "Rate limit exceeded" }, 429);
    }
    try {
      const { items } = await runSearch(c);
      try {
        evaluateWatchRules(
          watchRules,
          c.req.query("q") ?? "",
          c.req.query("cat") ?? "",
          items,
        );
      } catch (err) {
        logger.warn("watch", `Rule evaluation failed: ${safeError(err)}`);
      }
      return c.json({
        items: items.map((item) => ({
          ...item,
          // Dashboard-authenticated route — never expose PROXY_API_KEY to the browser.
          downloadUrl: `/api/ui/download?id=${item.id}`,
        })),
      });
    } catch (err) {
      logger.error("search", `UI search failed: ${safeError(err)}`);
      return c.json({ error: safeError(err) }, 502);
    }
  });

  app.route("/api/ui", ui);

  return app;
}

const app = createApp();

logger.info("startup", `${APP_VERSION} starting on port ${config.port}`);

let reseedFirstTimer: Timer | null = null;
let reseedIntervalTimer: Timer | null = null;
let reseedPollingTimer: ReturnType<typeof setInterval> | null = null;

function startPeriodicReseedSync(intervalHours: number): void {
  const ms = Math.max(1, intervalHours) * 60 * 60 * 1000;
  // First sync 30s after startup — lets the session warm up first
  reseedFirstTimer = setTimeout(() => reseedSynchronizer.start(), 30_000);
  reseedIntervalTimer = setInterval(() => reseedSynchronizer.start(), ms);
}

let shuttingDown = false;
/** Release the browser profile lock and close databases on SIGTERM/SIGINT. */
export async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("shutdown", "Stopping background work and closing resources");
  if (reseedFirstTimer) clearTimeout(reseedFirstTimer);
  if (reseedIntervalTimer) clearInterval(reseedIntervalTimer);
  if (reseedPollingTimer) clearInterval(reseedPollingTimer);
  stopPeriodicHealthChecks();
  await closeSessionContext();
  try {
    reseedStore.close();
  } catch (err) {
    logger.warn("shutdown", `Store close failed: ${safeError(err)}`);
  }
  try {
    watchRules.close();
  } catch (err) {
    logger.warn("shutdown", `Watch-rules close failed: ${safeError(err)}`);
  }
  try {
    cache.close();
  } catch (err) {
    logger.warn("shutdown", `Cache close failed: ${safeError(err)}`);
  }
}

if (process.env.NODE_ENV !== "test") {
  startPeriodicHealthChecks(config.healthCheckIntervalMinutes);
  startPeriodicReseedSync(config.reseedSyncIntervalHours);
  reseedPollingTimer = reseedSynchronizer.startPolling(300_000);
  const handleSignal = (signal: string) => {
    void shutdown()
      .then(() => {
        logger.info("shutdown", `${signal} handled; exiting`);
        process.exit(0);
      })
      .catch((err) => {
        logger.error("shutdown", `Cleanup failed: ${safeError(err)}`);
        process.exit(1);
      });
  };
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));
}

export {
  app,
  createApp,
  setReseedSynchronizer,
  setReseedStore,
  torrentDownloadResponse,
  reseedStore,
  reseedSynchronizer,
  startPeriodicReseedSync,
};
export default {
  port: config.port,
  fetch: app.fetch,
  // A CloakBrowser login can take 30-60s; keep enough headroom for live logins.
  idleTimeout: 90,
};
