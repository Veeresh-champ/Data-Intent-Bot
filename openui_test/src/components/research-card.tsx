"use client";

import { defineArtifactRenderer } from "@openuidev/react-ui";
import { ExternalLink, Globe, Maximize2, ShieldAlert, TriangleAlert } from "lucide-react";

import { parseJSON } from "@/lib/geo";

/**
 * The external web research lane (backend/web_research.py), rendered as its
 * own clearly labelled section. Nothing in it is internal company data: every
 * finding cites its sources, and findings whose numbers were not found in the
 * cited sources were removed on the server.
 */

type Source = { id: number; title: string; url: string; domain: string; snippet: string; published?: string | null; read?: boolean };
type Finding = { text: string; sources: number[] };
export type ResearchPayload = {
  section?: "external" | "hybrid";
  findings: Finding[];
  sources: Source[];
  gaps?: string;
  removed?: { text: string; reason: string }[];
  provider?: string;
  method?: string;
  retrieved_at?: string;
  disclaimer?: string;
  error?: string;
  blocked?: boolean;
};

function safeHref(url: string) {
  return /^https?:\/\//i.test(url) ? url : undefined;
}

function Citation({ id, source }: { id: number; source?: Source }) {
  if (!source) return null;
  return (
    <a className="qr-cite" href={safeHref(source.url)} target="_blank" rel="noopener noreferrer nofollow"
       title={`${source.title} · ${source.domain}`}>
      {id}
    </a>
  );
}

export function ResearchSection({ data, full = false }: { data: ResearchPayload; full?: boolean }) {
  const byId = new Map(data.sources.map((s) => [s.id, s]));
  return (
    <section className="qr-card" aria-label="External research">
      <header className="qr-card__head">
        <span className="qr-badge qr-badge--external"><Globe size={13} /> External research</span>
        <span className="qr-muted">Not internal company data{data.section === "hybrid" ? " · shown separately from your data" : ""}</span>
      </header>
      {data.error ? (
        <p className="qr-error">
          {data.blocked ? <ShieldAlert size={14} /> : <TriangleAlert size={14} />} {data.error}
        </p>
      ) : (
        <>
          {data.findings.length === 0 ? (
            <p className="qr-muted">The sources found did not support a cited answer, so nothing is stated.</p>
          ) : (
            <ul className="qr-findings">
              {data.findings.map((f, i) => (
                <li key={i}>
                  {f.text} {f.sources.map((id) => <Citation key={id} id={id} source={byId.get(id)} />)}
                </li>
              ))}
            </ul>
          )}
          {data.gaps && <p className="qr-gaps"><strong>Not covered by the sources:</strong> {data.gaps}</p>}
          <ol className="qr-sources">
            {(full ? data.sources : data.sources.slice(0, 4)).map((s) => (
              <li key={s.id} value={s.id}>
                <a href={safeHref(s.url)} target="_blank" rel="noopener noreferrer nofollow">
                  {s.title || s.domain} <ExternalLink size={11} />
                </a>
                <span className="qr-muted"> · {s.domain}{s.published ? ` · ${s.published}` : ""}</span>
                {full && s.snippet && <p className="qr-snippet">{s.snippet}</p>}
              </li>
            ))}
          </ol>
          {full && (data.removed?.length ?? 0) > 0 && (
            <details className="qr-removed">
              <summary>{data.removed!.length} unsupported statement(s) removed by the guardrail</summary>
              <ul>{data.removed!.map((r, i) => <li key={i}><s>{r.text}</s> <span className="qr-muted">— {r.reason}</span></li>)}</ul>
            </details>
          )}
          <p className="qr-foot qr-muted">
            {data.disclaimer} {data.provider ? `Source search: ${data.provider}.` : ""}{" "}
            {data.retrieved_at ? `Retrieved ${new Date(data.retrieved_at).toLocaleString()}.` : ""}
          </p>
        </>
      )}
    </section>
  );
}

export const webResearchRenderer = defineArtifactRenderer<{ data: ResearchPayload | null }>({
  type: "qc_web_research",
  toolName: "web_research",
  parser: ({ response }) => {
    const data = parseJSON<ResearchPayload>(response);
    return {
      props: { data },
      meta: data && !data.error
        ? { id: `research-${data.retrieved_at ?? ""}-${data.sources.length}`, version: 1, heading: "External research" }
        : null,
    };
  },
  preview: ({ data }, controls) =>
    data ? (
      <div className="qr-wrap">
        <ResearchSection data={data} />
        {!data.error && (
          <button type="button" className="qc-ghost-button" onClick={controls.open}>
            <Maximize2 size={13} /> All sources
          </button>
        )}
      </div>
    ) : (
      <div className="qc-geo-card qc-geo-card--loading"><Globe size={16} /> Researching the web…</div>
    ),
  actual: ({ data }) => (data ? <div className="qc-geo-panel"><ResearchSection data={data} full /></div> : null),
  label: "Web research",
  icon: <Globe size={16} />,
});
