// Tests for src/lib/column-mapping.ts (the import patchbay's rules).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkMapping, guessTarget, initialMapping } from "../src/lib/column-mapping.ts";

const COLUMNS = [
  { name: "company_name", original: "Company Name", type: "str" },
  { name: "emp_count", original: "Emp Count", type: "int" },
  { name: "country", original: "Country", type: "str" },
  { name: "notes", original: "Notes", type: "str" },
];
const TARGETS = [{ name: "company" }, { name: "country" }, { name: "employees" }, { name: "revenue" }];

describe("guessTarget", () => {
  it("prefers exact names, then same letters, then close names", () => {
    assert.deepEqual(guessTarget(COLUMNS[2], TARGETS), { target: "country", confidence: "exact" });
    assert.deepEqual(guessTarget({ name: "countryname", original: "Country-Name", type: "str" }, [{ name: "country_name" }]),
      { target: "country_name", confidence: "exact" });
    assert.deepEqual(guessTarget(COLUMNS[0], TARGETS), { target: "company", confidence: "guess" });
    assert.deepEqual(guessTarget(COLUMNS[3], TARGETS), { target: "notes", confidence: "new" });
  });

  it("does not match tiny fragments", () => {
    assert.equal(guessTarget({ name: "paid", original: "Paid", type: "bool" }, [{ name: "id" }]).confidence, "new");
  });
});

describe("initialMapping and checkMapping", () => {
  it("keeps detected names for a new dataset and sends no mapping", () => {
    const mapping = initialMapping(COLUMNS, null);
    const check = checkMapping(COLUMNS, mapping, null);
    assert.deepEqual(check.columnMap, {});
    assert.deepEqual(check.errors, []);
  });

  it("maps onto an existing dataset and lists missing and new fields", () => {
    const mapping = initialMapping(COLUMNS, TARGETS);
    const check = checkMapping(COLUMNS, mapping, TARGETS);
    assert.deepEqual(check.columnMap, { company_name: "company" });
    assert.deepEqual(check.missing, ["employees", "revenue"]);
    assert.deepEqual(check.added, ["emp_count", "notes"]);
  });

  it("reports duplicates, bad names and an empty mapping", () => {
    const mapping = initialMapping(COLUMNS, null);
    mapping.emp_count = { target: "company_name", confidence: "guess" };
    mapping.notes = { target: "Bad Name", confidence: "new" };
    const check = checkMapping(COLUMNS, mapping, null);
    assert.equal(check.errors.length, 2);
    assert.match(check.errors.join(" "), /both go into "company_name"/);
    assert.match(check.errors.join(" "), /not a valid field name/);

    const none = Object.fromEntries(COLUMNS.map((c) => [c.name, { target: c.name, confidence: "skip" }]));
    assert.match(checkMapping(COLUMNS, none, null).errors.join(" "), /Every column is left out/);
    assert.deepEqual(checkMapping(COLUMNS, none, null).columnMap,
      { company_name: "", emp_count: "", country: "", notes: "" });
  });
});
