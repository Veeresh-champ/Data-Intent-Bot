"use client";

import { useId, useState } from "react";
import { ArrowRight, BookOpen, ChevronDown, Eye, FileSearch, Lightbulb, MessageSquarePlus, Rows3 } from "lucide-react";

import { LoadState, useApi } from "@/components/tools/shared";

/**
 * The same twelve-part explanation for every chart (backend/chart_explain.py),
 * and the Insights Studio four steps: observation -> evidence -> implication
 * -> next question. Everything shown here comes from the API; nothing is
 * worded in the browser except the labels.
 */

export type ExplainColumn = { column: string; meaning: string | null; status: string };
export type ChartExplanation = {
  question: string;
  chart: string | null;
  how_to_read: string | null;
  finding: string;
  numbers: { label: string; value: string }[];
  columns: ExplainColumn[];
  records: { analysed: number; used: number; left_out: number; total: number; sampled: boolean; note: string };
  scope: string;
  method: string;
  caveats: string[];
  why_it_matters: string;
  action: string;
  next_question: string | null;
  source?: { dataset?: string | null; version?: number | null; mapping?: { version?: number; status?: string } | null };
};
export type Studio = {
  observation: string;
  evidence: { numbers: { label: string; value: string }[]; records: number; method: string };
  implication: string;
  next_question: string;
};

function statusClass(status: string) {
  if (status === "confirmed") return "xp-meaning xp-meaning--ok";
  if (status === "needs_review") return "xp-meaning xp-meaning--review";
  return "xp-meaning";
}

type ChartSource = {
  columns: string[]; total_records: number; matching_records: number; left_out: number; shown: number;
  filename?: string | null; row_kind: string; note: string;
  rows: { file_row: number | null; sheet: string | null; values: Record<string, unknown> }[];
};

function cell(value: unknown) {
  if (value == null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** The real records behind a chart (GET /api/analytics/chart-source). */
export function SourceRows({ dataset, columns, project }: { dataset: string; columns: string[]; project?: string }) {
  const url = `/api/analytics/chart-source?collection=${encodeURIComponent(dataset)}&columns=${encodeURIComponent(columns.join(","))}`
    + (project ? `&project=${encodeURIComponent(project)}` : "");
  const { data, error, loading, reload } = useApi<ChartSource>(url);
  if (!data) return <LoadState loading={loading} error={error} onRetry={reload} />;
  const cols = data.columns.length ? data.columns : Object.keys(data.rows[0]?.values ?? {});
  const word = data.row_kind === "line" ? "Line" : data.row_kind === "record" ? "Record" : "Row";
  return (
    <div className="xp-src">
      <p className="xp-src__meta">
        {data.matching_records.toLocaleString()} of {data.total_records.toLocaleString()} records have a value in every charted column
        {data.left_out ? ` (${data.left_out.toLocaleString()} left out)` : ""}. Showing the first {data.shown}.
        {data.filename && <> Source file <code>{data.filename}</code>.</>}
      </p>
      <div className="xp-src__scroll">
        <table className="xp-src__table">
          <thead>
            <tr>{data.filename && <th scope="col">{word} in file</th>}{cols.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
          </thead>
          <tbody>
            {data.rows.map((r, i) => (
              <tr key={i}>
                {data.filename && <td>{r.file_row ?? "—"}{r.sheet ? ` · ${r.sheet}` : ""}</td>}
                {cols.map((c) => <td key={c}>{cell(r.values[c])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="xp-src__meta">{data.note}</p>
    </div>
  );
}

/** Collapsible explanation panel with a toggle button. */
export function ExplainPanel({ explanation, onAsk, project }: { explanation?: ChartExplanation | null; onAsk?: (q: string) => void; project?: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState(false);
  const id = useId();
  if (!explanation) return null;
  const e = explanation;
  const mapping = e.source?.mapping;
  return (
    <div className="xp">
      <button type="button" className="qc-ghost-button xp-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <BookOpen size={13} /> {open ? "Hide explanation" : "Explain this chart"}
        <ChevronDown size={13} className={open ? "xp-chev is-open" : "xp-chev"} />
      </button>
      {explanation.source?.dataset && (
        <button type="button" className="qc-ghost-button xp-toggle" aria-expanded={rows} onClick={() => setRows((v) => !v)}>
          <Rows3 size={13} /> {rows ? "Hide source rows" : "Show source rows"}
        </button>
      )}
      {rows && explanation.source?.dataset && (
        <SourceRows dataset={explanation.source.dataset} columns={explanation.columns.map((c) => c.column)} project={project} />
      )}
      {open && (
        <dl id={id} className="xp-list">
          <div><dt>1. Question</dt><dd>{e.question}</dd></div>
          {e.chart && <div><dt>2. Chart</dt><dd>{e.chart}</dd></div>}
          {e.how_to_read && <div><dt>3. How to read it</dt><dd>{e.how_to_read}</dd></div>}
          <div><dt>4. Finding</dt><dd>{e.finding}</dd></div>
          {e.numbers.length > 0 && (
            <div><dt>5. Key numbers</dt><dd>{e.numbers.map((n) => `${n.label}: ${n.value}`).join(" · ")}</dd></div>
          )}
          <div>
            <dt>6. Columns and meanings</dt>
            <dd>
              {e.columns.length === 0 ? "Whole dataset." : (
                <ul className="xp-cols">
                  {e.columns.map((c) => (
                    <li key={c.column}>
                      <code>{c.column}</code>
                      <span className={statusClass(c.status)}>
                        {c.meaning ? `${c.meaning} · ${c.status.replace("_", " ")}` : "meaning not mapped"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
          <div>
            <dt>7. Records</dt>
            <dd>{e.records.used.toLocaleString()} of {e.records.analysed.toLocaleString()} used. {e.records.note}</dd>
          </div>
          <div><dt>8. Scope and filters</dt><dd>{e.scope}</dd></div>
          <div><dt>9. Method</dt><dd>{e.method}</dd></div>
          {e.caveats.length > 0 && <div><dt>10. Caveats</dt><dd>{e.caveats.join(" ")}</dd></div>}
          {e.why_it_matters && <div><dt>11. Why it matters</dt><dd>{e.why_it_matters}</dd></div>}
          {e.action && <div><dt>12. Recommended action</dt><dd>{e.action}</dd></div>}
          {e.next_question && (
            <div>
              <dt>Next question</dt>
              <dd>
                {onAsk ? (
                  <button type="button" className="xp-ask" onClick={() => onAsk(e.next_question!)}>
                    <MessageSquarePlus size={12} /> {e.next_question}
                  </button>
                ) : e.next_question}
              </dd>
            </div>
          )}
          {(e.source?.version != null || mapping) && (
            <div className="xp-source">
              <dt>Source</dt>
              <dd>
                {e.source?.dataset && <code>{e.source.dataset}</code>}
                {e.source?.version != null && <> · data v{e.source.version}</>}
                {mapping && <> · column meanings v{mapping.version} ({mapping.status?.replace("_", " ")})</>}
              </dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

/** Insights Studio: one finding read in four steps. */
export function StudioSteps({ studio, onAsk }: { studio?: Studio | null; onAsk?: (q: string) => void }) {
  if (!studio) return null;
  const steps = [
    { key: "observation", icon: <Eye size={13} />, label: "Observation", body: <p>{studio.observation}</p> },
    {
      key: "evidence", icon: <FileSearch size={13} />, label: "Evidence",
      body: (
        <>
          {studio.evidence.numbers.slice(0, 3).map((n, i) => (
            <p key={`${n.label}-${i}`} className="xp-step__num"><span>{n.label}</span> <strong>{n.value}</strong></p>
          ))}
          <p className="xp-step__meta">{studio.evidence.records.toLocaleString()} records · {studio.evidence.method}</p>
        </>
      ),
    },
    { key: "implication", icon: <Lightbulb size={13} />, label: "Implication", body: <p>{studio.implication}</p> },
    {
      key: "next", icon: <ArrowRight size={13} />, label: "Next question",
      body: onAsk && studio.next_question ? (
        <button type="button" className="xp-ask" onClick={() => onAsk(studio.next_question)}>
          <MessageSquarePlus size={12} /> {studio.next_question}
        </button>
      ) : <p>{studio.next_question}</p>,
    },
  ];
  return (
    <ol className="xp-studio">
      {steps.map((s) => (
        <li key={s.key} className="xp-step">
          <span className="xp-step__label">{s.icon} {s.label}</span>
          {s.body}
        </li>
      ))}
    </ol>
  );
}
