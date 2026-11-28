// src/reseed-sync.ts
// Multi-page synchronizer for TorrentBD reseed requests.
// Handles pagination, deduplication, error tracking, and concurrency guarding.

import {
  parseReseedPage,
  type ParsedReseedPage,
  type ReseedRequestInput,
} from "./reseed-parser";
import type { ReseedStore } from "./reseed-store";
import { runtimeStatus, type StatusLevel } from "../core/status";
import { notify } from "../core/notify";
import { safeError } from "../core/logger";
import { config } from "../core/config";

export interface ReseedSyncDeps {
  baseUrl?: string;
  fetchPage?: (url?: string) => Promise<string>;
  parsePage?: (html: string, baseUrl: string) => ParsedReseedPage;
  store: ReseedStore;
  record?: (level: StatusLevel, message: string) => void;
  now?: () => string;
}

export interface ReseedSynchronizer {
  start(): boolean;
  isRunning(): boolean;
  startPolling(intervalMs?: number): ReturnType<typeof setInterval>;
}

async function defaultFetchPage(url?: string): Promise<string> {
  const { fetchReseedPage } = await import("../domain/tbd-client");
  return fetchReseedPage(url);
}

export async function syncReseedRequests(
  deps: ReseedSyncDeps,
): Promise<number> {
  const baseUrl = deps.baseUrl ?? config.tbdBaseUrl;
  const fetchPage = deps.fetchPage ?? defaultFetchPage;
  const parsePage = deps.parsePage ?? parseReseedPage;
  const now = deps.now ?? (() => new Date().toISOString());
  const record =
    deps.record ??
    ((level: StatusLevel, message: string) =>
      runtimeStatus.record(level, message));

  const startedAt = now();
  deps.store.markRunning(startedAt);

  try {
    const visited = new Set<string>();
    const requestsMap = new Map<string, ReseedRequestInput>();
    let currentUrl: string | null =
      `${baseUrl.replace(/\/+$/, "")}/reseed-requests.php`;
    let pagesFetched = 0;
    let sawOnlyEmptyPages = true;

    while (currentUrl) {
      if (visited.has(currentUrl)) {
        throw new Error("Pagination loop detected");
      }
      visited.add(currentUrl);
      pagesFetched += 1;

      const html = await fetchPage(currentUrl);
      const parsed = parsePage(html, baseUrl);

      for (const req of parsed.requests) {
        if (!requestsMap.has(req.torrentId)) {
          requestsMap.set(req.torrentId, req);
        }
      }
      if (parsed.requests.length > 0) sawOnlyEmptyPages = false;

      currentUrl = parsed.nextUrl;
    }

    const requests = Array.from(requestsMap.values());
    // A recognized-but-empty page (e.g. a login/challenge page) must never
    // soft-delete every active request. Only an unauthenticated first sync is
    // allowed to replace the snapshot with an empty one.
    const existingActive = deps.store.list?.() ?? [];
    if (
      requests.length === 0 &&
      pagesFetched > 0 &&
      sawOnlyEmptyPages &&
      existingActive.length > 0
    ) {
      throw new Error(
        "Reseed feed returned no requests; refusing to clear the existing snapshot",
      );
    }

    const completedAt = now();
    deps.store.replaceSnapshot(requests, completedAt);
    return requests.length;
  } catch (err) {
    const errorMsg = safeError(err);
    deps.store.markFailed(now(), errorMsg);
    record("error", `[reseed-sync] Error: ${errorMsg}`);
    notify(`[TorrentBD] Reseed sync failed: ${errorMsg}`);
    throw err;
  }
}

export function createReseedSynchronizer(
  deps: ReseedSyncDeps,
): ReseedSynchronizer {
  let running = false;
  const record =
    deps.record ??
    ((level: StatusLevel, message: string) =>
      runtimeStatus.record(level, message));

  function isRunning(): boolean {
    return running;
  }

  function start(): boolean {
    if (running) {
      return false;
    }
    running = true;

    syncReseedRequests(deps)
      .then((count) => {
        record(
          "info",
          `[reseed-sync] Successfully synchronized ${count} requests`,
        );
      })
      .catch((_err) => {
        // syncReseedRequests already marked store failed, recorded error, and rethrew.
        // Catch here to prevent unhandled promise rejection in background runner.
      })
      .finally(() => {
        running = false;
      });

    return true;
  }

  function startPolling(intervalMs = 300_000): ReturnType<typeof setInterval> {
    start();
    return setInterval(() => {
      start();
    }, intervalMs);
  }

  return {
    start,
    isRunning,
    startPolling,
  };
}
