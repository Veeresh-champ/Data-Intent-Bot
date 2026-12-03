"use client";

import { useMemo, useState } from "react";
import { Bell, BellRing, CheckCircle2, CircleAlert, Plus, RefreshCw, Trash2, TriangleAlert } from "lucide-react";

import { Sparkline } from "@/components/charts";
import { ToolPage, useApi } from "@/components/tools/shared";
import { authFetch, errorMessage } from "@/lib/api";

/**
 * KPI monitors (backend/monitors.py): one number from a dataset, a rule,
 * and a history of checks. Computed by the same validated read-only query
 * path as chat answers, with the owner's current permissions.
 */

type Check = { at: string; value: number | null; status: string; error?: string; change_pct?: number };
type Monitor = {
  id: string; name: string; collection: string; op: string; field: string | null; filters: Record<string, unknown>;
  rule: string; threshold: number; last_value: number | null; last_status: string; last_error: string | null;
  last_checked: string | null; history: Check[];
};
type Column = { name: string; type?: string; pii?: boolean; stats?: unknown };
type Dataset = { name: string; label: string; rows: number; columns?: number };

const RULE_LABEL: Record<string, string> = { above: "is above", below: "is below", change_pct_above: "changes by more than (%)" };
const OP_LABEL: Record<string, string> = { count: "Number of records", sum: "Sum of", avg: "Average of", min: "Minimum of", max: "Maximum of" };

function StatusIcon({ status }: { status: string }) {
  if (status === "triggered") return <BellRing size={15} aria-label="Triggered" />;
  if (status === "error") return <CircleAlert size={15} aria-label="Error" />;
  if (status === "ok") return <CheckCircle2 size={15} aria-label="OK" />;
  return <Bell size={15} aria-label={status} />;
}

function CreateMonitor({ datasets, onCreated }: { datasets: Dataset[]; onCreated: () => void }) {
  const [collection, setCollection] = useState("");
  const chosen = collection || datasets[0]?.name || "";
  const profile = useApi<{ columns: Column[] }>(chosen ? `/api/explorer/${encodeURIComponent(chosen)}/profile` : null);
  // Personal-data columns cannot be monitored (the backend refuses them too).
  const usable = useMemo(() => (profile.data?.columns ?? []).filter((c) => !c.pii), [profile.data]);
  const numeric = useMemo(() => usable.filter((c) => c.stats), [usable]);
  const [form, setForm] = useState({ name: "", op: "count", field: "", rule: "above", threshold: "", filterField: "", filterValue: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    const threshold = Number(form.threshold);
    if (!form.name.trim() || !Number.isFinite(threshold) || form.threshold === "") {
      setError("Give the monitor a name and a numeric threshold.");
      return;
    }
    setBusy(true);
    try {
      const response = await authFetch("/api/monitors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name.trim(), collection: chosen, op: form.op, field: form.op === "count" ? null : form.field || null,
          filters: form.filterField && form.filterValue ? { [form.filterField]: form.filterValue } : {},
          rule: form.rule, threshold,
        }),
      });
      if (!response.ok) throw new Error(await errorMessage(response, "Could not create the monitor."));
      setForm({ ...form, name: "", threshold: "" });
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the monitor.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="km-form" onSubmit={submit}>
      <label>Name<input className="qc-input" value={form.name} maxLength={80} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Orders this month" /></label>
      <label>Dataset
        <select className="qc-select" value={chosen} onChange={(e) => setCollection(e.target.value)}>
          {datasets.map((d) => <option key={d.name} value={d.name}>{d.label}</option>)}
        </select>
      </label>
      <label>Measure
        <select className="qc-select" value={form.op} onChange={(e) => setForm({ ...form, op: e.target.value })}>
          {Object.entries(OP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      {form.op !== "count" && (
        <label>Column
          <select className="qc-select" value={form.field} onChange={(e) => setForm({ ...form, field: e.target.value })}>
            <option value="">Choose…</option>
            {numeric.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
        </label>
      )}
      <label>Only where (optional)
        <span className="km-pair">
          <select className="qc-select" value={form.filterField} onChange={(e) => setForm({ ...form, filterField: e.target.value })}>
            <option value="">any record</option>
            {usable.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
          {form.filterField && <input className="qc-input" value={form.filterValue} onChange={(e) => setForm({ ...form, filterValue: e.target.value })} placeholder="equals…" />}
        </span>
      </label>
      <label>Alert when it
        <select className="qc-select" value={form.rule} onChange={(e) => setForm({ ...form, rule: e.target.value })}>
          {Object.entries(RULE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label>Threshold<input className="qc-input" inputMode="decimal" value={form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value })} /></label>
      <button type="submit" className="qc-primary-button" disabled={busy || !chosen}><Plus size={14} /> {busy ? "Creating…" : "Create monitor"}</button>
      {error && <p className="qr-error" role="alert"><TriangleAlert size={14} /> {error}</p>}
    </form>
  );
}

export function MonitorsPage() {
  const monitors = useApi<{ monitors: Monitor[]; alerts: number; interval_minutes: number }>("/api/monitors");
  const datasets = useApi<{ datasets: Dataset[] }>("/api/explorer/datasets");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (id: string, method: "POST" | "DELETE") => {
    setBusy(id);
    setError(null);
    try {
      const response = await authFetch(method === "POST" ? `/api/monitors/${id}/check` : `/api/monitors/${id}`, { method });
      if (!response.ok) throw new Error(await errorMessage(response, "The request failed."));
      monitors.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.");
    } finally {
      setBusy(null);
    }
  };

  const list = monitors.data?.monitors ?? [];
  return (
    <ToolPage
      icon={<Bell size={14} />}
      eyebrow="Monitoring"
      title="KPI monitors"
      description={`Track a number from your data and get an alert when it crosses a threshold. ${monitors.data?.interval_minutes ? `Checked every ${monitors.data.interval_minutes} min, or on demand.` : "Checked on demand."}`}
    >
      <section className="qc-tile">
        <h3 className="qc-tile__title">New monitor</h3>
        <CreateMonitor datasets={datasets.data?.datasets ?? []} onCreated={monitors.reload} />
      </section>
      {(monitors.error || error) && <p className="qr-error"><TriangleAlert size={14} /> {monitors.error || error}</p>}
      {monitors.loading && !list.length && <div className="ai-loading" role="status"><span className="ai-spinner" /> Loading monitors…</div>}
      {!monitors.loading && !list.length && <div className="ai-empty">No monitors yet. Create one above.</div>}
      <div className="km-grid">
        {list.map((m) => {
          const values = m.history.map((h) => h.value).filter((v): v is number => typeof v === "number");
          return (
            <article key={m.id} className={`km-card km-card--${m.last_status}`}>
              <header>
                <StatusIcon status={m.last_status} />
                <strong>{m.name}</strong>
                <span className="km-status">{m.last_status === "triggered" ? "Alert" : m.last_status}</span>
              </header>
              <p className="km-value">{m.last_value == null ? "—" : m.last_value.toLocaleString(undefined, { maximumFractionDigits: 2 })}</p>
              <p className="qr-muted">
                {OP_LABEL[m.op]} {m.field ?? ""} in <code>{m.collection}</code>
                {Object.keys(m.filters).length ? ` where ${Object.entries(m.filters).map(([k, v]) => `${k} = ${String(v)}`).join(", ")}` : ""}
                {" · alert when it "}{RULE_LABEL[m.rule]} {m.threshold.toLocaleString()}
              </p>
              {values.length > 1 && <Sparkline values={values} />}
              {m.last_error && <p className="qr-error">{m.last_error}</p>}
              <footer>
                <span className="qr-muted">{m.last_checked ? `Checked ${new Date(m.last_checked).toLocaleString()}` : "Not checked yet"}</span>
                <button type="button" className="qc-ghost-button" disabled={busy === m.id} onClick={() => void act(m.id, "POST")}><RefreshCw size={13} /> Check now</button>
                <button type="button" className="qc-ghost-button" disabled={busy === m.id} onClick={() => void act(m.id, "DELETE")} aria-label={`Delete ${m.name}`}><Trash2 size={13} /></button>
              </footer>
            </article>
          );
        })}
      </div>
    </ToolPage>
  );
}
