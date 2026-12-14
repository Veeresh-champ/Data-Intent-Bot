// Tests for people-sample.mjs (the Worker's treg people sample).
// D1 is replaced by a real SQLite database (node:sqlite) running the same
// migration; treg and the FastAPI session are mocked. Run: npm run test:unit
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  ENDPOINT_ID, NOT_CONFIGURED_MESSAGE, PAGE_SIZE, buildSearch, discoverEndpoint, estimateCost, normalizePeople, peopleSample,
  resetCatalogCache,
} from "../people-sample.mjs";

const SITE = "https://site.example";
const TOKEN = "treg_secret_token_value_123"; // gitleaks:allow (fake token for tests)
const MIGRATION = readFileSync(new URL("../migrations/0001_people_sample_usage.sql", import.meta.url), "utf8");

/** Minimal D1 API (prepare/bind/first/all/run) over node:sqlite. */
function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  const d1 = {
    sqlite,
    failInsert: false,
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) {
          args = values;
          return statement;
        },
        async first() {
          return sqlite.prepare(sql).get(...args) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...args) };
        },
        async run() {
          if (d1.failInsert && /^\s*INSERT/i.test(sql)) throw new Error("D1_ERROR");
          return sqlite.prepare(sql).run(...args);
        },
      };
      return statement;
    },
  };
  return d1;
}

const person = (n) => ({
  id: 100 + n,
  name: `Person ${n}`,
  position: "VP Sales",
  seniority: "vp",
  department: "sales",
  location: { country: { code: "IN", name: "India" }, address: "Bengaluru, Karnataka, IN" },
  socials: { linkedinUrl: `https://www.linkedin.com/in/p${n}` },
  experiences: [{ isCurrent: true, position: "VP Sales", company: { name: "Acme", domain: "acme.com" } }],
});

function tregResponse({ status = 200, body = { items: [1, 2, 3, 4, 5].map(person) }, headers = {} } = {}) {
  const all = { "content-type": "application/json", "x-treg-call-id": "call_abc", "x-treg-cost-micro": "98000", ...headers };
  // `undefined` removes a default header (e.g. no cost header on a refusal).
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)),
  });
}

// Shape of the public catalog's answer (GET https://treg.to/catalog/search), trimmed
// from a real response; the cost block is the one listed for this endpoint.
const CATALOG_ENTRY = {
  id: "companyenrich.people.search", provider: "companyenrich", method: "POST", path: "/v2/people/search",
  cost: { type: "per_result", currency: "credit", unit: "record", note: "2 credits per person returned; an empty page costs 2.",
    usd: 0.0784, usd_min: 0.0196, usd_default: 0.0196 },
  status: null, superseded_by: null, platform_eligible: true, verified: "2026-12-03",
};
const catalogResponse = (results = [CATALOG_ENTRY]) =>
  new Response(JSON.stringify({ query: "people", count: results.length, total: results.length, results, hints: [] }), { status: 200 });

/** fetch mock: the session lookup, the catalog search, then the queued treg answers. */
function mockFetch({ session = { user: { user_id: "64a1b2c3d4e5f60718293a4b" } }, sessionStatus = 200, treg = [], catalog } = {}) {
  const calls = [];
  const queue = [...treg];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/session")) {
      return new Response(JSON.stringify(session), { status: sessionStatus });
    }
    if (String(url).startsWith("https://treg.to/catalog/search")) {
      if (catalog instanceof Error) throw catalog;
      return catalog ?? catalogResponse();
    }
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next ?? tregResponse();
  };
  impl.calls = calls;
  impl.tregCalls = () => calls.filter((c) => c.url.startsWith("https://treg.to/call/"));
  impl.catalogCalls = () => calls.filter((c) => c.url.startsWith("https://treg.to/catalog/"));
  return impl;
}

function request(body, { path = "/api/people-sample", method = "POST", origin = SITE, cookie = "intentbot.session_token=abc" } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  return new Request(`${SITE}${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

const KEY = "7d4b1e9c-2f3a-4b5c-8d6e-0f1a2b3c4d5e"; // gitleaks:allow (fake idempotency key)
const CRITERIA = { job_title: ["VP Sales"], seniority: ["vp"], country: ["in"], industry: ["Software"] };

let db;
let env;
let logs;
const originalLog = console.log;

beforeEach(() => {
  db = fakeD1();
  env = { TREG_API_TOKEN: TOKEN, PEOPLE_USAGE_DB: db, BACKEND_URL: "https://api.example" };
  resetCatalogCache();
  logs = [];
  console.log = (...args) => logs.push(args.join(" "));
});

afterEach(() => {
  console.log = originalLog;
});

const rows = () => db.sqlite.prepare("SELECT * FROM people_sample_usage ORDER BY timestamp").all();
const run = (body, fetchImpl, options) =>
  peopleSample(request(body, options), env, { fetch: fetchImpl, sleep: async () => {} });

describe("criteria", () => {
  it("sends only verified fields and always pageSize 5", () => {
    const { body, applied, notApplied } = buildSearch({ ...CRITERIA, company_size: ["51-200"], department: ["Sales Ops"] });
    assert.equal(body.pageSize, PAGE_SIZE);
    assert.equal(PAGE_SIZE, 5);
    assert.deepEqual(body.filter, { position: ["VP Sales"], seniority: ["vp"], department: ["sales-ops"], country: ["IN"] });
    assert.deepEqual(body.company, { filter: { employees: ["51-200"] } });
    assert.deepEqual(notApplied, [{ field: "industry", value: "Software" }]);
    assert.ok(!JSON.stringify(body).includes("Software"));
    assert.deepEqual(applied.country, ["IN"]);
  });

  it("refuses unknown fields, bad values and an unfiltered search", () => {
    assert.throws(() => buildSearch({ salary: ["1"] }), /Unknown criteria/);
    assert.throws(() => buildSearch({ seniority: ["boss"] }), /not a valid seniority/);
    assert.throws(() => buildSearch({ country: ["India"] }), /not a valid country/);
    assert.throws(() => buildSearch({ company_size: ["huge"] }), /not a valid company size/);
    assert.throws(() => buildSearch({ industry: ["Software"] }), /no criteria/);
    assert.throws(() => buildSearch({ job_title: Array(6).fill("a") }), /at most 5/);
  });
});

describe("people", () => {
  it("keeps provider values and never more than five", () => {
    const people = normalizePeople({ items: [1, 2, 3, 4, 5, 6, 7].map(person) });
    assert.equal(people.length, 5);
    assert.deepEqual(people[0], {
      id: "101", name: "Person 1", title: "VP Sales", seniority: "vp", department: "sales", company: "Acme",
      company_domain: "acme.com", country: "India", location: "Bengaluru, Karnataka, IN",
      linkedin_url: "https://www.linkedin.com/in/p1",
    });
  });

  it("does not invent missing fields", () => {
    const [only] = normalizePeople({ items: [{ id: 1, socials: { linkedinUrl: "javascript:alert(1)" } }] });
    assert.equal(only.name, null);
    assert.equal(only.company, null);
    assert.equal(only.linkedin_url, null);
  });
});

describe("POST /api/people-sample", () => {
  it("ignores other paths", async () => {
    assert.equal(await peopleSample(request({}, { path: "/api/chat" }), env, { fetch: mockFetch() }), null);
  });

  it("needs a signed-in session", async () => {
    const fetchImpl = mockFetch({ sessionStatus: 401 });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 401);
    assert.equal(fetchImpl.tregCalls().length, 0);
    const noCookie = await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch(), { cookie: null });
    assert.equal(noCookie.status, 401);
    assert.equal(rows().length, 0);
  });

  it("refuses requests from another site", async () => {
    const fetchImpl = mockFetch();
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl, { origin: "https://evil.example" });
    assert.equal(response.status, 403);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it("calls treg once with five rows, the token, the customer tag and a cost ceiling", async () => {
    const fetchImpl = mockFetch({ treg: [tregResponse({ body: { items: [1, 2, 3, 4, 5, 6, 7].map(person) } })] });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text);
    assert.equal(body.people.length, 5);
    assert.deepEqual(body.not_applied, [{ field: "industry", value: "Software" }]);

    const [call] = fetchImpl.tregCalls();
    assert.equal(fetchImpl.tregCalls().length, 1);
    assert.equal(call.url, `https://treg.to/call/${ENDPOINT_ID}`);
    assert.equal(call.init.method, "POST");
    assert.equal(JSON.parse(call.init.body).pageSize, 5);
    assert.equal(call.init.headers["x-treg-token"], TOKEN);
    assert.equal(call.init.headers["x-treg-meta"], "customer=64a1b2c3d4e5f60718293a4b");
    assert.equal(call.init.headers["x-treg-route-max-cost"], "0.25");
    assert.match(call.init.headers["idempotency-key"], /^[0-9a-f]{64}$/);

    // The session lookup gets the cookie only, never the treg token.
    const session = fetchImpl.calls[0];
    assert.equal(session.url, "https://api.example/api/session");
    assert.ok(!JSON.stringify(session.init).includes(TOKEN));

    // Nothing secret reaches the browser or the logs.
    for (const secret of [TOKEN, "x-treg", "customer=", "call_abc", "98000"]) assert.ok(!text.includes(secret), secret);
    assert.ok(!logs.join("\n").includes(TOKEN));

    const [row] = rows();
    assert.equal(row.status, "success");
    assert.equal(row.user_id, "64a1b2c3d4e5f60718293a4b");
    assert.equal(row.endpoint_id, ENDPOINT_ID);
    assert.equal(row.rows_returned, 5);
    assert.equal(row.treg_call_id, "call_abc");
    assert.equal(row.cost_micro, 98000);
    assert.equal(row.cost_state, "settled");
    assert.deepEqual(JSON.parse(row.search_criteria).applied.seniority, ["vp"]);
  });

  it("records invalid criteria without calling treg", async () => {
    const fetchImpl = mockFetch();
    const response = await run({ criteria: { seniority: ["boss"] }, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 422);
    assert.equal(fetchImpl.tregCalls().length, 0);
    assert.equal(rows()[0].status, "invalid_criteria");
  });

  it("needs an idempotency key", async () => {
    const response = await run({ criteria: CRITERIA }, mockFetch());
    assert.equal(response.status, 400);
  });

  it("does not call treg without a token or a usage database", async () => {
    const fetchImpl = mockFetch();
    delete env.TREG_API_TOKEN;
    const refused = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).error.message, NOT_CONFIGURED_MESSAGE);
    assert.equal(rows()[0].status, "not_configured");
    env.TREG_API_TOKEN = TOKEN;
    delete env.PEOPLE_USAGE_DB;
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl)).status, 503);
    assert.equal(fetchImpl.tregCalls().length, 0);
  });

  it("makes no paid call when the usage row cannot be written", async () => {
    db.failInsert = true;
    const fetchImpl = mockFetch();
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 503);
    assert.equal(fetchImpl.tregCalls().length, 0);
  });

  it("retries a timeout once with the same idempotency key", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    const fetchImpl = mockFetch({ treg: [timeout, tregResponse()] });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 200);
    const [first, second] = fetchImpl.tregCalls();
    assert.equal(first.init.headers["idempotency-key"], second.init.headers["idempotency-key"]);
    assert.equal(rows().length, 1);
  });

  it("reports a timeout when both attempts fail", async () => {
    const timeout = new DOMException("timed out", "TimeoutError");
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [timeout, timeout] }));
    assert.equal(response.status, 504);
    assert.equal(rows()[0].status, "timeout");
    assert.equal(rows()[0].cost_state, "unknown");
  });

  it("stores a replay as cost 0 with the original charge", async () => {
    const replay = tregResponse({ headers: { "x-treg-cost-micro": "0", "x-treg-original-cost-micro": "98000", "x-treg-idempotent-replay": "true" } });
    await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [replay] }));
    const [row] = rows();
    assert.equal(row.cost_micro, 0);
    assert.equal(row.original_cost_micro, 98000);
    assert.equal(row.cost_state, "replay");
  });

  it("keeps a missing cost header as unknown, not zero", async () => {
    const own = new Response(JSON.stringify({ items: [person(1)] }), { status: 200, headers: { "x-treg-call-id": "c1" } });
    await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [own] }));
    assert.equal(rows()[0].cost_micro, null);
    assert.equal(rows()[0].cost_state, "not_metered");
  });

  it("returns an empty result as empty", async () => {
    const empty = tregResponse({ body: { items: [] }, headers: { "x-treg-result-state": "empty", "x-treg-cost-micro": "19600" } });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [empty] }));
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.people, []);
    assert.equal(rows()[0].status, "empty");
    assert.equal(rows()[0].cost_micro, 19600);
  });

  const refusal = (status, code, extra = {}) =>
    tregResponse({ status, body: { error: code, balance_micro: 12, topup_url: "https://treg.to/topup", ...extra },
      headers: { "x-treg-error": "1", "x-treg-error-code": code, "x-treg-cost-micro": undefined } });

  for (const [status, code, expected, usage] of [
    [402, "insufficient_balance", 503, "team_unavailable"],
    [403, "funds_required", 503, "team_unavailable"],
    [402, "route_max_cost", 422, "cost_limit"],
    [429, "tag_spend_cap_reached", 429, "customer_budget"],
    [403, "tag_blocked", 403, "customer_blocked"],
    [401, "not_authenticated", 503, "failed_auth"],
    [429, "org_rate_limit", 503, "busy"],
    [409, "idempotency_in_progress", 409, "duplicate"],
  ]) {
    it(`maps treg ${status} ${code} without leaking the body`, async () => {
      const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [refusal(status, code)] }));
      assert.equal(response.status, expected);
      const text = await response.text();
      for (const leak of ["balance", "topup", "treg.to", code]) assert.ok(!text.includes(leak), leak);
      assert.equal(rows()[0].status, usage);
    });
  }

  it("treats a provider error (no X-Treg-Error) as the provider's", async () => {
    const provider = tregResponse({ status: 400, body: { message: "bad filter" }, headers: { "x-treg-cost-micro": undefined } });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [provider] }));
    assert.equal(response.status, 422);
    assert.ok(!(await response.text()).includes("bad filter"));
    const failed = tregResponse({ status: 503, body: {}, headers: { "x-treg-cost-micro": undefined } });
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ treg: [failed] }))).status, 502);
  });

  it("rate-limits each person, counting only calls that reached treg", async () => {
    env.PEOPLE_SAMPLE_PER_10_MIN = "2";
    const fetchImpl = mockFetch({ treg: [tregResponse(), tregResponse(), tregResponse()] });
    await run({ criteria: { seniority: ["boss"] }, idempotency_key: KEY }, fetchImpl);
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl)).status, 200);
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl)).status, 200);
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl)).status, 429);
    assert.equal(fetchImpl.tregCalls().length, 2);
  });
});

describe("GET /api/people-sample/usage", () => {
  it("returns only the signed-in person's rows", async () => {
    await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch());
    await run({ criteria: CRITERIA, idempotency_key: KEY }, mockFetch({ session: { user: { user_id: "someone_else" } } }));
    const response = await peopleSample(request(null, { path: "/api/people-sample/usage", method: "GET" }), env,
      { fetch: mockFetch() });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.usage.length, 1);
    assert.equal(body.usage[0].status, "success");
    assert.equal(body.usage[0].cost_micro, 98000);
    assert.ok(!("user_id" in body.usage[0]));
    assert.ok(!("idempotency_key" in body.usage[0]));
  });

  it("needs a session", async () => {
    const response = await peopleSample(request(null, { path: "/api/people-sample/usage", method: "GET" }), env,
      { fetch: mockFetch({ sessionStatus: 401 }) });
    assert.equal(response.status, 401);
  });
});

describe("treg catalog", () => {
  it("prices a five-person page from the catalog cost block", () => {
    assert.equal(estimateCost(CATALOG_ENTRY.cost), 0.098);
    assert.equal(estimateCost({ type: "free" }), 0);
    assert.equal(estimateCost({ type: "per_call", usd: 0.01 }), 0.01);
    assert.equal(estimateCost({ type: "per_result" }), null);
  });

  it("uses the id the catalog returns, searched without the token", async () => {
    const fetchImpl = mockFetch();
    const found = await discoverEndpoint(fetchImpl);
    assert.equal(found.id, ENDPOINT_ID);
    assert.equal(found.estimate_usd, 0.098);
    const [call] = fetchImpl.catalogCalls();
    assert.match(call.url, /^https:\/\/treg\.to\/catalog\/search\?q=/);
    assert.ok(!JSON.stringify(call.init).includes(TOKEN));
  });

  it("falls back to the plain 'people' search, and refuses a missing or superseded endpoint", async () => {
    let n = 0;
    const twoStep = async (url) => {
      n += 1;
      return n === 1 ? catalogResponse([]) : catalogResponse();
    };
    assert.equal((await discoverEndpoint(twoStep)).id, ENDPOINT_ID);
    resetCatalogCache();
    await assert.rejects(discoverEndpoint(async () => catalogResponse([])));
    resetCatalogCache();
    await assert.rejects(discoverEndpoint(async () => catalogResponse([{ ...CATALOG_ENTRY, superseded_by: "x.y" }])));
  });

  it("makes no paid call when the catalog cannot be read", async () => {
    const fetchImpl = mockFetch({ catalog: new Error("offline") });
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 503);
    assert.equal(fetchImpl.tregCalls().length, 0);
    assert.equal(rows()[0].status, "catalog_unavailable");
  });

  it("makes no paid call when the listed price is over the limit", async () => {
    env.TREG_MAX_COST_USD = "0.05";
    const fetchImpl = mockFetch();
    const response = await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error.code, "price_over_limit");
    assert.equal(fetchImpl.tregCalls().length, 0);
    assert.equal(rows()[0].status, "price_over_limit");
  });

  it("still reads the older TREG_TOKEN secret", async () => {
    delete env.TREG_API_TOKEN;
    env.TREG_TOKEN = TOKEN;
    const fetchImpl = mockFetch();
    assert.equal((await run({ criteria: CRITERIA, idempotency_key: KEY }, fetchImpl)).status, 200);
    assert.equal(fetchImpl.tregCalls()[0].init.headers["x-treg-token"], TOKEN);
  });
});

describe("GET /api/people-sample/status", () => {
  it("reports not configured with the exact message, and the catalog price", async () => {
    delete env.TREG_API_TOKEN;
    const response = await run(undefined, mockFetch(), { path: "/api/people-sample/status", method: "GET" });
    const body = await response.json();
    assert.equal(body.configured, false);
    assert.equal(body.live, "not_configured");
    assert.equal(body.message, NOT_CONFIGURED_MESSAGE);
    assert.equal(body.endpoint.id, ENDPOINT_ID);
    assert.equal(body.price_ok, true);
  });

  it("needs a session", async () => {
    const response = await run(undefined, mockFetch(), { path: "/api/people-sample/status", method: "GET", cookie: "" });
    assert.equal(response.status, 401);
  });
});
