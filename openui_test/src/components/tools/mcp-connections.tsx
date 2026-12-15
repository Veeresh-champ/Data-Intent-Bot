"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Activity, CheckCircle2, CircleAlert, CirclePause, CircleSlash, Play, Plug, Plus, RefreshCw, ScrollText, Trash2 } from "lucide-react";

import { authFetch, errorMessage } from "@/lib/api";

/**
 * External MCP servers (backend/mcp_connections.py): add a remote server,
 * see its real health (initialize + tools/list), allow tools one by one,
 * test a tool with JSON arguments, read the call log, disable or remove it.
 * "Connected" is shown only after a successful health check.
 */

type Tool = { name: string; description: string; input_schema: Record<string, unknown> | null; allowed: boolean };
type Connection = {
  id: string;
  name: string;
  url: string;
  transport: string;
  auth: { type: string; header: string | null; secret_set: boolean; client_id?: string | null; signed_in_at?: string | null; expires_at?: string | null };
  enabled: boolean;
  state: "connected" | "error" | "paused" | "disabled" | "untested";
  server: { name: string; version: string; protocol: string } | null;
  tools: Tool[];
  last_ok_at: string | null;
  last_error: string | null;
  last_latency_ms: number | null;
  paused_until: string | null;
};
type LogEntry = { tool: string; user: string; trace_id: string; ok: boolean; latency_ms: number; error: string | null; at: string };
type CallResult = { ok: boolean; trace_id: string; latency_ms: number; content?: { type: string; text?: string }[]; error?: string };

const STATE: Record<Connection["state"], { label: string; icon: React.ReactNode }> = {
  connected: { label: "Connected", icon: <CheckCircle2 size={13} /> },
  error: { label: "Error", icon: <CircleAlert size={13} /> },
  paused: { label: "Paused", icon: <CirclePause size={13} /> },
  disabled: { label: "Disabled", icon: <CircleSlash size={13} /> },
  untested: { label: "Not tested", icon: <Activity size={13} /> },
};

function when(iso: string | null) {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never";
}

async function send(path: string, method: string, body?: unknown) {
  const response = await authFetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await errorMessage(response, "The request failed."));
  return response.json();
}

function example(schema: Tool["input_schema"]) {
  const props = (schema?.properties ?? {}) as Record<string, { type?: string }>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    out[key] = value.type === "integer" || value.type === "number" ? 0 : value.type === "boolean" ? false : value.type === "array" ? [] : "";
  }
  return JSON.stringify(out, null, 2);
}

function ToolTester({ connection, tool, onDone }: { connection: Connection; tool: Tool; onDone: () => void }) {
  const [args, setArgs] = useState(() => example(tool.input_schema));
  const [result, setResult] = useState<CallResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setError("");
    setResult(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(args || "{}");
    } catch {
      setError("The arguments are not valid JSON.");
      return;
    }
    setBusy(true);
    try {
      setResult(await send(`/api/mcp/connections/${connection.id}/tools/${encodeURIComponent(tool.name)}/call`, "POST", { arguments: parsed }));
      onDone();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The call failed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mc-tester">
      <label>Arguments (JSON)<textarea rows={5} value={args} onChange={(e) => setArgs(e.target.value)} spellCheck={false} /></label>
      <button type="button" className="qc-primary-button" disabled={busy || !tool.allowed} onClick={() => void run()}
              title={tool.allowed ? undefined : "Allow this tool first"}>
        <Play size={14} /> {busy ? "Running…" : "Run tool"}
      </button>
      {error && <p className="qc-upload__error" role="alert">{error}</p>}
      {result && (
        <div className="mc-result" data-ok={result.ok}>
          <span>{result.ok ? "Succeeded" : "Failed"} · {result.latency_ms} ms · trace <code>{result.trace_id}</code></span>
          {result.error && <p>{result.error}</p>}
          {result.content?.map((c, i) => <pre key={i}>{c.text ?? `[${c.type}]`}</pre>)}
        </div>
      )}
    </div>
  );
}

function ConnectionCard({ connection, onChange }: { connection: Connection; onChange: () => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [testing, setTesting] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const state = STATE[connection.state];

  const act = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setError("");
    try {
      await work();
      onChange();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The request failed.");
    } finally {
      setBusy("");
    }
  };
  const allowed = connection.tools.filter((t) => t.allowed).map((t) => t.name);
  const toggleTool = (name: string, on: boolean) =>
    act("tool", () => send(`/api/mcp/connections/${connection.id}`, "PATCH",
      { allowed_tools: on ? [...allowed, name] : allowed.filter((t) => t !== name) }));
  const loadLogs = async () => {
    const body = await send(`/api/mcp/connections/${connection.id}/logs`, "GET");
    setLogs(body.logs);
  };

  return (
    <article className="mc-card" data-state={connection.state}>
      <header className="mc-card__head">
        <div>
          <h4>{connection.name}</h4>
          <code>{connection.url}</code>
        </div>
        <span className="mc-state" data-state={connection.state}>{state.icon} {state.label}</span>
      </header>
      <dl className="mc-facts">
        <div><dt>Server</dt><dd>{connection.server ? `${connection.server.name} ${connection.server.version}` : "—"}</dd></div>
        <div><dt>Transport</dt><dd>Streamable HTTP{connection.server ? ` · MCP ${connection.server.protocol}` : ""}</dd></div>
        <div><dt>Authentication</dt><dd>{connection.auth.type === "none" ? "None"
          : connection.auth.type === "oauth"
            ? `OAuth 2.1 · ${connection.auth.secret_set ? `signed in ${when(connection.auth.signed_in_at ?? null)}` : "not signed in"}`
            : `${connection.auth.type === "bearer" ? "Bearer token" : connection.auth.header} · ${connection.auth.secret_set ? "set" : "missing"}`}</dd></div>
        <div><dt>Last successful check</dt><dd>{when(connection.last_ok_at)}</dd></div>
        <div><dt>Response time</dt><dd>{connection.last_latency_ms != null ? `${connection.last_latency_ms} ms` : "—"}</dd></div>
        {connection.last_error && <div className="mc-facts__wide"><dt>Last error</dt><dd>{connection.last_error}</dd></div>}
        {connection.paused_until && <div className="mc-facts__wide"><dt>Paused until</dt><dd>{when(connection.paused_until)} (after repeated failures)</dd></div>}
      </dl>

      <div className="mc-actions">
        {connection.auth.type === "oauth" && (
          <button type="button" className="qc-primary-button" disabled={busy !== ""}
                  onClick={() => void act("signin", async () => {
                    const body = await send(`/api/mcp/connections/${connection.id}/oauth/start`, "POST");
                    window.location.assign(body.url);
                  })}>
            <Plug size={14} /> {busy === "signin" ? "Opening sign-in…" : connection.auth.secret_set ? "Sign in again" : "Sign in"}
          </button>
        )}
        <button type="button" className="qc-ghost-button" disabled={busy !== ""} onClick={() => void act("test", () => send(`/api/mcp/connections/${connection.id}/test`, "POST"))}>
          <RefreshCw size={14} /> {busy === "test" ? "Testing…" : "Test and refresh tools"}
        </button>
        <button type="button" className="qc-ghost-button" disabled={busy !== ""}
                onClick={() => void act("toggle", () => send(`/api/mcp/connections/${connection.id}`, "PATCH", { enabled: !connection.enabled }))}>
          <CircleSlash size={14} /> {connection.enabled ? "Disable" : "Enable"}
        </button>
        <button type="button" className="qc-ghost-button" onClick={() => void (logs ? setLogs(null) : loadLogs())}>
          <ScrollText size={14} /> {logs ? "Hide log" : "View log"}
        </button>
        <button type="button" className="qc-ghost-button mc-danger" disabled={busy !== ""}
                onClick={() => { if (window.confirm(`Disconnect ${connection.name}? Its call log is removed too.`)) void act("delete", () => send(`/api/mcp/connections/${connection.id}`, "DELETE")); }}>
          <Trash2 size={14} /> Disconnect
        </button>
      </div>
      {error && <p className="qc-upload__error" role="alert">{error}</p>}

      <h5>Discovered tools ({connection.tools.length})</h5>
      {connection.tools.length === 0 ? (
        <p className="qc-muted">No tools discovered yet. Run a test once the server is reachable.</p>
      ) : (
        <ul className="mc-tools">
          {connection.tools.map((tool) => (
            <li key={tool.name}>
              <div className="mc-tools__row">
                <label className="mc-allow">
                  <input type="checkbox" checked={tool.allowed} disabled={busy !== ""} onChange={(e) => void toggleTool(tool.name, e.target.checked)} />
                  <code>{tool.name}</code>
                </label>
                <span className="qc-muted">{tool.description}</span>
                <button type="button" className="qc-ghost-button" onClick={() => setTesting(testing === tool.name ? null : tool.name)}>
                  <Play size={13} /> Test
                </button>
              </div>
              {testing === tool.name && <ToolTester connection={connection} tool={tool} onDone={() => logs && void loadLogs()} />}
            </li>
          ))}
        </ul>
      )}

      {logs && (
        logs.length === 0 ? <p className="qc-muted">No calls yet.</p> : (
          <div className="mc-log">
            <table>
              <thead><tr><th>When</th><th>Tool</th><th>By</th><th>Result</th><th>Time</th><th>Trace</th></tr></thead>
              <tbody>
                {logs.map((entry) => (
                  <tr key={entry.trace_id}>
                    <td>{when(entry.at)}</td><td><code>{entry.tool}</code></td><td>{entry.user}</td>
                    <td>{entry.ok ? "ok" : entry.error ?? "failed"}</td><td>{entry.latency_ms} ms</td><td><code>{entry.trace_id.slice(0, 8)}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
    </article>
  );
}

export function McpConnections() {
  const [items, setItems] = useState<Connection[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", url: "", type: "none", header: "X-API-Key", secret: "", clientId: "", clientSecret: "" });

  const load = useCallback(async () => {
    try {
      setItems((await send("/api/mcp/connections", "GET")).connections);
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The connections could not be loaded.");
    }
  }, []);
  useEffect(() => {
    queueMicrotask(() => void load());
  }, [load]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await send("/api/mcp/connections", "POST", {
        name: form.name, url: form.url,
        auth: form.type === "none" ? { type: "none" }
          : form.type === "oauth" ? { type: "oauth", client_id: form.clientId || null, client_secret: form.clientSecret || null }
          : { type: form.type, header: form.type === "header" ? form.header : null, secret: form.secret },
      });
      setForm({ name: "", url: "", type: "none", header: "X-API-Key", secret: "", clientId: "", clientSecret: "" });
      setAdding(false);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The server could not be added.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ac-card mc" aria-label="External MCP servers">
      <header className="mc__head">
        <div>
          <h3><Plug size={15} aria-hidden="true" /> External MCP servers</h3>
          <p className="qc-muted">
            Servers this platform connects to as an MCP client (Streamable HTTP). A connection shows as connected only after
            a real initialize and tools/list. Tools run only once allowed; arguments are checked against each tool&apos;s schema. Allowed tools can also be used from chat: name the server or the tool in a question (one call per question; the output is shown as external).
          </p>
        </div>
        <button type="button" className="qc-primary-button" onClick={() => setAdding(!adding)}><Plus size={14} /> Add connection</button>
      </header>

      {adding && (
        <form className="mc-form" onSubmit={(event) => void add(event)}>
          <label>Name<input required maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label>Server URL<input required type="url" placeholder="https://example.com/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} /></label>
          <label>Authentication
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="header">API key header</option>
              <option value="oauth">OAuth 2.1 sign-in</option>
            </select>
          </label>
          {form.type === "header" && (
            <label>Header name<input required pattern="[A-Za-z0-9-]{1,64}" value={form.header} onChange={(e) => setForm({ ...form, header: e.target.value })} /></label>
          )}
          {form.type === "oauth" && (
            <>
              <label>Client id (optional)<input maxLength={300} placeholder="Leave empty to register automatically" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} /></label>
              <label>Client secret (optional)<input type="password" autoComplete="off" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} /></label>
            </>
          )}
          {form.type !== "none" && form.type !== "oauth" && (
            <label>{form.type === "bearer" ? "Token" : "Key"}<input required type="password" autoComplete="off" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} /></label>
          )}
          <p className="qc-muted mc-form__note">The secret is stored encrypted on the server and never shown again. For OAuth 2.1, add the server, then press Sign in on its card: you approve access on the server&apos;s own page (PKCE), and tokens are stored encrypted and refreshed automatically.</p>
          <div className="mc-actions">
            <button type="button" className="qc-ghost-button" onClick={() => setAdding(false)}>Cancel</button>
            <button type="submit" className="qc-primary-button" disabled={busy}>{busy ? "Connecting…" : "Add and test"}</button>
          </div>
        </form>
      )}

      {error && <p className="qc-upload__error" role="alert">{error}</p>}
      {items === null ? <p className="qc-muted">Loading…</p> : items.length === 0 ? (
        <p className="qc-muted">No external servers yet.</p>
      ) : (
        <div className="mc-list">{items.map((c) => <ConnectionCard key={c.id} connection={c} onChange={() => void load()} />)}</div>
      )}
    </section>
  );
}
