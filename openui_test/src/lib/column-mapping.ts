/**
 * Column mapping for an import ("patchbay"): which database field each column
 * of the uploaded file goes into. The server applies the same rules again
 * (backend/data_catalog.py apply_column_map); this module only prepares the
 * mapping and explains problems before the person confirms.
 *
 * Self-contained (no imports) so tests/column-mapping.test.mjs runs it with Node.
 */

export type DetectedColumn = { name: string; original: string; type: string; filled?: number; derived_from?: string };
export type TargetField = { name: string; type?: string };
export type Confidence = "exact" | "guess" | "new" | "skip";
export type Patch = { target: string; confidence: Confidence };
export type Mapping = Record<string, Patch>;

/** Same rule as the server's FIELD_NAME. */
export const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function similar(a: string, b: string): boolean {
  const x = squash(a);
  const y = squash(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // One name contains the other, and the shorter one is a real word (not "id" inside "paid").
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.includes(short);
}

/** Best existing field for a column: exact name, same letters, or a close name (to be checked). */
export function guessTarget(column: DetectedColumn, targets: TargetField[]): Patch {
  const exact = targets.find((t) => t.name === column.name);
  if (exact) return { target: exact.name, confidence: "exact" };
  const same = targets.find((t) => squash(t.name) === squash(column.name) || squash(t.name) === squash(column.original));
  if (same) return { target: same.name, confidence: "exact" };
  const close = targets.find((t) => similar(t.name, column.name) || similar(t.name, column.original));
  if (close) return { target: close.name, confidence: "guess" };
  return { target: column.name, confidence: "new" };
}

/**
 * Starting mapping. Without targets (a new dataset) every column keeps its
 * detected name. With targets (appending to or replacing an existing
 * dataset) each column is matched to a field; a field is used only once.
 */
export function initialMapping(columns: DetectedColumn[], targets: TargetField[] | null): Mapping {
  const mapping: Mapping = {};
  const used = new Set<string>();
  for (const column of columns) {
    if (!targets?.length) {
      mapping[column.name] = { target: column.name, confidence: "exact" };
      continue;
    }
    const free = targets.filter((t) => !used.has(t.name));
    const patch = guessTarget(column, free);
    if (patch.confidence !== "new") used.add(patch.target);
    mapping[column.name] = patch;
  }
  return mapping;
}

export type MappingCheck = {
  errors: string[];
  /** Only the columns whose field differs from the detected name ("" = left out). */
  columnMap: Record<string, string>;
  /** Existing fields no column goes into. */
  missing: string[];
  /** Columns going into fields the dataset does not have yet. */
  added: string[];
  skipped: string[];
};

export function checkMapping(columns: DetectedColumn[], mapping: Mapping, targets: TargetField[] | null): MappingCheck {
  const errors: string[] = [];
  const columnMap: Record<string, string> = {};
  const used = new Map<string, string[]>();
  const skipped: string[] = [];
  const added: string[] = [];
  const existing = new Set((targets ?? []).map((t) => t.name));

  for (const column of columns) {
    const patch = mapping[column.name] ?? { target: column.name, confidence: "exact" };
    const target = patch.confidence === "skip" ? "" : patch.target.trim().toLowerCase();
    if (target !== column.name) columnMap[column.name] = target;
    if (!target) {
      skipped.push(column.name);
      continue;
    }
    if (!FIELD_NAME.test(target)) {
      errors.push(`"${target}" is not a valid field name: lowercase letters, digits and _, starting with a letter.`);
    }
    used.set(target, [...(used.get(target) ?? []), column.original || column.name]);
    if (targets?.length && !existing.has(target)) added.push(target);
  }
  for (const [target, sources] of used) {
    if (sources.length > 1) errors.push(`${sources.map((s) => `"${s}"`).join(" and ")} both go into "${target}". Pick one.`);
  }
  if (columns.length && skipped.length === columns.length) errors.push("Every column is left out. Keep at least one.");
  const missing = (targets ?? []).map((t) => t.name).filter((name) => !used.has(name));
  return { errors, columnMap, missing, added, skipped };
}
