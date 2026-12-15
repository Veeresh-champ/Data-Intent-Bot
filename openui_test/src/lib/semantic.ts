/**
 * Semantic field mapping (what each column means), as suggested by the server
 * (backend/semantic_mapping.py) and reviewed by a person in the import
 * workspace. Pure helpers only, no imports, so tests/semantic.test.mjs runs
 * this file with Node.
 */

export type SemanticStatus = "suggested" | "needs_review" | "confirmed";

export type ColumnStats = {
  rows: number;
  filled: number;
  fill_rate: number;
  distinct: number;
  uniqueness: number;
  duplicates: number;
  min?: number;
  max?: number;
  avg_length?: number;
};

export type SemanticColumn = {
  field: string;
  original: string;
  data_type: string;
  semantic: string;
  label: string;
  category: string;
  confidence: number;
  reasons: string[];
  samples: unknown[];
  status: SemanticStatus;
  pii?: boolean;
  derived_from?: string | null;
  corrected?: boolean;
  suggested?: string;
  stats: ColumnStats;
};

export type SemanticSuggestion = {
  columns: SemanticColumn[];
  summary: { columns: number; needs_review: number; categories: Record<string, number>; rows_profiled: number; rows: number };
  relationships: { candidate_keys: string[]; repeated_entities: { field: string; distinct: number; rows: number }[] };
  review_below: number;
  method: string;
};

export type SemanticChoice = { value: string; label: string; category: string };

/** field -> chosen meaning (only what the person changed). */
export type SemanticChoices = Record<string, string>;

export const CATEGORY_LABEL: Record<string, string> = {
  identifier: "Identifier",
  entity: "Entity",
  contact: "Contact",
  geography: "Geography",
  classification: "Classification",
  technology: "Technology",
  size: "Size",
  financial: "Financial",
  measure: "Measure",
  date: "Date",
  flag: "Yes / no",
  text: "Text",
  unknown: "Unknown",
};

export function confidenceBand(confidence: number): "high" | "medium" | "low" {
  if (confidence >= 0.85) return "high";
  if (confidence >= 0.7) return "medium";
  return "low";
}

export function meaningOf(column: SemanticColumn, choices: SemanticChoices): string {
  return choices[column.field] ?? column.semantic;
}

/** Choices grouped by category, for a grouped select. */
export function groupChoices(choices: SemanticChoice[]): { category: string; label: string; items: SemanticChoice[] }[] {
  const groups = new Map<string, SemanticChoice[]>();
  for (const choice of choices) groups.set(choice.category, [...(groups.get(choice.category) ?? []), choice]);
  return [...groups.entries()].map(([category, items]) => ({ category, label: CATEGORY_LABEL[category] ?? category, items }));
}

export type ReviewState = {
  /** Low-confidence columns nobody has looked at yet (they block publishing). */
  pending: string[];
  corrected: string[];
  total: number;
};

/**
 * A low-confidence column counts as reviewed once the person either changed
 * its meaning or accepted it. Columns left out of the import need no review.
 */
export function reviewState(
  columns: SemanticColumn[],
  choices: SemanticChoices,
  accepted: ReadonlySet<string>,
  skipped: ReadonlySet<string> = new Set(),
): ReviewState {
  const live = columns.filter((c) => !skipped.has(c.field));
  const pending = live
    .filter((c) => c.status === "needs_review" && !accepted.has(c.field) && !(c.field in choices))
    .map((c) => c.field);
  const corrected = live.filter((c) => c.field in choices && choices[c.field] !== c.semantic).map((c) => c.field);
  return { pending, corrected, total: live.length };
}

/**
 * The upload's semantic_map form value: every imported column with its final
 * meaning, keyed by the detected column name (the server follows renames).
 */
export function semanticMapForUpload(columns: SemanticColumn[], choices: SemanticChoices, skipped: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const column of columns) {
    if (skipped.has(column.field)) continue;
    out[column.field] = meaningOf(column, choices);
  }
  return out;
}

export function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}
