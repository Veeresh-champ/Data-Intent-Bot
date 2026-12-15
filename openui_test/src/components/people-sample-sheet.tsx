"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { portalTarget } from "@/lib/portal";
import { AlertTriangle, Building2, ExternalLink, Info, Loader2, MapPin, RotateCcw, UserRoundSearch, X } from "lucide-react";

import {
  CRITERIA_LABELS,
  criteriaFromQuery,
  hasSearchableCriteria,
  type CriteriaChip,
  type PeopleCriteria,
} from "@/lib/people-criteria";

/**
 * "Sheet with Scrollable Content" for the five-person external sample.
 *
 * The criteria come from the answer's own query (lib/people-criteria.ts); the
 * person can only remove them, never retype them. The search runs in the
 * Cloudflare Worker (people-sample.mjs, POST /api/people-sample), which holds
 * the treg token, asks the provider for exactly five people and records the
 * call. Nothing here is invented: an empty or failed search says so.
 */

export type SamplePerson = {
  id: string | null;
  name: string | null;
  title: string | null;
  seniority: string | null;
  department: string | null;
  company: string | null;
  company_domain: string | null;
  country: string | null;
  location: string | null;
  linkedin_url: string | null;
};

/** GET /api/people-sample/status: is treg configured, and what the catalog lists for the endpoint. */
type SampleStatus = {
  configured: boolean;
  message: string | null;
  endpoint: { id: string; estimate_usd: number | null; price_note: string | null } | null;
  max_cost_usd: number;
  price_ok: boolean;
  catalog_error: string | null;
};

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; people: SamplePerson[]; notice?: string; notApplied: { field: string; value: string }[] }
  | { kind: "error"; message: string; retryable: boolean };

const ERROR_FALLBACK = "The sample could not be loaded. Try again in a moment.";

function criteriaOf(chips: CriteriaChip[]): PeopleCriteria {
  const out: PeopleCriteria = {};
  for (const chip of chips) (out[chip.field] ??= []).push(chip.value);
  return out;
}

async function requestSample(criteria: PeopleCriteria, idempotencyKey: string): Promise<State> {
  let response: Response;
  try {
    response = await fetch("/api/people-sample", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ criteria, idempotency_key: idempotencyKey }),
    });
  } catch {
    return { kind: "error", message: "The site could not be reached. Check your connection and try again.", retryable: true };
  }
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; people?: SamplePerson[]; notice?: string; not_applied?: { field: string; value: string }[]; error?: { code?: string; message?: string } }
    | null;
  if (response.ok && body?.ok) {
    return { kind: "done", people: (body.people ?? []).slice(0, 5), notice: body.notice, notApplied: body.not_applied ?? [] };
  }
  if (response.status === 404) {
    return { kind: "error", message: "People samples run on the deployed site (its Cloudflare Worker), not in this local preview.", retryable: false };
  }
  if (response.status === 401) return { kind: "error", message: "Your session has expired. Sign in again.", retryable: false };
  const retryable = [202, 409, 502, 503, 504].includes(response.status);
  return { kind: "error", message: body?.error?.message || ERROR_FALLBACK, retryable };
}

function PersonCard({ person }: { person: SamplePerson }) {
  const role = [person.title, person.department && person.department !== person.title ? person.department : null]
    .filter(Boolean).join(" · ");
  return (
    <li className="qs-person">
      <span className="qs-person__avatar" aria-hidden="true">{(person.name ?? "?").slice(0, 1).toUpperCase()}</span>
      <div className="qs-person__body">
        <strong>{person.name ?? <em className="qs-muted">Name not provided</em>}</strong>
        {role && <span>{role}</span>}
        <dl className="qs-person__facts">
          {person.company && (
            <div>
              <dt><Building2 size={13} aria-label="Company" /></dt>
              <dd>{person.company}{person.company_domain ? <span className="qs-muted"> · {person.company_domain}</span> : null}</dd>
            </div>
          )}
          {(person.location || person.country) && (
            <div>
              <dt><MapPin size={13} aria-label="Location" /></dt>
              <dd>{person.location ?? person.country}{person.location && person.country && !person.location.includes(person.country) ? `, ${person.country}` : ""}</dd>
            </div>
          )}
        </dl>
        {person.seniority && <span className="qs-tag">{person.seniority}</span>}
      </div>
      {person.linkedin_url && (
        <a className="qs-person__link" href={person.linkedin_url} target="_blank" rel="noopener noreferrer" aria-label={`LinkedIn profile of ${person.name ?? "this person"} (new tab)`}>
          <ExternalLink size={14} />
        </a>
      )}
    </li>
  );
}

export function PeopleSampleSheet({
  query,
  source,
  onClose,
}: {
  query: Parameters<typeof criteriaFromQuery>[0];
  /** Dataset the criteria came from, for the header. */
  source?: string;
  onClose: () => void;
}) {
  const derived = useMemo(() => criteriaFromQuery(query).chips, [query]);
  const [chips, setChips] = useState<CriteriaChip[]>(derived);
  const [state, setState] = useState<State>({ kind: "idle" });
  // One key per search: a retry of the same search is replayed by treg, not charged again.
  const keyRef = useRef<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const criteria = useMemo(() => criteriaOf(chips), [chips]);
  const searchable = hasSearchableCriteria(criteria);
  const [status, setStatus] = useState<SampleStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/people-sample/status", { credentials: "same-origin" })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => { if (!cancelled && body) setStatus(body as SampleStatus); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const notConfigured = status !== null && !status.configured;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, [onClose]);

  const run = async () => {
    keyRef.current ??= crypto.randomUUID();
    setState({ kind: "loading" });
    const next = await requestSample(criteria, keyRef.current);
    if (next.kind === "done") keyRef.current = null;
    setState(next);
  };

  const remove = (chip: CriteriaChip) => {
    keyRef.current = null;
    setState({ kind: "idle" });
    setChips((prev) => prev.filter((c) => c !== chip));
  };

  const loading = state.kind === "loading";

  return createPortal(
    <div className="qs-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="qs-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="qs-sheet__head">
          <span className="qs-sheet__icon" aria-hidden="true"><UserRoundSearch size={18} /></span>
          <div>
            <h2 id={titleId}>Five-person sample</h2>
            <p>People outside your data who match this answer{source ? ` from ${source}` : ""}.</p>
          </div>
          <button ref={closeRef} type="button" className="qs-icon" onClick={onClose} aria-label="Close the sample panel">
            <X size={16} />
          </button>
        </header>

        <div className="qs-sheet__body">
          <section aria-label="Search criteria">
            <h3 className="qs-label">Criteria from your question</h3>
            {chips.length ? (
              <ul className="qs-chips">
                {chips.map((chip) => (
                  <li key={`${chip.field}:${chip.value}`} className="qs-chip" data-unsupported={chip.field === "industry" || undefined}>
                    <span>{CRITERIA_LABELS[chip.field]}: <strong>{chip.value}</strong></span>
                    <button type="button" onClick={() => remove(chip)} disabled={loading} aria-label={`Remove ${CRITERIA_LABELS[chip.field]} ${chip.value}`}>
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="qs-muted">This answer has no filters the people search can use.</p>
            )}
            {chips.some((chip) => chip.field === "industry") && (
              <p className="qs-hint"><Info size={13} aria-hidden="true" /> Industry is shown for context only: the people search has no industry filter, so it is not applied.</p>
            )}
            {!searchable && (
              <p className="qs-hint" role="note">
                <Info size={13} aria-hidden="true" /> A sample needs at least one of: job title, seniority, department, country,
                company size or company domain. Ask a question that filters on one of these first.
              </p>
            )}
          </section>

          {notConfigured && (
            <p className="qs-error" role="status" data-kind="setup">
              <Info size={15} aria-hidden="true" /> {status?.message}
            </p>
          )}

          {state.kind === "idle" && searchable && !notConfigured && (
            <p className="qs-cost">
              Runs one paid search for exactly five people with the criteria above
              {status?.endpoint?.estimate_usd != null ? ` (listed at about $${status.endpoint.estimate_usd.toFixed(3)} in the treg catalog)` : ""}.
              Results come from the provider as they are; nothing is filled in.
            </p>
          )}

          {loading && (
            <ul className="qs-people" aria-busy="true" aria-label="Loading people">
              {[0, 1, 2, 3, 4].map((i) => <li key={i} className="qs-person qs-person--skeleton" />)}
            </ul>
          )}

          {state.kind === "error" && (
            <p className="qs-error" role="alert"><AlertTriangle size={15} aria-hidden="true" /> {state.message}</p>
          )}

          {state.kind === "done" && (
            state.people.length ? (
              <>
                <h3 className="qs-label">{state.people.length} {state.people.length === 1 ? "person" : "people"} found</h3>
                <ul className="qs-people">
                  {state.people.map((person, index) => <PersonCard key={person.id ?? index} person={person} />)}
                </ul>
              </>
            ) : (
              <p className="qs-empty" role="status">{state.notice ?? "No people match these criteria. Remove a criterion and try again."}</p>
            )
          )}
        </div>

        <footer className="qs-sheet__foot">
          <button type="button" className="qs-secondary" onClick={onClose}>Close</button>
          <button type="button" className="qs-primary" onClick={() => void run()} disabled={!searchable || loading || notConfigured || (state.kind === "error" && !state.retryable)}>
            {loading ? <Loader2 size={15} className="qs-spin" aria-hidden="true" /> : state.kind === "idle" ? <UserRoundSearch size={15} aria-hidden="true" /> : <RotateCcw size={15} aria-hidden="true" />}
            {loading ? "Searching…" : state.kind === "idle" ? "Find 5 people" : state.kind === "error" ? "Try again" : "Search again"}
          </button>
        </footer>
      </aside>
    </div>,
    portalTarget(),
  );
}
