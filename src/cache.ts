// src/cache.ts
// SQLite-backed TTL cache for search/browse results. Keyed by the caller with
// a stable query signature (not by proxy base). Survives container restarts.
// Expired rows are kept for stale-if-error fallback until explicitly pruned.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config";

function openDb(path: string): Database {
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  }
  const db = new Database(path);
  db.run(`
    CREATE TABLE IF NOT EXISTS cache (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // Older databases created before created_at existed.
  const columns = db.query("PRAGMA table_info(cache)").all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === "created_at")) {
    db.run("ALTER TABLE cache ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
  }
  return db;
}

const db = openDb(config.cacheDbPath);

const getStmt = db.prepare<{ value: string; expires_at: number; created_at: number }, [string]>(
  "SELECT value, expires_at, created_at FROM cache WHERE key = ?",
);
const setStmt = db.prepare(
  "INSERT OR REPLACE INTO cache (key, value, expires_at, created_at) VALUES (?, ?, ?, ?)",
);
const pruneStmt = db.prepare("DELETE FROM cache WHERE expires_at < ?");

export interface CacheEntry {
  value: string;
  /** Seconds since this entry was written. */
  ageSeconds: number;
  fresh: boolean;
}

export const cache = {
  get(key: string): string | undefined {
    return this.entry(key)?.value;
  },

  entry(key: string): CacheEntry | undefined {
    const row = getStmt.get(key);
    if (!row) return undefined;
    const now = Date.now();
    const createdAt = row.created_at || now - config.cacheTtlSeconds * 1000;
    return {
      value: row.value,
      ageSeconds: Math.max(0, Math.floor((now - createdAt) / 1000)),
      fresh: now <= row.expires_at,
    };
  },

  /** Expired value, used only when a live upstream request fails. */
  getStale(key: string): string | undefined {
    const entry = this.entry(key);
    return entry && !entry.fresh ? entry.value : undefined;
  },

  set(key: string, value: string): void {
    const now = Date.now();
    setStmt.run(
      key,
      value,
      now + config.cacheTtlSeconds * 1000,
      now,
    );
    // Probabilistic cleanup ~5% of writes to keep the DB file small.
    if (Math.random() < 0.05) pruneStmt.run(now - 24 * 60 * 60 * 1000);
  },

  close(): void {
    db.close();
  },
};
