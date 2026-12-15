"use client";

import { AlertTriangle, Check, CheckCircle2, Info, PencilLine, ShieldAlert } from "lucide-react";

import {
  CATEGORY_LABEL,
  confidenceBand,
  groupChoices,
  meaningOf,
  percent,
  type SemanticChoice,
  type SemanticChoices,
  type SemanticColumn,
} from "@/lib/semantic";

/**
 * Field meanings for review: one row per column with the original header,
 * sample values, data type, the suggested meaning (a select to correct it),
 * the confidence and the reasons behind it. Low-confidence rows are marked
 * "Review" until the person accepts or changes them.
 */

const TYPE_LABEL: Record<string, string> = { int: "Whole number", float: "Decimal", bool: "Yes/no", date: "Date", str: "Text" };

function sample(value: unknown) {
  if (value === null || value === undefined) return "";
  const text = typeof value === "number" ? value.toLocaleString(undefined, { maximumFractionDigits: 4 }) : String(value);
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

export function SemanticMapping({
  columns,
  fields,
  choices,
  onChoose,
  accepted,
  onAccept,
  skipped,
  filter = "",
  readOnly = false,
}: {
  columns: SemanticColumn[];
  fields: SemanticChoice[];
  choices: SemanticChoices;
  onChoose?: (field: string, meaning: string) => void;
  accepted: ReadonlySet<string>;
  onAccept?: (field: string) => void;
  skipped?: ReadonlySet<string>;
  filter?: string;
  readOnly?: boolean;
}) {
  const groups = groupChoices(fields);
  const needle = filter.trim().toLowerCase();
  const shown = columns.filter((c) => !needle || c.field.includes(needle) || c.original.toLowerCase().includes(needle)
    || meaningOf(c, choices).includes(needle));

  if (!shown.length) return <p className="sm-empty">No column matches “{filter}”.</p>;

  return (
    <div className="sm-scroll">
      <table className="sm-table">
        <thead>
          <tr>
            <th scope="col">Original column</th>
            <th scope="col">Sample values</th>
            <th scope="col">Data type</th>
            <th scope="col">Meaning</th>
            <th scope="col">Confidence</th>
            <th scope="col">Why</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((column) => {
            const meaning = meaningOf(column, choices);
            const changed = column.field in choices && choices[column.field] !== column.semantic;
            const left = skipped?.has(column.field);
            const review = column.status === "needs_review" && !accepted.has(column.field) && !(column.field in choices);
            const band = confidenceBand(column.confidence);
            const category = fields.find((f) => f.value === meaning)?.category ?? column.category;
            return (
              <tr key={column.field} data-review={review || undefined} data-skipped={left || undefined}>
                <th scope="row">
                  <strong title={column.original}>{column.original}</strong>
                  {column.original !== column.field && <code>{column.field}</code>}
                  {column.derived_from && <span className="sm-note">numbers read from {column.derived_from}</span>}
                </th>
                <td className="sm-samples">
                  {column.samples.length ? column.samples.map((v, i) => <span key={i}>{sample(v)}</span>) : <em>empty</em>}
                  {column.pii && <span className="sm-pii"><ShieldAlert size={12} aria-hidden="true" /> personal data</span>}
                </td>
                <td>
                  <span className="sm-type">{TYPE_LABEL[column.data_type] ?? column.data_type}</span>
                  <span className="sm-note">{percent(column.stats.fill_rate)} filled · {column.stats.distinct.toLocaleString()} distinct</span>
                </td>
                <td>
                  {readOnly || !onChoose ? (
                    <span className="sm-meaning">{fields.find((f) => f.value === meaning)?.label ?? column.label}</span>
                  ) : (
                    <select
                      className="sm-select"
                      aria-label={`Meaning of ${column.original}`}
                      value={meaning}
                      disabled={left}
                      onChange={(event) => onChoose(column.field, event.target.value)}
                    >
                      {groups.map((group) => (
                        <optgroup key={group.category} label={group.label}>
                          {group.items.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  )}
                  <span className="sm-category" data-category={category}>{CATEGORY_LABEL[category] ?? category}</span>
                </td>
                <td>
                  <span className="sm-confidence" data-band={band} title={`${percent(column.confidence)} confidence in the suggestion`}>
                    <span className="sm-confidence__bar"><span style={{ width: percent(column.confidence) }} /></span>
                    {percent(column.confidence)}
                  </span>
                </td>
                <td className="sm-reasons">
                  <ul>{column.reasons.slice(0, 3).map((reason) => <li key={reason}>{reason}</li>)}</ul>
                </td>
                <td>
                  {left ? (
                    <span className="sm-status" data-status="skipped">Left out</span>
                  ) : changed ? (
                    <span className="sm-status" data-status="corrected"><PencilLine size={12} aria-hidden="true" /> Corrected</span>
                  ) : review ? (
                    <span className="sm-status-group">
                      <span className="sm-status" data-status="review"><AlertTriangle size={12} aria-hidden="true" /> Review</span>
                      {onAccept && !readOnly && (
                        <button type="button" className="sm-accept" onClick={() => onAccept(column.field)}
                                aria-label={`Accept the meaning of ${column.original}`}>
                          <Check size={12} aria-hidden="true" /> Accept
                        </button>
                      )}
                    </span>
                  ) : column.status === "confirmed" ? (
                    <span className="sm-status" data-status="confirmed"><CheckCircle2 size={12} aria-hidden="true" /> Confirmed</span>
                  ) : accepted.has(column.field) ? (
                    <span className="sm-status" data-status="accepted"><Check size={12} aria-hidden="true" /> Accepted</span>
                  ) : (
                    <span className="sm-status" data-status="suggested"><Info size={12} aria-hidden="true" /> Suggested</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
