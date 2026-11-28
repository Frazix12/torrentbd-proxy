// src/watch-rules.ts
// User-defined search watch rules. A rule is evaluated after each successful
// UI search; when its result fingerprint changes, a webhook notification is sent.

import { Database } from "bun:sqlite";
import { config } from "./config";
import { notify } from "./notify";
import { logger } from "./logger";
import { createHash } from "node:crypto";

export interface WatchRule {
  id: number;
  query: string;
  category: string;
  sort: string;
  enabled: boolean;
  lastSeenHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export function createWatchRulesStore(dbPath: string = config.cacheDbPath) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      sort TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_seen_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const insertStmt = db.prepare(
    "INSERT INTO watch_rules (query, category, sort, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
  );
  const deleteStmt = db.prepare("DELETE FROM watch_rules WHERE id = ?");
  const enableStmt = db.prepare("UPDATE watch_rules SET enabled = ?, updated_at = ? WHERE id = ?");
  const seenStmt = db.prepare(
    "UPDATE watch_rules SET last_seen_hash = ?, updated_at = ? WHERE id = ?",
  );

  function map(row: Record<string, unknown> | null): WatchRule | null {
    if (!row) return null;
    return {
      id: Number(row.id),
      query: String(row.query),
      category: String(row.category ?? ""),
      sort: String(row.sort ?? ""),
      enabled: Boolean(row.enabled),
      lastSeenHash: row.last_seen_hash === null || row.last_seen_hash === undefined
        ? null
        : String(row.last_seen_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  return {
    add(query: string, category = "", sort = ""): WatchRule | null {
      const q = query.trim().slice(0, 120);
      if (!q) return null;
      const now = new Date().toISOString();
      const result = insertStmt.run(q, category.slice(0, 40), sort.slice(0, 20), now, now);
      return map(
        db.prepare("SELECT * FROM watch_rules WHERE id = ?").get(Number(result.lastInsertRowid)) as
          | Record<string, unknown>
          | undefined ?? null,
      );
    },
    remove(id: number): boolean {
      return deleteStmt.run(id).changes > 0;
    },
    setEnabled(id: number, enabled: boolean): boolean {
      return enableStmt.run(enabled ? 1 : 0, new Date().toISOString(), id).changes > 0;
    },
    list(): WatchRule[] {
      const rows = db
        .prepare("SELECT * FROM watch_rules ORDER BY created_at DESC LIMIT 100")
        .all() as Record<string, unknown>[];
      return rows.map((row) => map(row)!);
    },
    updateSeen(id: number, hash: string): void {
      seenStmt.run(hash, new Date().toISOString(), id);
    },
    close(): void {
      db.close();
    },
  };
}

export const watchRules = createWatchRulesStore();

function fingerprint(items: Array<{ id?: number | string; title?: string }>): string {
  const signature = items.map((item) => `${item.id ?? ""}:${item.title ?? ""}`).join("|");
  return createHash("sha1").update(signature).digest("hex");
}

/**
 * Evaluate enabled rules after a search. First observation only records a
 * baseline; subsequent changes emit a notification.
 */
export function evaluateWatchRules(
  store: ReturnType<typeof createWatchRulesStore>,
  query: string,
  category: string,
  items: Array<{ id?: number | string; title?: string }>,
): void {
  const hash = fingerprint(items);
  for (const rule of store.list()) {
    if (!rule.enabled) continue;
    if (rule.query.toLowerCase() !== query.trim().toLowerCase()) continue;
    if (rule.category && rule.category !== category) continue;
    if (rule.lastSeenHash === null) {
      store.updateSeen(rule.id, hash);
      continue;
    }
    if (rule.lastSeenHash !== hash) {
      store.updateSeen(rule.id, hash);
      notify(`[watch] "${rule.query}" changed — ${items.length} result(s)`);
      logger.info("watch", `Rule ${rule.id} matched a change for "${rule.query}"`);
    }
  }
}
