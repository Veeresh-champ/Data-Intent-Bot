import { create } from "zustand";

/** One filter row of the Data explorer (mirrors backend/explorer.py FILTER_OPS). */
export type ExplorerFilter = {
  column: string;
  op: "eq" | "ne" | "contains" | "not_contains" | "starts" | "ends" | "gt" | "gte" | "lt" | "lte" | "empty" | "not_empty" | "in";
  value?: string | number | boolean | (string | number)[] | null;
};

type Pending = { dataset: string; filters: ExplorerFilter[]; note?: string } | null;

/**
 * Hand-off from anywhere in the app (query inspector, charts) to the Data
 * explorer: "show me the rows behind this". The explorer consumes it once.
 */
export const useExplorerLink = create<{ pending: Pending; open: (p: NonNullable<Pending>) => void; take: () => Pending }>(
  (set, get) => ({
    pending: null,
    open: (pending) => set({ pending }),
    take: () => {
      const pending = get().pending;
      if (pending) set({ pending: null });
      return pending;
    },
  }),
);

const SIMPLE_OPS: Record<string, ExplorerFilter["op"]> = {
  $eq: "eq", $ne: "ne", $gt: "gt", $gte: "gte", $lt: "lt", $lte: "lte", $in: "in",
};

/**
 * Translate a MongoDB filter written by the query agent into explorer
 * filters, when it is simple enough (field equality, ranges, $in, plain
 * regex, $and). Returns null when it is not, so the UI can say so instead
 * of showing the wrong rows.
 */
export function mongoToExplorerFilters(filter: unknown): ExplorerFilter[] | null {
  if (filter == null) return [];
  if (typeof filter !== "object" || Array.isArray(filter)) return null;
  const out: ExplorerFilter[] = [];
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" && Array.isArray(value)) {
      for (const part of value) {
        const sub = mongoToExplorerFilters(part);
        if (!sub) return null;
        out.push(...sub);
      }
      continue;
    }
    if (key.startsWith("$")) return null;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      if (Array.isArray(value)) return null;
      out.push({ column: key, op: "eq", value: value as string | number | boolean | null });
      continue;
    }
    const ops = value as Record<string, unknown>;
    if ("$regex" in ops) {
      const raw = String(ops.$regex);
      // Only literal text (optionally anchored) maps to contains / starts / ends.
      const core = raw.replace(/^\^/, "").replace(/\$$/, "");
      if (/[.*+?()[\]{}|\\]/.test(core.replace(/\\(.)/g, ""))) return null;
      const text = core.replace(/\\(.)/g, "$1");
      const op = raw.startsWith("^") && raw.endsWith("$") ? "eq" : raw.startsWith("^") ? "starts" : raw.endsWith("$") ? "ends" : "contains";
      out.push({ column: key, op, value: text });
      continue;
    }
    for (const [op, operand] of Object.entries(ops)) {
      const mapped = SIMPLE_OPS[op];
      if (!mapped) {
        if (op === "$exists") {
          out.push({ column: key, op: operand ? "not_empty" : "empty" });
          continue;
        }
        return null;
      }
      out.push({ column: key, op: mapped, value: operand as ExplorerFilter["value"] });
    }
  }
  return out;
}

/** The filter part of a generated query: find/count filters, or a leading $match. */
export function queryFilter(query: { filters?: unknown; pipeline?: unknown[]; operation?: string }): unknown {
  if (query.operation !== "aggregate") return query.filters ?? {};
  const first = Array.isArray(query.pipeline) ? query.pipeline[0] : null;
  if (first && typeof first === "object" && "$match" in (first as object)) return (first as { $match: unknown }).$match;
  return {};
}
