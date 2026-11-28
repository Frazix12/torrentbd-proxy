// src/test/reseed-store-pruning.test.ts
// Regression coverage for ISO-based pruning of soft-deleted reseed history.
import { describe, expect, it } from "bun:test";
import { createReseedStore } from "../reseed/reseed-store";
import type { ReseedRequestInput } from "../reseed/reseed-parser";

function request(id: string): ReseedRequestInput {
  return {
    torrentId: id,
    title: `Request ${id}`,
    category: null,
    requester: null,
    seedBonus: null,
    seedBonusText: null,
    sizeBytes: null,
    sizeText: null,
    seeders: null,
    leechers: null,
    requestedAt: null,
    detailsUrl: `https://www.torrentbd.net/torrents-details.php?id=${id}`,
    details: {},
  };
}

const isoDaysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toISOString();

describe("reseed store ISO history pruning", () => {
  it("prunes old ISO-timestamped history but keeps recent soft-deleted rows", () => {
    const store = createReseedStore(":memory:");

    // 45 days old: outside the 30-day retention window.
    store.replaceSnapshot([request("1")], isoDaysAgo(45));
    store.replaceSnapshot([], isoDaysAgo(45));
    // 5 days old: inside the window.
    store.replaceSnapshot([request("2")], isoDaysAgo(5));
    store.replaceSnapshot([], isoDaysAgo(5));
    // A fresh snapshot triggers another pruning pass.
    store.replaceSnapshot([request("3")], new Date().toISOString());

    const historyIds = store.listHistory().map((item) => item.torrentId);
    expect(historyIds).not.toContain("1");
    expect(historyIds).toContain("2");
    store.close();
  });
});
