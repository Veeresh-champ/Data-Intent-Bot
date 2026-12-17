"use client";

import { Link2, MessageSquarePlus } from "lucide-react";

import { LoadState, useApi } from "@/components/tools/shared";

/** KPIs, relationships and related datasets of one datacard (backend/datacard_extras.py). */

type Kpi = { id: string; label: string; value: number; format: string; field?: string; note?: string };
type Related = {
  dataset: string; label: string; strength: "strong" | "weak";
  links: {
    meaning: string; fields: string[]; shared_values: number;
    /** Share of this dataset's / the other dataset's distinct key values that match. */
    coverage?: { this: number; other: number };
    cardinality?: "one-to-one" | "one-to-many" | "many-to-one" | "many-to-many";
    note?: string;
  }[];
  shared_dimensions: string[];
};
type Extras = {
  kpis: Kpi[];
  relationships: { candidate_keys: string[]; repeated_entities: { field: string; distinct: number; rows: number }[] };
  related: Related[];
  mapping: { version?: number; status?: string } | null;
};

const pct = (share: number) => `${Math.round(share * 100)}%`;

function fmt(value: number) {
  return Math.abs(value) >= 1000 || Number.isInteger(value)
    ? Math.round(value).toLocaleString()
    : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export function DatacardExtras({ name, onAsk }: { name: string; onAsk: (q: string) => void }) {
  const { data, error, loading, reload } = useApi<Extras>(`/api/catalog/${encodeURIComponent(name)}/card`);
  if (!data) return <LoadState loading={loading} error={error} onRetry={reload} />;
  const rel = data.relationships;
  return (
    <div className="dcx">
      <dl className="dcx-kpis">
        {data.kpis.map((k) => (
          <div key={k.id} title={k.note ?? (k.field ? `Column ${k.field}` : undefined)}>
            <dt>{k.label}</dt>
            <dd>{fmt(k.value)}</dd>
            {k.field && (
              <button type="button" className="dcx-drill" onClick={() => onAsk(`Break down ${k.field} in ${name} by its main groups`)}>
                Drill down
              </button>
            )}
          </div>
        ))}
      </dl>
      {(rel.candidate_keys.length > 0 || rel.repeated_entities.length > 0) && (
        <p className="dcx-line">
          <strong>Relationships:</strong>{" "}
          {rel.candidate_keys.length > 0 && <>unique key{rel.candidate_keys.length > 1 ? "s" : ""} {rel.candidate_keys.map((k) => <code key={k}>{k}</code>)}. </>}
          {rel.repeated_entities.map((r) => (
            <span key={r.field}><code>{r.field}</code> repeats: {r.distinct.toLocaleString()} distinct in {r.rows.toLocaleString()} rows. </span>
          ))}
        </p>
      )}
      <h4 className="dcx-title"><Link2 size={13} /> Related datasets</h4>
      {data.related.length === 0 ? (
        <p className="qc-muted">No other dataset you can read shares a column meaning with this one{data.mapping ? "" : " (confirm this dataset's column meanings first)"}.</p>
      ) : (
        <ul className="dcx-related">
          {data.related.map((r) => (
            <li key={r.dataset} data-strength={r.strength}>
              <span className="dcx-related__name">{r.label} <code>{r.dataset}</code></span>
              <span className="dcx-related__why">
                {r.links.map((l) => `${l.shared_values.toLocaleString()} shared ${l.meaning.toLowerCase()} values`
                  + (l.coverage ? ` (${pct(l.coverage.this)} of this dataset, ${pct(l.coverage.other)} of ${r.dataset})` : "")
                  + (l.cardinality ? `, ${l.cardinality}` : "")).join(" · ")}
                {r.links.length > 0 && r.shared_dimensions.length > 0 ? " · " : ""}
                {r.shared_dimensions.length > 0 && `also has ${r.shared_dimensions.join(", ").toLowerCase()}`}
              </span>
              {r.links.filter((l) => l.note).map((l) => (
                <span key={l.meaning} className="dcx-related__why" data-warn={l.cardinality === "many-to-many" ? "1" : undefined}>
                  {l.note} Not combined automatically.
                </span>
              ))}
              {r.links[0] && (
                <button type="button" className="dcx-drill" onClick={() => onAsk(`Which ${r.links[0].meaning.toLowerCase()} values appear in both ${name} and ${r.dataset}?`)}>
                  <MessageSquarePlus size={12} /> Compare
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
