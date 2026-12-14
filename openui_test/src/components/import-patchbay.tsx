"use client";

import { AlertTriangle, CheckCircle2, CircleSlash, Plus, Unplug } from "lucide-react";

import { checkMapping, FIELD_NAME, type DetectedColumn, type Mapping, type MappingCheck, type TargetField } from "@/lib/column-mapping";

/**
 * Import Patchbay: each column of the uploaded file is a jack on the left,
 * patched by a cable into a database field on the right. Solid cable = exact
 * match, dashed = a guess to check, none = the column is left out. Works by
 * keyboard (every field is a select or text input). After the 21st.dev
 * "Import Patchbay" component by NIMA MZ (MIT), rebuilt in this app's CSS.
 *
 * Nothing is changed in the uploaded file: the mapping only decides the field
 * names of the stored rows (backend/data_catalog.py apply_column_map).
 */

const TYPE_LABEL: Record<string, string> = { int: "number", float: "decimal", bool: "yes/no", date: "date", str: "text" };

function sampleValues(rows: Record<string, unknown>[], column: string): string {
  const values = rows.map((row) => row[column]).filter((v) => v !== null && v !== undefined && v !== "").slice(0, 2);
  return values.map((v) => String(v)).join(", ");
}

function Cable({ state }: { state: "exact" | "guess" | "new" | "skip" }) {
  if (state === "skip") {
    return (
      <span className="qp-cable qp-cable--off" aria-hidden="true">
        <Unplug size={14} />
      </span>
    );
  }
  return (
    <svg className="qp-cable" data-state={state} viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">
      <circle cx="4" cy="12" r="3.5" />
      <path d="M 7 12 C 40 12, 60 12, 93 12" />
      <circle cx="96" cy="12" r="3.5" />
    </svg>
  );
}

export function ImportPatchbay({
  columns,
  rows,
  targets,
  mapping,
  onChange,
  confirmed,
  onConfirm,
  hideConfirm = false,
}: {
  columns: DetectedColumn[];
  rows: Record<string, unknown>[];
  /** Fields of the existing dataset (append/replace); null for a new dataset. */
  targets: TargetField[] | null;
  mapping: Mapping;
  onChange: (next: Mapping) => void;
  confirmed: boolean;
  onConfirm: (value: boolean) => void;
  /** The workspace asks for confirmation on its Validate step instead. */
  hideConfirm?: boolean;
}) {
  const check: MappingCheck = checkMapping(columns, mapping, targets);
  const existing = targets?.length ? targets : null;

  const setPatch = (column: string, target: string, confidence: Mapping[string]["confidence"]) => {
    onConfirm(false);
    onChange({ ...mapping, [column]: { target, confidence } });
  };

  const previewRows = rows.slice(0, 5);
  const mappedColumns = columns.filter((c) => mapping[c.name]?.confidence !== "skip");

  return (
    <section className="qp" aria-label="Column mapping">
      <header className="qp__head">
        <div>
          <h3>Column mapping</h3>
          <p>
            {existing
              ? "Each file column is patched into a field of the existing dataset. Check the dashed cables: they are guesses."
              : "Each file column becomes a field. Rename a field or leave a column out before importing."}
          </p>
        </div>
        <ul className="qp__legend" aria-label="Legend">
          <li><span className="qp-swatch" data-state="exact" /> matched</li>
          {existing && <li><span className="qp-swatch" data-state="guess" /> guess, check it</li>}
          <li><span className="qp-swatch" data-state="new" /> new field</li>
        </ul>
      </header>

      <div className="qp__board" role="table" aria-label="File columns and database fields">
        <div className="qp__row qp__row--head" role="row">
          <span role="columnheader">File column</span>
          <span role="columnheader" aria-hidden="true" />
          <span role="columnheader">Database field</span>
        </div>
        {columns.map((column) => {
          const patch = mapping[column.name] ?? { target: column.name, confidence: "exact" as const };
          const skipped = patch.confidence === "skip";
          const invalid = !skipped && !FIELD_NAME.test(patch.target);
          const isNew = !skipped && existing && !existing.some((t) => t.name === patch.target);
          const state = skipped ? "skip" : isNew ? "new" : patch.confidence === "guess" ? "guess" : patch.confidence === "new" ? "new" : "exact";
          const samples = sampleValues(rows, column.name);
          return (
            <div key={column.name} className="qp__row" role="row" data-skipped={skipped || undefined}>
              <div className="qp-jack" role="cell">
                <strong title={column.original}>{column.original || column.name}</strong>
                <span>
                  {column.derived_from ? "derived · " : ""}{TYPE_LABEL[column.type] ?? column.type}
                  {samples ? <> · <em>{samples}</em></> : null}
                </span>
              </div>
              <div role="cell" className="qp__wire"><Cable state={state} /></div>
              <div className="qp-field" role="cell">
                {existing ? (
                  <select
                    aria-label={`Database field for ${column.original || column.name}`}
                    value={skipped ? "__skip" : existing.some((t) => t.name === patch.target) ? patch.target : "__new"}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (value === "__skip") setPatch(column.name, patch.target, "skip");
                      else if (value === "__new") setPatch(column.name, column.name, "new");
                      else setPatch(column.name, value, "exact");
                    }}
                  >
                    {existing.map((target) => <option key={target.name} value={target.name}>{target.name}</option>)}
                    <option value="__new">New field: {isNew ? patch.target : column.name}</option>
                    <option value="__skip">Leave out</option>
                  </select>
                ) : (
                  <input
                    aria-label={`Field name for ${column.original || column.name}`}
                    value={skipped ? "" : patch.target}
                    placeholder="left out"
                    disabled={skipped}
                    aria-invalid={invalid || undefined}
                    maxLength={64}
                    onChange={(event) => setPatch(column.name, event.target.value.toLowerCase(), "exact")}
                  />
                )}
                <button
                  type="button"
                  className="qp-toggle"
                  aria-pressed={skipped}
                  title={skipped ? "Import this column" : "Leave this column out"}
                  aria-label={skipped ? `Import ${column.original || column.name}` : `Leave out ${column.original || column.name}`}
                  onClick={() => setPatch(column.name, skipped ? (patch.target || column.name) : patch.target, skipped ? "exact" : "skip")}
                >
                  {skipped ? <Plus size={14} /> : <CircleSlash size={14} />}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {(check.missing.length > 0 || check.added.length > 0 || check.skipped.length > 0) && (
        <div className="qp__notes">
          {check.missing.length > 0 && (
            <p><AlertTriangle size={14} aria-hidden="true" /> <strong>Missing in this file:</strong> {check.missing.join(", ")}. These fields stay empty for the new rows.</p>
          )}
          {check.added.length > 0 && (
            <p><Plus size={14} aria-hidden="true" /> <strong>New fields:</strong> {check.added.join(", ")}.</p>
          )}
          {check.skipped.length > 0 && (
            <p><CircleSlash size={14} aria-hidden="true" /> <strong>Left out:</strong> {check.skipped.join(", ")}. They stay in the original file, which is kept unchanged.</p>
          )}
        </div>
      )}

      {check.errors.length > 0 && (
        <ul className="qp__errors" role="alert">
          {check.errors.map((error) => <li key={error}>{error}</li>)}
        </ul>
      )}

      {previewRows.length > 0 && mappedColumns.length > 0 && (
        <details className="qp__preview">
          <summary>Preview the mapped rows</summary>
          <div className="qp__preview-scroll">
            <table>
              <thead>
                <tr>{mappedColumns.map((c) => <th key={c.name} scope="col">{mapping[c.name]?.target ?? c.name}</th>)}</tr>
              </thead>
              <tbody>
                {previewRows.map((row, index) => (
                  <tr key={index}>
                    {mappedColumns.map((c) => <td key={c.name}>{row[c.name] == null ? "" : String(row[c.name])}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {!hideConfirm && (
        <label className="qp__confirm">
          <input type="checkbox" checked={confirmed} disabled={check.errors.length > 0} onChange={(event) => onConfirm(event.target.checked)} />
          <CheckCircle2 size={15} aria-hidden="true" />
          The mapping is correct
        </label>
      )}
    </section>
  );
}
