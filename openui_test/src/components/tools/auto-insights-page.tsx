"use client";

import { useMemo, useState } from "react";
import { BadgeCheck, Gauge, Lightbulb, MessageSquarePlus, RefreshCw, Sparkles, TriangleAlert } from "lucide-react";

import { BarList, TrendChart } from "@/components/charts";
import { ToolPage, useApi, useAsk } from "@/components/tools/shared";
import { useLocalStorage } from "@/lib/use-browser";

/**
 * Automated insights (backend/auto_insights.py): trends, anomalies,
 * correlations, segment gaps, top performers and data-quality issues found in
 * every record of one dataset. Each card shows the supporting numbers, why it
 * matters, the evidence (columns, method, equivalent query), a
 * recommendation, confidence and limitations.
 */

type Dataset = { name: string; label: string; rows: number };
type Chart =
  | { type: "bars"; rows: { label: string; value: number }[]; format?: string; reference?: { label: string; value: number } }
  | { type: "trend"; rows: { label: string; value: number }[]; forecast?: { label: string; value: number }[] | null; highlight?: string }
  | { type: "scatter"; x: string; y: string; points: { x: number; y: number }[] };
type Insight = {
  id: string;
  rank: number;
  kind: string;
  category: string;
  title: string;
  finding: string;
  numbers: { label: string; value: string }[];
  why_it_matters: string;
  evidence: { dataset: string; columns: string[]; method: string; pipeline?: unknown[] };
  recommendation: string;
  confidence: "high" | "medium" | "low";
  confidence_reason: string;
  limitations: string;
  priority: number;
  tags?: string[];
  chart?: Chart | null;
};
type Result = { dataset: string; rows_analyzed: number; total_rows: number; sampled: boolean; metric: string | null; insights: Insight[]; note?: string };

const FILTERS = ["all", "opportunity", "risk", "anomaly", "trend", "correlation", "segment comparison", "data quality"];

function MiniScatter({ chart }: { chart: Extract<Chart, { type: "scatter" }> }) {
  const [tip, setTip] = useState<{ x: number; y: number; px: number; py: number } | null>(null);
  const W = 420, H = 200, P = { l: 48, r: 10, t: 10, b: 28 };
  const xs = chart.points.map((p) => p.x);
  const ys = chart.points.map((p) => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const sx = (v: number) => P.l + ((v - x0) / (x1 - x0 || 1)) * (W - P.l - P.r);
  const sy = (v: number) => H - P.b - ((v - y0) / (y1 - y0 || 1)) * (H - P.t - P.b);
  const fmt = (v: number) => Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : v.toFixed(Number.isInteger(v) ? 0 : 1);
  return (
    <div className="ai-scatter" onPointerLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${chart.y} against ${chart.x}`}>
        <line x1={P.l} x2={W - P.r} y1={H - P.b} y2={H - P.b} className="viz-grid" />
        <line x1={P.l} x2={P.l} y1={P.t} y2={H - P.b} className="viz-grid" />
        <text x={P.l - 6} y={P.t + 8} textAnchor="end" className="viz-axis">{fmt(y1)}</text>
        <text x={P.l - 6} y={H - P.b} textAnchor="end" className="viz-axis">{fmt(y0)}</text>
        <text x={P.l} y={H - 8} className="viz-axis">{fmt(x0)}</text>
        <text x={W - P.r} y={H - 8} textAnchor="end" className="viz-axis">{fmt(x1)}</text>
        <text x={(P.l + W) / 2} y={H - 8} textAnchor="middle" className="viz-axis-title">{chart.x} →</text>
        {chart.points.map((p, i) => (
          <circle key={i} cx={sx(p.x)} cy={sy(p.y)} r={4} className="ai-dot"
                  onPointerEnter={() => setTip({ ...p, px: sx(p.x), py: sy(p.y) })} />
        ))}
      </svg>
      {tip && (
        <div className="ai-tip" style={{ left: `${(tip.px / W) * 100}%`, top: `${(tip.py / H) * 100}%` }}>
          {chart.x}: {tip.x.toLocaleString()}<br />{chart.y}: {tip.y.toLocaleString()}
        </div>
      )}
    </div>
  );
}

function InsightChart({ chart }: { chart: Chart }) {
  if (chart.type === "bars") {
    return <BarList rows={chart.rows} format={chart.format === "percent" ? "percent" : "number"} max={8} />;
  }
  if (chart.type === "trend") {
    return (
      <>
        <TrendChart rows={chart.rows} height={170} />
        {chart.forecast && (
          <p className="ai-forecast">
            Projection (straight-line, not a guarantee): {chart.forecast.map((f) => `${f.label} month: ${f.value.toLocaleString()}`).join(" · ")}
          </p>
        )}
      </>
    );
  }
  return <MiniScatter chart={chart} />;
}

function InsightCard({ insight, onAsk }: { insight: Insight; onAsk: (q: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <article className={`ai-card ai-card--${insight.confidence}`}>
      <header className="ai-card__head">
        <span className="ai-rank">#{insight.rank}</span>
        <span className="ai-cat">{insight.category}</span>
        {(insight.tags ?? []).filter((t) => t !== "data quality").map((t) => <span key={t} className={`ai-tag ai-tag--${t}`}>{t}</span>)}
        <span className={`ai-conf ai-conf--${insight.confidence}`} title={insight.confidence_reason}>
          <Gauge size={12} /> {insight.confidence} confidence
        </span>
      </header>
      <h3>{insight.title}</h3>
      <p>{insight.finding}</p>
      <dl className="ai-numbers">
        {insight.numbers.map((n) => <div key={n.label}><dt>{n.label}</dt><dd>{n.value}</dd></div>)}
      </dl>
      {insight.chart && <div className="ai-chart"><InsightChart chart={insight.chart} /></div>}
      <p className="ai-why"><strong>Why it matters:</strong> {insight.why_it_matters}</p>
      <p className="ai-rec"><Lightbulb size={13} /> <strong>Recommended:</strong> {insight.recommendation}</p>
      <button type="button" className="qc-ghost-button" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? "Hide evidence" : "Evidence & limitations"}
      </button>
      {open && (
        <div className="ai-evidence">
          <p><BadgeCheck size={13} /> Dataset <code>{insight.evidence.dataset}</code> · columns {insight.evidence.columns.map((c) => <code key={c}>{c}</code>)}</p>
          <p><strong>Method:</strong> {insight.evidence.method}</p>
          <p><strong>Confidence:</strong> {insight.confidence} — {insight.confidence_reason}</p>
          <p><strong>Limitations:</strong> {insight.limitations}</p>
          {insight.evidence.pipeline && <pre className="qi-code">{JSON.stringify(insight.evidence.pipeline, null, 2)}</pre>}
          <button type="button" className="qc-ghost-button"
                  onClick={() => onAsk(`In ${insight.evidence.dataset}, ${insight.title.toLowerCase()}. Show the supporting data for ${insight.evidence.columns.join(" and ")}.`)}>
            <MessageSquarePlus size={13} /> Ask about this in chat
          </button>
        </div>
      )}
    </article>
  );
}

export function AutoInsightsPage() {
  const ask = useAsk();
  const datasets = useApi<{ datasets: Dataset[] }>("/api/explorer/datasets");
  const list = useMemo(() => datasets.data?.datasets ?? [], [datasets.data]);
  const [stored, setStored] = useLocalStorage("qc-auto-insights-dataset");
  const selected = stored && list.some((d) => d.name === stored) ? stored : list[0]?.name ?? "";
  const result = useApi<Result>(selected ? `/api/insights/auto?collection=${encodeURIComponent(selected)}` : null);
  const [filter, setFilter] = useState("all");
  const shown = (result.data?.insights ?? []).filter((i) =>
    filter === "all" || i.category === filter || i.kind === filter || (i.tags ?? []).includes(filter));

  return (
    <ToolPage
      icon={<Sparkles size={14} />}
      eyebrow="Insights"
      title="Automated insights"
      description="Patterns found in every record of a dataset: trends, anomalies, correlations, segment gaps and data-quality issues, each with its evidence and confidence."
      actions={
        <div className="ai-actions">
          <select className="qc-select" value={selected} onChange={(e) => setStored(e.target.value)} aria-label="Dataset">
            {list.map((d) => <option key={d.name} value={d.name}>{d.label} ({d.rows.toLocaleString()} rows)</option>)}
          </select>
          <button type="button" className="qc-ghost-button" onClick={result.reload} disabled={result.loading}>
            <RefreshCw size={13} /> Re-run
          </button>
        </div>
      }
    >
      {datasets.error && <p className="qr-error"><TriangleAlert size={14} /> {datasets.error}</p>}
      {!datasets.loading && !list.length && !datasets.error && (
        <div className="ai-empty">No datasets are available to you yet. Upload a CSV or Excel file in the Data explorer.</div>
      )}
      {result.loading && <div className="ai-loading" role="status"><span className="ai-spinner" /> Analysing every record…</div>}
      {result.error && <p className="qr-error"><TriangleAlert size={14} /> {result.error}</p>}
      {result.data && !result.loading && (
        <>
          <div className="ai-summary">
            <span><strong>{result.data.rows_analyzed.toLocaleString()}</strong> of {result.data.total_rows.toLocaleString()} records analysed{result.data.sampled ? " (random sample)" : ""}</span>
            {result.data.metric && <span>Main measure: <code>{result.data.metric}</code></span>}
            <span><strong>{result.data.insights.length}</strong> insights, ranked by impact × confidence</span>
            <span className="qr-badge qr-badge--verified">Verified from the data</span>
          </div>
          <div className="ai-filters" role="tablist" aria-label="Filter insights">
            {FILTERS.map((f) => (
              <button key={f} type="button" role="tab" aria-selected={filter === f}
                      className={`ai-filter ${filter === f ? "is-active" : ""}`} onClick={() => setFilter(f)}>
                {f}
              </button>
            ))}
          </div>
          {shown.length === 0 ? (
            <div className="ai-empty">
              {result.data.insights.length
                ? "No insights in this category."
                : "No pattern in this dataset was strong enough to report. That is a result too: nothing here is invented."}
            </div>
          ) : (
            <div className="ai-grid">{shown.map((i) => <InsightCard key={i.id} insight={i} onAsk={ask} />)}</div>
          )}
        </>
      )}
    </ToolPage>
  );
}
