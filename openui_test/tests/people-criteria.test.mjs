// Tests for src/lib/people-criteria.ts (criteria for the people sample, taken
// from the answer's own query). Node runs the TypeScript file directly.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { criteriaFromQuery, filterOf, hasSearchableCriteria } from "../src/lib/people-criteria.ts";

describe("criteriaFromQuery", () => {
  it("maps supported fields from a find filter", () => {
    const { criteria, chips } = criteriaFromQuery({
      operation: "find",
      filters: {
        job_title: { $regex: "^VP Sales$", $options: "i" },
        seniority: { $in: ["Director", "VP", "Chief"] },
        Department: "Sales Operations",
        country: "India",
        industry: "Software",
        employees: { $gte: 100, $lte: 400 },
        website: "https://www.acme.com/about",
        revenue: { $gt: 5 },
      },
    });
    assert.deepEqual(criteria, {
      job_title: ["VP Sales"],
      seniority: ["director", "vp", "c-suite"],
      department: ["sales-operations"],
      country: ["IN"],
      industry: ["Software"],
      company_size: ["51-200", "201-500"],
      company_domain: ["acme.com"],
    });
    assert.ok(chips.every((chip) => chip.from));
  });

  it("reads the first $match of a pipeline and nested $and/$or", () => {
    const query = {
      operation: "aggregate",
      pipeline: [{ $match: { $and: [{ country: { $in: ["US", "United Kingdom", "usa"] } }, { $or: [{ title: "CTO" }] }] } },
        { $group: { _id: "$industry" } }],
    };
    assert.deepEqual(criteriaFromQuery(query).criteria, { country: ["US", "GB"], job_title: ["CTO"] });
    assert.deepEqual(filterOf({ operation: "aggregate", pipeline: [{ $group: {} }] }), {});
  });

  it("never guesses: unknown values and other fields are left out", () => {
    const { criteria } = criteriaFromQuery({
      operation: "find",
      filters: { seniority: "Rockstar", country: { $in: ["Atlantis", "ZZ"] }, job_title: { $regex: "(a|b)+" }, revenue: 10, status: "open" },
    });
    assert.deepEqual(criteria, {});
    assert.equal(hasSearchableCriteria(criteria), false);
  });

  it("industry alone is not searchable", () => {
    assert.equal(hasSearchableCriteria({ industry: ["Software"] }), false);
    assert.equal(hasSearchableCriteria({ country: ["IN"] }), true);
  });

  it("maps text and numeric company sizes to the provider's bands", () => {
    const text = criteriaFromQuery({ operation: "find", filters: { company_size: { $in: ["51-200", "1,000-5,000 employees", "10k+"] } } });
    // "1,000-5,000" touches 501-1K (1,000) and 1K-5K; "10k+" starts at 10,000, the top of 5K-10K.
    assert.deepEqual(text.criteria.company_size, ["51-200", "501-1K", "1K-5K", "5K-10K", "over-10K"]);
    const number = criteriaFromQuery({ operation: "find", filters: { employee_count: 45 } });
    assert.deepEqual(number.criteria.company_size, ["11-50"]);
  });
});
