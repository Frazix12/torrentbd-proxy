import { describe, expect, it } from "bun:test";
import { createApp } from "../index";
import { config } from "../core/config";
import { redact } from "../core/logger";
import { safeEqual } from "../core/auth";
import { singleFlight } from "../core/inflight";
import { metrics } from "../core/metrics";

describe("security & infrastructure", () => {
  it("redacts API keys and dashboard keys from log strings", () => {
    expect(redact("GET /api?t=search&apikey=secret123 -> 200")).toBe(
      "GET /api?t=search&apikey=<redacted> -> 200",
    );
    expect(redact("X-Dashboard-Key: abc123")).toBe(
      "X-Dashboard-Key: <redacted>",
    );
  });

  it("compares secrets in constant time", () => {
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "other")).toBe(false);
    expect(safeEqual("secret", "secre")).toBe(false);
    expect(safeEqual("", "")).toBe(false);
  });

  it("accepts the Torznab API key from either query or header", async () => {
    const app = createApp();
    // Derive the expected key from config so this test passes in isolation
    // (with the preloaded default) and when PROXY_API_KEY is overridden.
    const apiKey = config.proxyApiKey;
    const viaQuery = await app.request(
      `/api?t=caps&apikey=${encodeURIComponent(apiKey)}`,
    );
    expect(viaQuery.status).toBe(200);

    const viaHeader = await app.request("/api?t=caps", {
      headers: { "X-Api-Key": apiKey },
    });
    expect(viaHeader.status).toBe(200);

    const rejected = await app.request("/api?t=caps&apikey=wrong");
    expect(rejected.status).toBe(403);
  });

  it("exposes the UI config endpoint with the dashboard auth state", async () => {
    const app = createApp();
    const headers = config.dashboardApiKey
      ? { "X-Dashboard-Key": config.dashboardApiKey }
      : undefined;
    const res = await app.request("/api/ui/config", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authRequired: boolean; version: string };
    expect(body.authRequired).toBe(config.dashboardApiKey.length > 0);
    expect(typeof body.version).toBe("string");
  });

  it("collapses concurrent identical work into one call", async () => {
    let calls = 0;
    const fn = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return calls;
    };
    const results = await Promise.all([
      singleFlight("key", fn),
      singleFlight("key", fn),
      singleFlight("key", fn),
    ]);
    expect(calls).toBe(1);
    expect(results).toEqual([1, 1, 1]);
  });

  it("tracks metrics in the documented shape", () => {
    metrics.request(200);
    metrics.cacheHit();
    metrics.login();
    const snap = metrics.snapshot();
    expect(snap.requests.total).toBeGreaterThan(0);
    expect(snap.cache.hits).toBeGreaterThan(0);
    expect(snap.sessions.logins).toBeGreaterThan(0);
    expect(typeof snap.requests.byStatus).toBe("object");
  });
});
