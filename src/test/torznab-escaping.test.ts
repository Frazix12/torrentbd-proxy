// src/test/torznab-escaping.test.ts
// Regression coverage for XML escaping and API-key URL encoding in Torznab XML.
import { describe, expect, it } from "bun:test";
import { buildSearchXml } from "../domain/torznab";
import type { TorrentItem } from "../domain/parser";

const ITEM: TorrentItem = {
  id: "777",
  title: 'Rock & Roll <"Live"> 2025',
  torznabCategoryId: 3040,
  sizeBytes: 1048576,
  seeders: 1,
  leechers: 2,
  grabs: 3,
  publishDate: new Date("2025-09-24T20:42:00Z"),
  freeleech: false,
  downloadPath: "download.php?id=777",
};

describe("buildSearchXml escaping regressions", () => {
  it("XML-escapes special characters in torrent titles", () => {
    const xml = buildSearchXml([ITEM], "http://proxy:5000", "key");
    expect(xml).toContain(
      "<title>Rock &amp; Roll &lt;&quot;Live&quot;&gt; 2025</title>",
    );
    expect(xml).not.toContain('Rock & Roll <"Live">');
  });

  it("URL-encodes the API key in download and enclosure URLs", () => {
    // '&' and '+' are escaped identically by encodeURIComponent and
    // URLSearchParams, so the assertion holds for either encoding strategy.
    const apiKey = "a&b+c";
    const xml = buildSearchXml([ITEM], "http://proxy:5000", apiKey);
    expect(xml).toContain("apikey=a%26b%2Bc");
    expect(xml).not.toContain("apikey=a&b+c");
  });
});
