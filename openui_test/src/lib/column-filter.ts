// Per-column filters of the results table (components/query-results.tsx).
//
// Text columns: the cell contains the text (case-insensitive).
// Number columns: "42" or "=42" (equals), ">100", ">=100", "<5", "<=5", "10-20" or "10..20" (between,
// inclusive). Thousands separators are ignored ("1,000"). Anything else falls back to "contains".

export type NumberTest = (value: number) => boolean;

const NUMBER = String.raw`-?\d+(?:\.\d+)?`;

function toNumber(text: string): number {
  return Number(text.replace(/[,\s_]/g, ""));
}

/** A numeric test for a filter like ">100" or "10-20", or null when it is not one. */
export function parseNumberFilter(filter: string): NumberTest | null {
  const text = filter.trim().replace(/(?<=\d)[,_](?=\d{3})/g, "");
  let match = text.match(new RegExp(`^(>=|<=|>|<|=)?\\s*(${NUMBER})$`));
  if (match) {
    const limit = toNumber(match[2]);
    switch (match[1]) {
      case ">": return (v) => v > limit;
      case ">=": return (v) => v >= limit;
      case "<": return (v) => v < limit;
      case "<=": return (v) => v <= limit;
      default: return (v) => v === limit;
    }
  }
  match = text.match(new RegExp(`^(${NUMBER})\\s*(?:-|\\.\\.|to)\\s*(${NUMBER})$`, "i"));
  if (match) {
    const [low, high] = [toNumber(match[1]), toNumber(match[2])].sort((a, b) => a - b);
    return (v) => v >= low && v <= high;
  }
  return null;
}

/** Does one cell pass its column's filter? `text` is the cell as displayed. */
export function cellMatches(value: unknown, text: string, filter: string, numeric: boolean): boolean {
  const needle = filter.trim();
  if (!needle) return true;
  if (numeric) {
    const test = parseNumberFilter(needle);
    if (test) return typeof value === "number" && Number.isFinite(value) && test(value);
  }
  return text.toLowerCase().includes(needle.toLowerCase());
}

/** Rows that pass every active column filter. */
export function applyColumnFilters<T extends Record<string, unknown>>(
  rows: T[],
  filters: Record<string, string>,
  numeric: Set<string>,
  display: (value: unknown) => string,
): T[] {
  const active = Object.entries(filters).filter(([, f]) => f.trim());
  if (!active.length) return rows;
  return rows.filter((row) => active.every(([column, f]) => cellMatches(row[column], display(row[column]), f, numeric.has(column))));
}
