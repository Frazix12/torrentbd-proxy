// src/metrics.ts
// Lightweight in-process counters exposed through /status, /api/ui/metrics
// and a Prometheus text endpoint at /metrics/prom.

const startedAt = Date.now();

let totalRequests = 0;
const byStatus = new Map<number, number>();
let cacheHits = 0;
let cacheMisses = 0;
let cacheStaleHits = 0;
let loginCount = 0;
let challengeCount = 0;
let rateLimitCount = 0;
let searchCount = 0;
let downloadCount = 0;
let maxCacheAgeSeconds = 0;

export const metrics = {
  request(status: number): void {
    totalRequests += 1;
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
  },

  cacheHit(): void {
    cacheHits += 1;
  },

  cacheMiss(): void {
    cacheMisses += 1;
  },

  cacheStaleHit(ageSeconds: number): void {
    cacheStaleHits += 1;
    maxCacheAgeSeconds = Math.max(maxCacheAgeSeconds, ageSeconds);
  },

  login(): void {
    loginCount += 1;
  },

  challenge(): void {
    challengeCount += 1;
  },

  rateLimited(): void {
    rateLimitCount += 1;
  },

  search(): void {
    searchCount += 1;
  },

  download(): void {
    downloadCount += 1;
  },

  snapshot() {
    const cacheTotal = cacheHits + cacheMisses;
    return {
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requests: {
        total: totalRequests,
        byStatus: Object.fromEntries(
          [...byStatus.entries()].sort(([a], [b]) => a - b),
        ),
        searches: searchCount,
        downloads: downloadCount,
      },
      cache: {
        hits: cacheHits,
        misses: cacheMisses,
        staleHits: cacheStaleHits,
        maxStaleAgeSeconds: maxCacheAgeSeconds,
        hitRate: cacheTotal === 0 ? 0 : cacheHits / cacheTotal,
      },
      sessions: {
        logins: loginCount,
        challenges: challengeCount,
      },
      rateLimits: rateLimitCount,
    };
  },
};

export type MetricsSnapshot = ReturnType<typeof metrics.snapshot>;

/** Prometheus exposition format for /metrics/prom. */
export function renderPrometheus(): string {
  const s = metrics.snapshot();
  const lines = [
    "# HELP torrentbd_proxy_uptime_seconds Process uptime.",
    "# TYPE torrentbd_proxy_uptime_seconds gauge",
    `torrentbd_proxy_uptime_seconds ${s.uptimeSeconds}`,
    "# HELP torrentbd_proxy_requests_total Total HTTP requests.",
    "# TYPE torrentbd_proxy_requests_total counter",
    `torrentbd_proxy_requests_total ${s.requests.total}`,
    "# HELP torrentbd_proxy_requests_by_status_total Requests by status code.",
    "# TYPE torrentbd_proxy_requests_by_status_total counter",
  ];
  for (const [status, count] of Object.entries(s.requests.byStatus)) {
    lines.push(`torrentbd_proxy_requests_by_status_total{status="${status}"} ${count}`);
  }
  lines.push(
    "# HELP torrentbd_proxy_cache_hits_total Cache hits.",
    "# TYPE torrentbd_proxy_cache_hits_total counter",
    `torrentbd_proxy_cache_hits_total ${s.cache.hits}`,
    "# HELP torrentbd_proxy_cache_misses_total Cache misses.",
    "# TYPE torrentbd_proxy_cache_misses_total counter",
    `torrentbd_proxy_cache_misses_total ${s.cache.misses}`,
    "# HELP torrentbd_proxy_cache_stale_hits_total Stale-if-error fallbacks.",
    "# TYPE torrentbd_proxy_cache_stale_hits_total counter",
    `torrentbd_proxy_cache_stale_hits_total ${s.cache.staleHits}`,
    "# HELP torrentbd_proxy_cache_max_stale_age_seconds Oldest served stale value.",
    "# TYPE torrentbd_proxy_cache_max_stale_age_seconds gauge",
    `torrentbd_proxy_cache_max_stale_age_seconds ${s.cache.maxStaleAgeSeconds}`,
    "# HELP torrentbd_proxy_logins_total Successful logins.",
    "# TYPE torrentbd_proxy_logins_total counter",
    `torrentbd_proxy_logins_total ${s.sessions.logins}`,
    "# HELP torrentbd_proxy_challenges_total Cloudflare challenges observed.",
    "# TYPE torrentbd_proxy_challenges_total counter",
    `torrentbd_proxy_challenges_total ${s.sessions.challenges}`,
    "# HELP torrentbd_proxy_rate_limits_total Rate-limited requests.",
    "# TYPE torrentbd_proxy_rate_limits_total counter",
    `torrentbd_proxy_rate_limits_total ${s.rateLimits}`,
    "# HELP torrentbd_proxy_searches_total Searches performed.",
    "# TYPE torrentbd_proxy_searches_total counter",
    `torrentbd_proxy_searches_total ${s.requests.searches}`,
    "# HELP torrentbd_proxy_downloads_total Downloads proxied.",
    "# TYPE torrentbd_proxy_downloads_total counter",
    `torrentbd_proxy_downloads_total ${s.requests.downloads}`,
  );
  return lines.join("\n") + "\n";
}
