// Tests for src/lib/column-filter.ts (per-column filters of the results table).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyColumnFilters, cellMatches, parseNumberFilter } from "../src/lib/column-filter.ts";

describe("parseNumberFilter", () => {
  it("reads comparisons, equality and ranges", () => {
    assert.equal(parseNumberFilter(">100")(101), true);
    assert.equal(parseNumberFilter(">100")(100), false);
    assert.equal(parseNumberFilter(">= 100")(100), true);
    assert.equal(parseNumberFilter("<5")(4.9), true);
    assert.equal(parseNumberFilter("<=5")(5), true);
    assert.equal(parseNumberFilter("=42")(42), true);
    assert.equal(parseNumberFilter("42")(42.5), false);
    assert.equal(parseNumberFilter("10-20")(15), true);
    assert.equal(parseNumberFilter("20..10")(10), true); // either order
    assert.equal(parseNumberFilter("10 to 20")(21), false);
    assert.equal(parseNumberFilter("-5")(-5), true); // a negative number, not a range
    assert.equal(parseNumberFilter(">1,000")(1500), true);
  });

  it("is null for text", () => {
    assert.equal(parseNumberFilter("india"), null);
    assert.equal(parseNumberFilter(">abc"), null);
  });
});

describe("cellMatches", () => {
  it("matches text case-insensitively and numbers by their test", () => {
    assert.equal(cellMatches("United States", "United States", "states", false), true);
    assert.equal(cellMatches(13380, "13,380", ">10000", true), true);
    assert.equal(cellMatches(null, "", ">0", true), false); // an empty cell never passes a number test
    assert.equal(cellMatches(5, "5", "", true), true); // no filter
    assert.equal(cellMatches(1500, "1,500", "1,5", true), true); // not a number test: "contains" on the display
  });
});

describe("applyColumnFilters", () => {
  const rows = [
    { name: "Workday", country: "United States", companies: 13380 },
    { name: "SAP", country: "Germany", companies: 9000 },
    { name: "Zoho", country: "India", companies: 400 },
  ];
  const show = (v) => (typeof v === "number" ? v.toLocaleString("en-US") : String(v ?? ""));
  it("keeps rows that pass every filter", () => {
    const numeric = new Set(["companies"]);
    assert.deepEqual(applyColumnFilters(rows, { companies: ">1000" }, numeric, show).map((r) => r.name), ["Workday", "SAP"]);
    assert.deepEqual(applyColumnFilters(rows, { companies: ">1000", country: "ger" }, numeric, show).map((r) => r.name), ["SAP"]);
    assert.equal(applyColumnFilters(rows, { country: " " }, numeric, show), rows); // blank filters are ignored
  });
});
