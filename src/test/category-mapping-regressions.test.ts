// src/test/category-mapping-regressions.test.ts
// Regression coverage for Torznab -> TBD search-group mapping fixes.
import { describe, expect, it } from "bun:test";
import { torznabCatsToGroups } from "../domain/categories";

describe("category mapping regressions", () => {
  it("maps 5002 to Documentaries ahead of the generic TV range", () => {
    expect(torznabCatsToGroups("5002")).toContain("Documentaries");
  });

  it("maps 8000 (Other) to at least one search group", () => {
    expect(torznabCatsToGroups("8000").length).toBeGreaterThan(0);
  });

  it("maps 5070 to at least one search group", () => {
    expect(torznabCatsToGroups("5070").length).toBeGreaterThan(0);
  });
});
