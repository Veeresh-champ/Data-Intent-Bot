"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { portalTarget } from "@/lib/portal";
import {
  AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Columns3, FileSpreadsheet, KeyRound, Search, X,
} from "lucide-react";

import { CATEGORY_LABEL, meaningOf, percent, type SemanticChoices, type SemanticSuggestion } from "@/lib/semantic";

/**
 * Full-screen import workspace: the shell (header, step bar, footer) and the
 * spreadsheet and profile views. The upload state lives in DatasetUpload; this
 * file only lays it out over the whole viewport, so the spreadsheet stays the
 * main thing on screen instead of a small dialog.
 */

export const STEPS = [
  { id: "upload", label: "Upload" },
  { id: "preview", label: "Preview" },
  { id: "profile", label: "Profile" },
  { id: "map", label: "Map fields" },
  { id: "validate", label: "Validate" },
  { id: "publish", label: "Publish" },
] as const;
export type StepId = (typeof STEPS)[number]["id"];

const TYPE_SHORT: Record<string, string> = { int: "123", float: "1.5", bool: "Y/N", date: "Date", str: "Abc" };

export function WorkspaceShell({
  title,
  subtitle,
  step,
  onStep,
  blocked,
  onClose,
  footer,
  children,
}: {
  title: string;
  subtitle: string;
  step: StepId;
  onStep: (step: StepId) => void;
  /** Steps that cannot be opened yet, with the reason. */
  blocked?: Partial<Record<StepId, string>>;
  onClose: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialog.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);
  const current = STEPS.findIndex((s) => s.id === step);

  return createPortal(
    <div ref={dialog} className="iw" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <header className="iw-bar">
        <div className="iw-title">
          <FileSpreadsheet size={20} aria-hidden="true" />
          <div>
            <strong>{title}</strong>
            <span>{subtitle}</span>
          </div>
        </div>
        <button type="button" className="iw-icon" onClick={onClose} aria-label="Close the import" title="Close the import">
          <X size={16} />
        </button>
      </header>
      <nav className="iw-steps" aria-label="Import steps">
        <ol>
          {STEPS.map((item, index) => {
            const reason = blocked?.[item.id];
            const state = index < current ? "done" : index === current ? "current" : "todo";
            return (
              <li key={item.id} data-state={state}>
                <button type="button" aria-current={state === "current" ? "step" : undefined} disabled={Boolean(reason)}
                        title={reason} onClick={() => onStep(item.id)}>
                  <span className="iw-steps__dot">{state === "done" ? <CheckCircle2 size={14} /> : index + 1}</span>
                  {item.label}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      <div className="iw-body">{children}</div>
      <footer className="iw-foot">{footer}</footer>
    </div>,
    portalTarget(),
  );
}

function cell(value: unknown) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return value.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

type Column = { name: string; original: string; type: string; filled: number; derived_from?: string };

/** Spreadsheet preview: sticky header and row numbers, column search, type and meaning per column. */
export function SpreadsheetPreview({
  columns,
  rows,
  rowNumbers,
  rowKind,
  totalRows,
  sheets,
  sheet,
  onSheet,
  semantic,
  choices,
  skipped,
}: {
  columns: Column[];
  rows: Record<string, unknown>[];
  rowNumbers: (number | null)[];
  rowKind: string | null | undefined;
  totalRows: number;
  sheets: string[];
  sheet: string | null;
  onSheet: (sheet: string) => void;
  semantic: SemanticSuggestion | null;
  choices: SemanticChoices;
  skipped: ReadonlySet<string>;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const meanings = useMemo(() => new Map((semantic?.columns ?? []).map((c) => [c.field, c])), [semantic]);
  const shown = columns.filter((c) => !needle || c.name.includes(needle) || c.original.toLowerCase().includes(needle)
    || (meanings.get(c.name)?.label ?? "").toLowerCase().includes(needle));
  const word = rowKind === "line" ? "Line" : rowKind === "record" ? "Record" : "Row";

  return (
    <section className="iw-sheet" aria-label="Spreadsheet preview">
      {sheets.length > 1 && (
        <div className="iw-tabs" role="tablist" aria-label="Worksheets">
          {sheets.map((name) => (
            <button key={name} type="button" role="tab" aria-selected={name === sheet} onClick={() => name !== sheet && onSheet(name)}>
              {name}
            </button>
          ))}
        </div>
      )}
      <div className="iw-toolbar">
        <label className="iw-search">
          <Search size={14} aria-hidden="true" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search columns" aria-label="Search columns" />
        </label>
        <span className="iw-count"><Columns3 size={14} aria-hidden="true" /> {shown.length} of {columns.length} columns</span>
        <span className="iw-count">
          {totalRows.toLocaleString()} rows{rows.length < totalRows ? ` · showing the first ${rows.length.toLocaleString()}` : ""}
        </span>
      </div>
      <div className="iw-grid" tabIndex={0} aria-label="Rows of the file">
        <table>
          <thead>
            <tr>
              <th scope="col" className="iw-rownum" title={`${word} number in the file`}>{word}</th>
              {shown.map((c) => {
                const meaning = meanings.get(c.name);
                const chosen = meaning ? meaningOf(meaning, choices) : null;
                const review = meaning?.status === "needs_review" && !(c.name in choices);
                return (
                  <th key={c.name} scope="col" data-skipped={skipped.has(c.name) || undefined}>
                    <span className="iw-colhead">
                      <span className="iw-type" title={c.type}>{TYPE_SHORT[c.type] ?? c.type}</span>
                      <strong title={c.original}>{c.original || c.name}</strong>
                    </span>
                    {meaning && (
                      <span className="iw-colmeaning" data-review={review || undefined}>
                        {review && <AlertTriangle size={11} aria-label="Needs review" />}
                        {chosen === meaning.semantic ? meaning.label : chosen?.replace(/_/g, " ")}
                        {" · "}{percent(c.filled / Math.max(1, totalRows))} filled
                      </span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <th scope="row" className="iw-rownum">{rowNumbers[i] ?? i + 1}</th>
                {shown.map((c) => <td key={c.name} data-skipped={skipped.has(c.name) || undefined}>{cell(row[c.name])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** One KPI tile (after the 21st.dev "KPI Stat Card" layout, in this app's CSS). */
export function StatCard({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "warning" | "critical" }) {
  return (
    <div className="iw-stat" data-tone={tone}>
      <span className="iw-stat__label">{label}</span>
      <strong className="iw-stat__value">{value}</strong>
      {hint && <span className="iw-stat__hint">{hint}</span>}
    </div>
  );
}

/** Column profile: fill, distinct values, duplicates and range, from the server's profile. */
export function ColumnProfile({ semantic }: { semantic: SemanticSuggestion }) {
  const { relationships } = semantic;
  return (
    <section className="iw-panel" aria-label="Column profile">
      <h3>Column profile</h3>
      <p className="iw-muted">Profiled from {semantic.summary.rows_profiled.toLocaleString()} of {semantic.summary.rows.toLocaleString()} rows.</p>
      <div className="iw-profile-scroll">
        <table className="iw-profile">
          <thead>
            <tr>
              <th scope="col">Column</th><th scope="col">Category</th><th scope="col">Filled</th><th scope="col">Distinct</th>
              <th scope="col">Repeated values</th><th scope="col">Range</th>
            </tr>
          </thead>
          <tbody>
            {semantic.columns.map((c) => (
              <tr key={c.field}>
                <th scope="row">{c.original}</th>
                <td>{CATEGORY_LABEL[c.category] ?? c.category}</td>
                <td>
                  <span className="iw-fill"><span style={{ width: percent(c.stats.fill_rate) }} /></span>
                  {percent(c.stats.fill_rate)}
                </td>
                <td>{c.stats.distinct.toLocaleString()}</td>
                <td>{c.stats.duplicates.toLocaleString()}</td>
                <td>{c.stats.min !== undefined ? `${c.stats.min.toLocaleString()} – ${c.stats.max?.toLocaleString()}` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(relationships.candidate_keys.length > 0 || relationships.repeated_entities.length > 0) && (
        <ul className="iw-relations">
          {relationships.candidate_keys.length > 0 && (
            <li><KeyRound size={14} aria-hidden="true" /> Possible unique key: {relationships.candidate_keys.join(", ")}.</li>
          )}
          {relationships.repeated_entities.map((r) => (
            <li key={r.field}><AlertTriangle size={14} aria-hidden="true" /> {r.field}: {r.distinct.toLocaleString()} distinct values in {r.rows.toLocaleString()} rows, so some companies appear more than once.</li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function StepNav({
  step,
  onStep,
  blocked,
  children,
}: {
  step: StepId;
  onStep: (step: StepId) => void;
  blocked?: Partial<Record<StepId, string>>;
  children?: ReactNode;
}) {
  const index = STEPS.findIndex((s) => s.id === step);
  const previous = index > 1 ? STEPS[index - 1] : null;
  const next = index < STEPS.length - 1 ? STEPS[index + 1] : null;
  const nextBlocked = next ? blocked?.[next.id] : undefined;
  return (
    <>
      <div className="iw-foot__left">
        {previous && (
          <button type="button" className="qc-ghost-button" onClick={() => onStep(previous.id)}>
            <ArrowLeft size={15} /> {previous.label}
          </button>
        )}
      </div>
      <div className="iw-foot__right">
        {children}
        {next && (
          <button type="button" className="qc-primary-button" disabled={Boolean(nextBlocked)} title={nextBlocked}
                  onClick={() => onStep(next.id)}>
            {next.label} <ArrowRight size={15} />
          </button>
        )}
      </div>
    </>
  );
}
