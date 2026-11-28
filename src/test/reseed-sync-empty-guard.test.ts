// src/test/reseed-sync-empty-guard.test.ts
// Regression coverage for refusing to wipe a populated snapshot when the
// upstream serves a *recognized* empty reseed page (headers, zero rows).
import { describe, expect, it, mock } from "bun:test";
import { createReseedStore } from "../reseed/reseed-store";
import { syncReseedRequests } from "../reseed/reseed-sync";
import type { ReseedRequestInput } from "../reseed/reseed-parser";

const RECOGNIZED_EMPTY_PAGE = `
<table class="reseed-req-table">
  <thead><tr><th>Torrent</th><th>Seed Bonus</th></tr></thead>
  <tbody></tbody>
</table>`;

const EXISTING: ReseedRequestInput = {
  torrentId: "42",
  title: "Already synced request",
  category: "Software",
  requester: "Alice",
  seedBonus: 1500,
  seedBonusText: "1,500 points",
  sizeBytes: 2684354560,
  sizeText: "2.5 GiB",
  seeders: 0,
  leechers: 3,
  requestedAt: "2026-09-07",
  detailsUrl: "https://www.torrentbd.net/torrents-details.php?id=42",
  details: {},
};

describe("reseed sync recognized-empty guard", () => {
  it("does not replace a non-empty snapshot with a recognized empty page", async () => {
    const store = createReseedStore(":memory:");
    store.replaceSnapshot([EXISTING], "2026-09-07T00:00:00Z");

    const fetchPage = mock(async () => RECOGNIZED_EMPTY_PAGE);
    // The guard may either throw (marking the sync failed) or skip the
    // replacement; either way the existing snapshot must survive untouched.
    try {
      await syncReseedRequests({
        baseUrl: "https://www.torrentbd.net",
        fetchPage,
        store,
        record: () => {},
        now: () => "2026-09-08T00:00:00Z",
      });
    } catch {
      // Expected when the implementation rejects the empty page.
    }

    expect(store.list().map((item) => item.torrentId)).toEqual(["42"]);
    store.close();
  });
});
