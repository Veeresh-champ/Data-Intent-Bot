// Tests for src/lib/semantic.ts (reviewing column meanings in the import workspace).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { confidenceBand, groupChoices, reviewState, semanticMapForUpload } from "../src/lib/semantic.ts";

const stats = { rows: 3, filled: 3, fill_rate: 1, distinct: 3, uniqueness: 1, duplicates: 0 };
const column = (field, semantic, status, confidence = 0.9) => ({
  field, original: field, data_type: "str", semantic, label: semantic, category: "classification",
  confidence, reasons: ["test"], samples: [], status, stats,
});
const COLUMNS = [
  column("market", "country", "suggested"),
  column("notes", "dimension", "needs_review", 0.45),
  column("misc", "dimension", "needs_review", 0.4),
];

describe("reviewState", () => {
  it("lists low-confidence columns until accepted or changed", () => {
    assert.deepEqual(reviewState(COLUMNS, {}, new Set()).pending, ["notes", "misc"]);
    const state = reviewState(COLUMNS, { notes: "text" }, new Set(["misc"]));
    assert.deepEqual(state.pending, []);
    assert.deepEqual(state.corrected, ["notes"]);
  });

  it("does not ask to review columns left out of the import", () => {
    assert.deepEqual(reviewState(COLUMNS, {}, new Set(), new Set(["notes", "misc"])).pending, []);
  });

  it("does not count choosing the suggested meaning again as a correction", () => {
    assert.deepEqual(reviewState(COLUMNS, { market: "country" }, new Set()).corrected, []);
  });
});

describe("semanticMapForUpload", () => {
  it("sends every imported column with its final meaning", () => {
    assert.deepEqual(semanticMapForUpload(COLUMNS, { notes: "text" }, new Set(["misc"])),
      { market: "country", notes: "text" });
  });
});

describe("helpers", () => {
  it("bands confidence and groups choices by category", () => {
    assert.equal(confidenceBand(0.9), "high");
    assert.equal(confidenceBand(0.75), "medium");
    assert.equal(confidenceBand(0.3), "low");
    const groups = groupChoices([
      { value: "country", label: "Country", category: "geography" },
      { value: "city", label: "City", category: "geography" },
      { value: "revenue", label: "Revenue", category: "financial" },
    ]);
    assert.deepEqual(groups.map((g) => [g.label, g.items.length]), [["Geography", 2], ["Financial", 1]]);
  });
});
