/**
 * People-sample criteria from the answer's own query.
 *
 * The five-person sample (custom Worker route /api/people-sample) reuses the
 * filters of the MongoDB query that produced the answer, so nobody types the
 * same criteria twice. This is plain code over the executed query: no model is
 * involved, and only the fields the people-search endpoint supports are
 * produced. The Worker validates everything again before any paid call.
 *
 * Self-contained on purpose (no imports), so tests/people-criteria.test.mjs
 * can run it directly with Node.
 */

export type PeopleCriteria = {
  job_title?: string[];
  seniority?: string[];
  department?: string[];
  country?: string[];
  company_size?: string[];
  company_domain?: string[];
  industry?: string[];
};

export type CriteriaField = keyof PeopleCriteria;
export type CriteriaChip = { field: CriteriaField; value: string; from: string };

export const CRITERIA_LABELS: Record<CriteriaField, string> = {
  job_title: "Job title",
  seniority: "Seniority",
  department: "Department",
  country: "Country",
  company_size: "Company size",
  company_domain: "Company domain",
  industry: "Industry",
};

const LIMITS: Record<CriteriaField, number> = {
  job_title: 5, seniority: 11, department: 5, country: 10, company_size: 8, company_domain: 10, industry: 10,
};

// Field name -> criterion. Matched on the last path segment, lowercased.
const FIELD_RULES: [CriteriaField, RegExp][] = [
  ["company_domain", /(^|_)(company_)?(domain|website)($|_)/],
  ["seniority", /seniority|(^|_)(job|management)_level($|_)/],
  ["department", /department|(^|_)dept($|_)|(^|_)job_function($|_)/],
  ["job_title", /(^|_)(job_?title|title|position|designation|role)($|_)/],
  ["country", /country/],
  ["industry", /industry|sector|vertical/],
  ["company_size", /employee|headcount|company_size|size_band|staff_count|workforce/],
];

const SENIORITY_WORDS: [RegExp, string][] = [
  [/^(c[- ]?(suite|level)|cxo|chief.*|executive|c-level executive)$/, "c-suite"],
  [/^(vp|svp|evp|avp|vice[- ]president.*)$/, "vp"],
  [/^(co[- ]?)?founders?$/, "founder"],
  [/^owners?$/, "owner"],
  [/^partners?$/, "partner"],
  [/^head( of.*)?$/, "head"],
  [/^directors?$/, "director"],
  [/^managers?$/, "manager"],
  [/^senior$/, "senior"],
  [/^(entry|junior|associate|entry[- ]level)$/, "entry"],
  [/^interns?$/, "intern"],
];

// Employee bands of the company filter, with their numeric range.
const SIZE_BANDS: [string, number, number][] = [
  ["1-10", 1, 10], ["11-50", 11, 50], ["51-200", 51, 200], ["201-500", 201, 500], ["501-1K", 501, 1000],
  ["1K-5K", 1001, 5000], ["5K-10K", 5001, 10000], ["over-10K", 10001, Number.POSITIVE_INFINITY],
];

const COUNTRY_ALIASES: Record<string, string> = {
  usa: "US", "u.s.": "US", "u.s.a.": "US", "united states of america": "US", america: "US",
  uk: "GB", "u.k.": "GB", england: "GB", britain: "GB", "great britain": "GB",
  uae: "AE", "south korea": "KR", korea: "KR", russia: "RU", vietnam: "VN", "czech republic": "CZ",
};

let countryNames: Map<string, string> | null = null;
const countryCodes = new Set<string>();
const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "ZZ", "QO", "XA", "XB", "AA"]);

/** English country name -> ISO 3166-1 alpha-2, built from the browser's own region names. */
function countryCode(value: string): string | null {
  const text = value.trim();
  const lower = text.toLowerCase();
  // Aliases first: "UK" is a common name but not an ISO code (GB is).
  if (COUNTRY_ALIASES[lower]) return COUNTRY_ALIASES[lower];
  const names = regionNames();
  if (/^[A-Za-z]{2}$/.test(text)) {
    const code = text.toUpperCase();
    return names.codes.has(code) ? code : null;
  }
  return names.byName.get(lower) ?? null;
}

function regionNames(): { byName: Map<string, string>; codes: Set<string> } {
  if (!countryNames) {
    countryNames = new Map();
    try {
      const names = new Intl.DisplayNames(["en"], { type: "region" });
      for (let a = 65; a <= 90; a += 1) {
        for (let b = 65; b <= 90; b += 1) {
          const code = String.fromCharCode(a, b);
          // Only real countries: not aliases (UK -> GB, DD -> DE) or groupings (EU, UN, ZZ "Unknown Region").
          if (NOT_COUNTRIES.has(code) || new Intl.Locale(`und-${code}`).region !== code) continue;
          const name = names.of(code);
          if (name && name !== code) {
            countryNames.set(name.toLowerCase(), code);
            countryCodes.add(code);
          }
        }
      }
    } catch {
      // No Intl region names: only the aliases are recognised.
    }
  }
  return { byName: countryNames, codes: countryCodes };
}

function seniorityValue(value: string): string | null {
  const lower = value.trim().toLowerCase();
  for (const [pattern, slug] of SENIORITY_WORDS) if (pattern.test(lower)) return slug;
  return null;
}

function sizeBands(low: number, high: number): string[] {
  return SIZE_BANDS.filter(([, min, max]) => max >= low && min <= high).map(([band]) => band);
}

function sizeFromText(value: string): string[] {
  const exact = SIZE_BANDS.find(([band]) => band.toLowerCase() === value.trim().toLowerCase());
  if (exact) return [exact[0]];
  const numbers = (value.replace(/,/g, "").match(/\d+(\.\d+)?\s*k?/gi) ?? [])
    .map((n) => (/k$/i.test(n.trim()) ? parseFloat(n) * 1000 : parseFloat(n)));
  if (numbers.length === 2) return sizeBands(Math.min(...numbers), Math.max(...numbers));
  if (numbers.length === 1) return /\+|over|more|above/i.test(value) ? sizeBands(numbers[0], Number.POSITIVE_INFINITY) : sizeBands(numbers[0], numbers[0]);
  return [];
}

function domainValue(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/** A simple text pattern ("^VP Sales$", "sales") as text; anything with regex syntax is skipped. */
function regexText(pattern: unknown): string | null {
  if (typeof pattern !== "string") return null;
  const text = pattern.replace(/^\^/, "").replace(/\$$/, "").replace(/\\(.)/g, "$1");
  return /^[\p{L}\p{N} .,&/()+'-]{1,80}$/u.test(text) ? text.trim() : null;
}

type Condition = { field: string; values: unknown[]; range?: [number, number] };

function conditionsOf(filter: unknown, out: Condition[] = []): Condition[] {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return out;
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" || key === "$or") {
      if (Array.isArray(value)) value.forEach((part) => conditionsOf(part, out));
      continue;
    }
    if (key.startsWith("$")) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const ops = value as Record<string, unknown>;
      if (Array.isArray(ops.$in)) out.push({ field: key, values: ops.$in });
      else if ("$eq" in ops) out.push({ field: key, values: [ops.$eq] });
      else if ("$regex" in ops) out.push({ field: key, values: [regexText(ops.$regex)].filter(Boolean) });
      const low = [ops.$gte, ops.$gt].find((v) => typeof v === "number") as number | undefined;
      const high = [ops.$lte, ops.$lt].find((v) => typeof v === "number") as number | undefined;
      if (low !== undefined || high !== undefined) {
        out.push({ field: key, values: [], range: [low ?? 0, high ?? Number.POSITIVE_INFINITY] });
      }
    } else if (value instanceof RegExp) {
      out.push({ field: key, values: [regexText(value.source)].filter(Boolean) });
    } else {
      out.push({ field: key, values: [value] });
    }
  }
  return out;
}

/** The query's filter: `filters` of a find/count, or the first $match of a pipeline. */
export function filterOf(query: { operation?: string; filters?: unknown; pipeline?: unknown[] } | null | undefined): unknown {
  if (!query) return {};
  if (query.operation !== "aggregate") return query.filters ?? {};
  const first = Array.isArray(query.pipeline) ? query.pipeline[0] : null;
  return first && typeof first === "object" && "$match" in (first as object) ? (first as { $match: unknown }).$match : {};
}

/**
 * Criteria from the query's filter, plus the chips to show ("Country: IN,
 * from country"). Values that cannot be expressed exactly are left out
 * rather than guessed.
 */
export function criteriaFromQuery(query: Parameters<typeof filterOf>[0]): { criteria: PeopleCriteria; chips: CriteriaChip[] } {
  const criteria: PeopleCriteria = {};
  const chips: CriteriaChip[] = [];
  const add = (field: CriteriaField, value: string | null, from: string) => {
    if (!value) return;
    const list = (criteria[field] ??= []);
    if (list.includes(value) || list.length >= LIMITS[field]) return;
    list.push(value);
    chips.push({ field, value, from });
  };

  for (const condition of conditionsOf(filterOf(query))) {
    const name = condition.field.split(".").pop()?.toLowerCase() ?? "";
    const rule = FIELD_RULES.find(([, pattern]) => pattern.test(name));
    if (!rule) continue;
    const [field] = rule;
    if (field === "company_size" && condition.range) {
      sizeBands(condition.range[0], condition.range[1]).forEach((band) => add(field, band, condition.field));
      continue;
    }
    for (const raw of condition.values) {
      if (field === "company_size" && typeof raw === "number") {
        sizeBands(raw, raw).forEach((band) => add(field, band, condition.field));
        continue;
      }
      if (typeof raw !== "string" || !raw.trim()) continue;
      const value = raw.trim().replace(/\s+/g, " ");
      if (field === "country") add(field, countryCode(value), condition.field);
      else if (field === "seniority") add(field, seniorityValue(value), condition.field);
      else if (field === "department") add(field, value.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9/-]/g, "") || null, condition.field);
      else if (field === "company_size") sizeFromText(value).forEach((band) => add(field, band, condition.field));
      else if (field === "company_domain") add(field, domainValue(value), condition.field);
      else add(field, value.slice(0, 80), condition.field);
    }
  }
  return { criteria, chips };
}

/** True when at least one criterion the people search can filter on is present (industry alone is not). */
export function hasSearchableCriteria(criteria: PeopleCriteria): boolean {
  return (Object.keys(criteria) as CriteriaField[]).some((key) => key !== "industry" && (criteria[key]?.length ?? 0) > 0);
}
