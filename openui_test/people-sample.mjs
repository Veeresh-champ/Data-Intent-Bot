// Five-person people sample through treg (https://treg.to), called from this
// Cloudflare Worker only. The browser never sees the treg token, the customer
// tag or treg's own error bodies.
//
//   POST /api/people-sample        {criteria, idempotency_key}  -> up to 5 people
//   GET  /api/people-sample/usage  the signed-in person's own sample requests
//   GET  /api/people-sample/status configured? endpoint found in the catalog, and its price
//
// Flow for a sample: who is asking (the FastAPI session, server side) ->
// validate the criteria against the verified CompanyEnrich schema -> per-user
// rate limit -> write a "pending" usage row in D1 -> one treg call with
// pageSize 5 -> settle the usage row (call id, cost in micro-USD, rows, status)
// -> return the people. A paid call is never made without its usage row.
//
// Endpoint: companyenrich.people.search (POST /v2/people/search). Before a call
// the id is looked up in the public treg catalog (GET /catalog/search, no token
// needed) and only the id the catalog returns is called; the catalog's price
// for five people must fit under TREG_MAX_COST_USD, or nothing is called.
//
// Configuration (wrangler.jsonc / Worker secrets, see docs/PEOPLE_SAMPLE.md):
//   TREG_API_TOKEN            secret, org-scoped treg token (never in git or logs);
//                             TREG_TOKEN is still read for older deployments
//   PEOPLE_USAGE_DB           D1 binding with migrations/0001_people_sample_usage.sql
//   TREG_MAX_COST_USD         optional ceiling per call (X-Treg-Route-Max-Cost), default 0.25
//   PEOPLE_SAMPLE_PER_10_MIN  optional, default 5
//   PEOPLE_SAMPLE_PER_DAY     optional, default 30

export const SAMPLE_PATH = "/api/people-sample";
export const USAGE_PATH = "/api/people-sample/usage";
export const STATUS_PATH = "/api/people-sample/status";
/** The catalog entry to use; the id actually called is the one the catalog returns. */
export const ENDPOINT_ID = "companyenrich.people.search";
export const PAGE_SIZE = 5;
const TREG_BASE = "https://treg.to";
const CATALOG_QUERIES = ["companyenrich people search", "people"];
const CATALOG_TTL_MS = 60 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 10_000;
export const NOT_CONFIGURED_MESSAGE =
  "Treg integration is not configured yet. Please configure the API credentials to retrieve the sample.";
const DEFAULT_BACKEND_URL = "https://intentbot-api.onrender.com";
const DEFAULT_MAX_COST_USD = "0.25";
const TREG_TIMEOUT_MS = 25_000;
const SESSION_TIMEOUT_MS = 15_000;

// Values from the endpoint's catalog schema (filter.seniority note, and
// companyenrich.companies.search filter.employees note).
export const SENIORITIES = ["owner", "founder", "c-suite", "partner", "vp", "head", "director", "manager", "senior",
  "entry", "intern"];
export const COMPANY_SIZES = ["1-10", "11-50", "51-200", "201-500", "501-1K", "1K-5K", "5K-10K", "over-10K"];
// Criteria the endpoint has no person filter for: accepted, reported back as
// "not applied", never sent (the provider would ignore them and answer unfiltered).
const UNSUPPORTED = ["industry"];
const CRITERIA = ["job_title", "seniority", "department", "country", "company_size", "company_domain", ...UNSUPPORTED];

// Statuses that did not reach treg do not count against the rate limit.
const NOT_CALLED = ["invalid_criteria", "rate_limited", "not_configured", "catalog_unavailable", "price_over_limit"];

/** The treg token (Worker secret TREG_API_TOKEN, or the older name TREG_TOKEN). */
export function tregToken(env) {
  return String(env.TREG_API_TOKEN ?? env.TREG_TOKEN ?? "").trim();
}

// ------------------------------------------------------------ catalog

let catalogCache = null;

/** Tests only: forget the cached catalog lookup. */
export function resetCatalogCache() {
  catalogCache = null;
}

/**
 * Price of one five-person page from a catalog cost block, in USD, or null
 * when the catalog gives no usable price (then nothing is called).
 */
export function estimateCost(cost) {
  if (!cost || typeof cost !== "object") return null;
  if (cost.type === "free") return 0;
  const each = [cost.usd_default, cost.usd_min, cost.usd].find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (each === undefined) return null;
  return cost.type === "per_result" ? Math.round(each * PAGE_SIZE * 1e6) / 1e6 : each;
}

/**
 * Finds the endpoint in treg's public catalog (GET /catalog/search). Returns
 * {id, method, path, estimate_usd, price_note, verified} or throws. Cached for an hour.
 */
export async function discoverEndpoint(fetchImpl, now = Date.now()) {
  if (catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.value;
  let found = null;
  for (const query of CATALOG_QUERIES) {
    const response = await fetchImpl(`${TREG_BASE}/catalog/search?q=${encodeURIComponent(query)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`catalog search answered ${response.status}`);
    const body = await response.json();
    found = (Array.isArray(body?.results) ? body.results : []).find((entry) => entry?.id === ENDPOINT_ID);
    if (found) break;
  }
  if (!found) throw new Error("endpoint not in the catalog");
  if (found.superseded_by || found.platform_eligible === false || (found.status && found.status !== "ok")) {
    throw new Error("endpoint is not available");
  }
  if (String(found.method ?? "POST").toUpperCase() !== "POST") throw new Error("unexpected method");
  const value = {
    id: found.id,
    method: "POST",
    path: found.path ?? null,
    estimate_usd: estimateCost(found.cost),
    price_note: typeof found.cost?.note === "string" ? found.cost.note.slice(0, 300) : null,
    verified: found.verified ?? null,
  };
  catalogCache = { at: now, value };
  return value;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const failure = (status, code, message) => json({ ok: false, error: { code, message } }, status);

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function maxCost(value) {
  const text = String(value ?? "").trim();
  return /^\d{1,3}(\.\d{1,6})?$/.test(text) && Number(text) > 0 ? text : DEFAULT_MAX_COST_USD;
}

// ------------------------------------------------------------ criteria

class CriteriaError extends Error {}

function list(value, name, { max, pattern, maxLength = 80, transform = (v) => v }) {
  if (value == null || value === "") return [];
  const items = Array.isArray(value) ? value : [value];
  if (items.length > max) throw new CriteriaError(`Use at most ${max} values for ${name.replace("_", " ")}.`);
  const out = [];
  for (const item of items) {
    if (typeof item !== "string") throw new CriteriaError(`Every ${name.replace("_", " ")} must be text.`);
    const clean = transform(item.trim().replace(/\s+/g, " "));
    if (!clean) continue;
    if (clean.length > maxLength || (pattern && !pattern.test(clean))) {
      throw new CriteriaError(`"${clean.slice(0, 40)}" is not a valid ${name.replace("_", " ")}.`);
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/**
 * Validate the browser's criteria and build the exact treg request body.
 * Only fields of the verified schema are sent; pageSize is always 5.
 */
export function buildSearch(criteria) {
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) {
    throw new CriteriaError("Send the search criteria as an object.");
  }
  const unknown = Object.keys(criteria).filter((key) => !CRITERIA.includes(key));
  if (unknown.length) throw new CriteriaError(`Unknown criteria: ${unknown.slice(0, 3).join(", ")}.`);

  const applied = {
    job_title: list(criteria.job_title, "job_title", { max: 5, pattern: /^[\p{L}\p{N} .,&/()+'-]+$/u }),
    seniority: list(criteria.seniority, "seniority", {
      max: SENIORITIES.length, transform: (v) => v.toLowerCase(), pattern: new RegExp(`^(${SENIORITIES.join("|")})$`),
    }),
    department: list(criteria.department, "department", {
      max: 5, maxLength: 60, transform: (v) => v.toLowerCase().replace(/[\s_]+/g, "-"), pattern: /^[a-z0-9][a-z0-9/-]*$/,
    }),
    country: list(criteria.country, "country", { max: 10, transform: (v) => v.toUpperCase(), pattern: /^[A-Z]{2}$/ }),
    company_size: list(criteria.company_size, "company_size", {
      max: COMPANY_SIZES.length, pattern: new RegExp(`^(${COMPANY_SIZES.join("|")})$`),
    }),
    company_domain: list(criteria.company_domain, "company_domain", {
      max: 10, maxLength: 253, transform: (v) => v.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""),
      pattern: /^(?=.{3,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/,
    }),
  };
  const notApplied = UNSUPPORTED.flatMap((key) =>
    list(criteria[key], key, { max: 10 }).map((value) => ({ field: key, value })));

  const filter = {};
  if (applied.job_title.length) filter.position = applied.job_title;
  if (applied.seniority.length) filter.seniority = applied.seniority;
  if (applied.department.length) filter.department = applied.department;
  if (applied.country.length) filter.country = applied.country;
  if (applied.company_domain.length) filter.domain = applied.company_domain;
  const body = { pageSize: PAGE_SIZE };
  if (Object.keys(filter).length) body.filter = filter;
  if (applied.company_size.length) body.company = { filter: { employees: applied.company_size } };
  if (!body.filter && !body.company) {
    // An unfiltered search would be paid for and say nothing about this answer.
    throw new CriteriaError("This search has no criteria people can be matched on "
      + "(job title, seniority, department, country, company size or company domain).");
  }
  const kept = Object.fromEntries(Object.entries(applied).filter(([, v]) => v.length));
  return { body, applied: kept, notApplied };
}

// ------------------------------------------------------------ people

const text = (value, max = 200) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);

function linkedin(value) {
  const url = text(value, 300);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && /(^|\.)linkedin\.com$/.test(parsed.hostname) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** Provider fields as returned (no guessing), at most five people. */
export function normalizePeople(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  return items.slice(0, PAGE_SIZE).filter((item) => item && typeof item === "object").map((item) => {
    const experiences = Array.isArray(item.experiences) ? item.experiences : [];
    const current = experiences.find((e) => e && e.isCurrent) ?? experiences[0] ?? {};
    const location = item.location && typeof item.location === "object" ? item.location : {};
    const name = text(item.name) ?? ([text(item.firstName), text(item.lastName)].filter(Boolean).join(" ") || null);
    return {
      id: item.id == null ? null : String(item.id).slice(0, 64),
      name,
      title: text(item.position) ?? text(current.position),
      seniority: text(item.seniority, 40),
      department: text(item.department, 80),
      company: text(current.company?.name),
      company_domain: text(current.company?.domain, 253),
      country: text(location.country?.name, 80) ?? text(location.country?.code, 8),
      location: text(location.address) ?? ([text(location.city?.name), text(location.state?.name)].filter(Boolean).join(", ") || null),
      linkedin_url: linkedin(item.socials?.linkedinUrl),
    };
  });
}

// ------------------------------------------------------------ treg

/** Integer micro-USD from a header, or null when absent or malformed. */
export function micro(value) {
  return value != null && /^\d{1,15}$/.test(value.trim()) ? Number.parseInt(value, 10) : null;
}

const TEAM_LEVEL = new Set(["insufficient_balance", "funds_required", "own_key_required", "platform_daily_cap_reached",
  "trial_allowance_reached", "provider_capacity_unavailable", "capability_pinned"]);
const BUSY = new Set(["share_busy", "upstream_busy", "provider_rate_limited", "org_concurrency_limit", "org_rate_limit",
  "team_backpressure", "platform_cap_unavailable", "member_spend_cap_unavailable", "tag_budget_unavailable",
  "trial_allowance_unavailable", "route_failed"]);

/**
 * What the person sees for a failed call, and the usage status. treg's own
 * refusals carry X-Treg-Error: 1; anything else is the provider's answer.
 * Bodies are never forwarded: team-level ones reveal the balance or top-up URL.
 */
export function classifyFailure(status, headers, body) {
  const fromTreg = headers.get("x-treg-error") === "1";
  const code = (headers.get("x-treg-error-code") || (fromTreg && typeof body?.error === "string" ? body.error : "") || "")
    .slice(0, 64);
  if (fromTreg) {
    if (status === 401) return { status: "failed_auth", http: 503, code: "not_configured", message: "People search is not available right now." };
    if (code === "route_max_cost") return { status: "cost_limit", http: 422, code: "cost_limit", message: "This search would cost more than the allowed limit, so it was not run." };
    if (code === "tag_spend_cap_reached") return { status: "customer_budget", http: 429, code: "budget_reached", message: "You have reached today's people-search limit. It resets at midnight UTC." };
    if (code === "tag_blocked") return { status: "customer_blocked", http: 403, code: "blocked", message: "People search is turned off for your account." };
    if (TEAM_LEVEL.has(code)) return { status: "team_unavailable", http: 503, code: "unavailable", message: "People search is temporarily unavailable." };
    if (BUSY.has(code) || status === 503) return { status: "busy", http: 503, code: "busy", message: "The people-search service is busy. Try again in a minute." };
    if (status === 409) return { status: "duplicate", http: 409, code: "duplicate", message: "This search is already running. Wait a moment." };
    if (code === "opted_out" || status === 451) return { status: "opted_out", http: 200, code: "opted_out", message: "No results can be shown for this search." };
    if (status === 422 || status === 400) return { status: "invalid_criteria", http: 422, code: "invalid_criteria", message: "The people-search service did not accept these criteria." };
    if (status === 429) return { status: "busy", http: 503, code: "busy", message: "The people-search service is busy. Try again in a minute." };
    return { status: "treg_error", http: 502, code: "unavailable", message: "People search is temporarily unavailable." };
  }
  if (status === 429 || status >= 500 || status === 424) {
    return { status: "provider_error", http: 502, code: "provider_error", message: "The data provider did not answer. Try again later." };
  }
  return { status: "invalid_criteria", http: 422, code: "invalid_criteria", message: "The data provider did not accept these criteria." };
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The one place that calls treg. Tags the call with the signed-in person
 * (X-Treg-Meta: customer=<id>), caps its price, and retries only with the
 * same Idempotency-Key, so a retry is replayed instead of charged again.
 */
export async function callTreg({ body, customer, idempotencyKey, env, fetchImpl, sleep, endpointId = ENDPOINT_ID }) {
  const headers = {
    "content-type": "application/json",
    "x-treg-token": tregToken(env),
    "x-treg-meta": `customer=${customer}`,
    "x-treg-route-max-cost": maxCost(env.TREG_MAX_COST_USD),
    "idempotency-key": idempotencyKey,
  };
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(`${TREG_BASE}/call/${encodeURIComponent(endpointId)}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TREG_TIMEOUT_MS),
      });
      const fromTreg = response.headers.get("x-treg-error") === "1";
      const code = response.headers.get("x-treg-error-code") ?? "";
      const quickRetry = attempt === 0 && fromTreg && (response.status === 503 || code === "upstream_busy");
      if (quickRetry) {
        const wait = Number(response.headers.get("retry-after"));
        if (Number.isFinite(wait) && wait >= 0 && wait <= 2) {
          await sleep(wait * 1000);
          continue;
        }
      }
      return { response };
    } catch (error) {
      // A timeout may still have been charged: repeat with the same key (replayed, not billed twice).
      lastError = error;
      if (attempt === 0) await sleep(500);
    }
  }
  return { error: lastError };
}

// ------------------------------------------------------------ usage (D1)

const nowIso = () => new Date().toISOString();

async function countCalls(db, userId, sinceIso) {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM people_sample_usage WHERE user_id = ?1 AND timestamp >= ?2
              AND status NOT IN (${NOT_CALLED.map((_, i) => `?${i + 3}`).join(", ")})`)
    .bind(userId, sinceIso, ...NOT_CALLED)
    .first();
  return Number(row?.n ?? 0);
}

async function insertUsage(db, row) {
  await db
    .prepare(`INSERT INTO people_sample_usage (id, timestamp, user_id, search_criteria, endpoint_id, rows_returned,
              treg_call_id, cost_micro, original_cost_micro, cost_state, status, error_code, idempotency_key)
              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`)
    .bind(row.id, row.timestamp, row.user_id, row.search_criteria, row.endpoint_id ?? ENDPOINT_ID, row.rows_returned ?? 0,
      row.treg_call_id ?? null, row.cost_micro ?? null, row.original_cost_micro ?? null, row.cost_state ?? "none",
      row.status, row.error_code ?? null, row.idempotency_key ?? null)
    .run();
}

async function settleUsage(db, id, update) {
  const statement = db
    .prepare(`UPDATE people_sample_usage SET status = ?2, rows_returned = ?3, treg_call_id = ?4, cost_micro = ?5,
              original_cost_micro = ?6, cost_state = ?7, error_code = ?8, duration_ms = ?9 WHERE id = ?1`)
    .bind(id, update.status, update.rows_returned ?? 0, update.treg_call_id ?? null, update.cost_micro ?? null,
      update.original_cost_micro ?? null, update.cost_state ?? "none", update.error_code ?? null,
      update.duration_ms ?? null);
  try {
    await statement.run();
  } catch {
    // One more try; the pending row already exists, so the call is never unrecorded.
    try {
      await statement.run();
    } catch (error) {
      console.log(`people sample: usage row ${id} could not be settled: ${error?.name ?? "error"}`);
    }
  }
}

// ------------------------------------------------------------ identity

/** The signed-in person, from the FastAPI session (cookie only), or null. */
async function identify(request, env, fetchImpl) {
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  const base = (String(env.BACKEND_URL ?? "").trim() || DEFAULT_BACKEND_URL).replace(/\/+$/, "");
  const headers = { cookie, accept: "application/json" };
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) headers["x-forwarded-for"] = ip;
  const response = await fetchImpl(`${base}/api/session`, { headers, signal: AbortSignal.timeout(SESSION_TIMEOUT_MS) });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error(`session lookup answered ${response.status}`);
  const user = (await response.json())?.user;
  const id = typeof user?.user_id === "string" ? user.user_id : "";
  // X-Treg-Meta values: letters, digits and . _ - : only, and never an email.
  if (!/^[A-Za-z0-9._:-]{1,120}$/.test(id)) throw new Error("session has no usable user id");
  return { id };
}

// ------------------------------------------------------------ handler

/**
 * Handles /api/people-sample and /api/people-sample/usage; returns null for
 * every other path. ``deps`` lets tests pass fetch, sleep and the id maker.
 */
export async function peopleSample(request, env, deps = {}) {
  const url = new URL(request.url);
  if (url.pathname !== SAMPLE_PATH && url.pathname !== USAGE_PATH && url.pathname !== STATUS_PATH) return null;
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const newId = deps.newId ?? (() => crypto.randomUUID());

  const isSample = url.pathname === SAMPLE_PATH;
  const isStatus = url.pathname === STATUS_PATH;
  if ((isSample && request.method !== "POST") || (!isSample && request.method !== "GET")) {
    return failure(405, "method_not_allowed", "Method not allowed.");
  }
  // Cross-site form or script posts are refused (the session cookie alone is not enough).
  if (isSample && request.headers.get("origin") !== url.origin) {
    return failure(403, "forbidden", "Requests must come from this site.");
  }

  let user;
  try {
    user = await identify(request, env, fetchImpl);
  } catch (error) {
    console.log(`people sample: session lookup failed: ${error?.name ?? "error"}`);
    return failure(503, "session_unavailable", "Your session could not be checked. Try again in a moment.");
  }
  if (!user) return failure(401, "unauthenticated", "Sign in to use people samples.");

  if (isStatus) {
    const configured = Boolean(tregToken(env)) && Boolean(env.PEOPLE_USAGE_DB);
    let endpoint = null;
    let catalogError = null;
    try {
      endpoint = await discoverEndpoint(fetchImpl);
    } catch (error) {
      catalogError = "The treg catalog could not be read, so the endpoint and its price are not verified.";
      console.log(`people sample: catalog lookup failed: ${error?.message ?? "error"}`);
    }
    const limit = Number(maxCost(env.TREG_MAX_COST_USD));
    return json({
      ok: true,
      configured,
      live: configured ? "configured" : "not_configured",
      message: configured ? null : NOT_CONFIGURED_MESSAGE,
      endpoint,
      max_cost_usd: limit,
      price_ok: endpoint?.estimate_usd != null ? endpoint.estimate_usd <= limit : false,
      catalog_error: catalogError,
    });
  }

  const db = env.PEOPLE_USAGE_DB;
  if (!db) return failure(503, "not_configured", NOT_CONFIGURED_MESSAGE);

  if (!isSample) {
    const rows = await db
      .prepare(`SELECT id, timestamp, search_criteria, endpoint_id, rows_returned, cost_micro, original_cost_micro,
                cost_state, status FROM people_sample_usage WHERE user_id = ?1 ORDER BY timestamp DESC LIMIT 50`)
      .bind(user.id)
      .all();
    const usage = (rows?.results ?? []).map((row) => {
      let criteria = null;
      try {
        criteria = JSON.parse(row.search_criteria);
      } catch {
        criteria = null;
      }
      return { ...row, search_criteria: criteria };
    });
    return json({ ok: true, usage });
  }

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > 8_000) return failure(413, "too_large", "The request is too large.");
    payload = JSON.parse(raw);
  } catch {
    return failure(400, "bad_request", "Send the search as JSON.");
  }
  const clientKey = typeof payload?.idempotency_key === "string" ? payload.idempotency_key : "";
  if (!/^[A-Za-z0-9-]{16,64}$/.test(clientKey)) {
    return failure(400, "bad_request", "Each search needs an idempotency_key (a UUID).");
  }

  const rowId = newId();
  let search;
  try {
    search = buildSearch(payload.criteria);
  } catch (error) {
    if (!(error instanceof CriteriaError)) throw error;
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: "null",
      status: "invalid_criteria", error_code: "invalid_criteria" }).catch(() => {});
    return failure(422, "invalid_criteria", error.message);
  }
  const criteriaJson = JSON.stringify({ applied: search.applied, not_applied: search.notApplied });

  if (!tregToken(env)) {
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: criteriaJson,
      status: "not_configured", error_code: "not_configured" }).catch(() => {});
    return failure(503, "not_configured", NOT_CONFIGURED_MESSAGE);
  }

  const perTen = positiveInt(env.PEOPLE_SAMPLE_PER_10_MIN, 5);
  const perDay = positiveInt(env.PEOPLE_SAMPLE_PER_DAY, 30);
  let recent;
  let today;
  try {
    recent = await countCalls(db, user.id, new Date(Date.now() - 10 * 60_000).toISOString());
    today = await countCalls(db, user.id, new Date(Date.now() - 24 * 3_600_000).toISOString());
  } catch (error) {
    console.log(`people sample: usage database unavailable: ${error?.name ?? "error"}`);
    return failure(503, "usage_unavailable", "People samples are unavailable right now. Try again later.");
  }
  if (recent >= perTen || today >= perDay) {
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: criteriaJson,
      status: "rate_limited", error_code: "rate_limited" }).catch(() => {});
    return failure(429, "rate_limited", recent >= perTen
      ? "You have asked for several samples in a short time. Try again in a few minutes."
      : "You have reached today's sample limit. Try again tomorrow.");
  }

  // The endpoint id and price come from the treg catalog, never from a guess.
  let endpoint;
  try {
    endpoint = await discoverEndpoint(fetchImpl);
  } catch (error) {
    console.log(`people sample: catalog lookup failed: ${error?.message ?? "error"}`);
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: criteriaJson,
      status: "catalog_unavailable", error_code: "catalog_unavailable" }).catch(() => {});
    return failure(503, "catalog_unavailable", "The people search could not be verified in the treg catalog. Try again later.");
  }
  const limit = Number(maxCost(env.TREG_MAX_COST_USD));
  if (endpoint.estimate_usd == null || endpoint.estimate_usd > limit) {
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: criteriaJson,
      endpoint_id: endpoint.id, status: "price_over_limit", error_code: "price_over_limit" }).catch(() => {});
    return failure(422, "price_over_limit", endpoint.estimate_usd == null
      ? "The catalog gives no price for this search, so it was not run."
      : `This search is listed at about $${endpoint.estimate_usd.toFixed(4)}, above the $${limit} limit, so it was not run.`);
  }

  // Same person + same click + same search -> same treg key: a retry is replayed, not charged again.
  const idempotencyKey = await sha256Hex(`${user.id}|${clientKey}|${JSON.stringify(search.body)}`);
  try {
    await insertUsage(db, { id: rowId, timestamp: nowIso(), user_id: user.id, search_criteria: criteriaJson,
      endpoint_id: endpoint.id, status: "pending", idempotency_key: idempotencyKey });
  } catch (error) {
    // No usage row, no paid call.
    console.log(`people sample: usage row could not be written: ${error?.name ?? "error"}`);
    return failure(503, "usage_unavailable", "People samples are unavailable right now. Try again later.");
  }

  const started = Date.now();
  const { response, error } = await callTreg({
    body: search.body, customer: user.id, idempotencyKey, env, fetchImpl, sleep, endpointId: endpoint.id,
  });
  const duration = Date.now() - started;

  if (!response) {
    await settleUsage(db, rowId, { status: "timeout", error_code: error?.name === "TimeoutError" ? "timeout" : "network",
      cost_state: "unknown", duration_ms: duration });
    return failure(504, "timeout", "The people-search service did not answer in time. Try again.");
  }

  const callId = (response.headers.get("x-treg-call-id") ?? "").slice(0, 128) || null;
  const replay = response.headers.get("x-treg-idempotent-replay") === "true";
  const cost = micro(response.headers.get("x-treg-cost-micro"));
  const originalCost = micro(response.headers.get("x-treg-original-cost-micro"));
  // No cost header: not metered (e.g. the team's own provider key).
  const costState = replay ? "replay" : cost == null ? "not_metered" : "settled";
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.status === 202) {
    // Async start: the cost header is the reserved amount, settled later via GET /calls/<id>.
    await settleUsage(db, rowId, { status: "pending_async", treg_call_id: callId, cost_micro: cost,
      cost_state: "reserved", duration_ms: duration });
    return failure(202, "pending", "The search is still running. Try again in a minute.");
  }

  if (!response.ok) {
    const outcome = classifyFailure(response.status, response.headers, body);
    await settleUsage(db, rowId, { status: outcome.status, treg_call_id: callId, cost_micro: cost,
      original_cost_micro: originalCost, cost_state: costState, error_code: outcome.code, duration_ms: duration });
    if (outcome.http === 200) {
      return json({ ok: true, people: [], applied: search.applied, not_applied: search.notApplied,
        notice: outcome.message, request_id: rowId });
    }
    return failure(outcome.http, outcome.code, outcome.message);
  }

  const people = normalizePeople(body);
  const upstreamFailed = response.headers.has("x-treg-upstream-failed");
  const status = upstreamFailed ? "provider_error" : people.length ? "success" : "empty";
  await settleUsage(db, rowId, { status, rows_returned: people.length, treg_call_id: callId, cost_micro: cost,
    original_cost_micro: originalCost, cost_state: costState, error_code: upstreamFailed ? "upstream_failed" : null,
    duration_ms: duration });
  if (upstreamFailed) {
    return failure(502, "provider_error", "The data provider did not answer. Try again later.");
  }
  return json({ ok: true, people, applied: search.applied, not_applied: search.notApplied, request_id: rowId });
}
