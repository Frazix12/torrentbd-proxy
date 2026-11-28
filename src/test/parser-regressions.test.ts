// src/test/parser-regressions.test.ts
// Regression coverage for size and date parsing fixes in src/parser.ts.
import { describe, expect, it } from "bun:test";
import { parseSearchResults } from "../domain/parser";

function searchRow(sizeText: string, dateTitle: string): string {
  return `
  <table class="kuddus-torrents-table">
    <tr>
      <td><img class="cat-pic-img" title="Movies: Blu-Ray 720p"></td>
      <td>
        <a href="torrents-details.php?id=4242" class="ttorr-title">Fixture Title</a>
        <div class="blue100 inline-block" title="File Size">${sizeText}</div>
        <div class="uploaded-by"><span title="${dateTitle}">recently</span></div>
      </td>
    </tr>
  </table>`;
}

describe("parser regressions", () => {
  it("parses comma-grouped thousands in sizes ('1,024 MB' => 1 GiB)", () => {
    const items = parseSearchResults(searchRow("1,024 MB", "2025-09-24 08:42 PM"));
    expect(items).toHaveLength(1);
    expect(items[0].sizeBytes).toBe(1_073_741_824);
  });

  it("parses the site's explicit 'YYYY-MM-DD hh:mm AM/PM' date deterministically", () => {
    const items = parseSearchResults(searchRow("512 MB", "2025-09-24 08:42 PM"));
    const date = items[0].publishDate;
    expect(isNaN(date.getTime())).toBe(false);
    // Local components must reflect the explicit format, not a runtime-specific
    // fallback to "now" or a misread 12-hour clock.
    expect(date.getFullYear()).toBe(2025);
    expect(date.getMonth()).toBe(8); // September
    expect(date.getDate()).toBe(24);
    expect(date.getHours()).toBe(20); // 08:42 PM
    expect(date.getMinutes()).toBe(42);
  });
});
