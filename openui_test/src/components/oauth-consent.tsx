"use client";

import { ArrowRight, CircleAlert, PlugZap, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";

import { Shell } from "@/components/auth-pages";
import { oauthNext, SCOPE_LABELS, signedOAuthQuery } from "@/lib/oauth";

/**
 * /oauth/consent: an MCP client (Claude, ChatGPT, Cursor, VS Code ...) asks to
 * use this person's data. The Better Auth service sends the person here with a
 * signed request after they signed in; nothing is granted until they approve.
 * What the client may do is what the person may do (their role, projects and
 * masking), read-only, through the MCP tools.
 */

type ClientInfo = { client_name?: string; client_uri?: string; logo_uri?: string };

function hostOf(uri: string | null | undefined): string {
  try {
    return uri ? new URL(uri).host : "";
  } catch {
    return "";
  }
}

export function OAuthConsentScreen() {
  const ids = useId();
  const [query] = useState(() => (typeof window === "undefined" ? null : signedOAuthQuery(window.location.search)));
  const [params] = useState(() => new URLSearchParams(typeof window === "undefined" ? "" : window.location.search));
  const [client, setClient] = useState<ClientInfo | null>(null);
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "invalid">(query ? "loading" : "invalid");
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState("");

  const clientId = params.get("client_id") ?? "";
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const redirectHost = hostOf(params.get("redirect_uri"));

  useEffect(() => {
    if (!query || !clientId) return;
    let live = true;
    Promise.all([
      fetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`, { credentials: "same-origin", cache: "no-store" }),
      fetch("/api/auth/get-session", { credentials: "same-origin", cache: "no-store" }),
    ])
      .then(async ([info, session]) => {
        if (!live) return;
        const who = (await session.json().catch(() => null)) as { user?: { email?: string } } | null;
        if (!who?.user) {
          // Signed out since the request started: sign in again, keeping the request.
          window.location.assign(`/login${window.location.search}`);
          return;
        }
        setEmail(who.user.email ?? "");
        if (!info.ok) {
          setState("invalid");
          return;
        }
        setClient((await info.json()) as ClientInfo);
        setState("ready");
      })
      .catch(() => { if (live) setError("The sign-in service is unreachable right now. Try again in a minute."); });
    return () => { live = false; };
  }, [query, clientId]);

  const decide = async (accept: boolean) => {
    if (busy || !query) return;
    setBusy(accept ? "allow" : "deny");
    setError("");
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: query }),
      });
      const next = response.ok ? await oauthNext(response) : null;
      if (!next) {
        setError("This request expired or was already answered. Start the connection again from your AI tool.");
        setBusy(null);
        return;
      }
      window.location.assign(next); // back to the client, with a code or "access_denied"
    } catch {
      setError("The sign-in service is unreachable right now. Try again in a minute.");
      setBusy(null);
    }
  };

  const name = client?.client_name?.trim() || "An application";

  return (
    <Shell titleId={`${ids}-title`} footer="Read-only access with your own permissions. Remove it at any time in Settings.">
      {state === "invalid" && (
        <>
          <span className="auth-x__badge auth-x__badge--warn"><CircleAlert size={14} aria-hidden="true" /> Request not valid</span>
          <h1 id={`${ids}-title`} className="auth-pro__title">This link can&apos;t be used</h1>
          <p className="auth-pro__subtitle">Start the connection again from your AI tool.</p>
          <div className="auth-pro__form">
            <Link className="auth-pro__submit" href="/">Open Queryable Chatbot <ArrowRight size={16} /></Link>
          </div>
        </>
      )}

      {state === "loading" && !error && (
        <>
          <h1 id={`${ids}-title`} className="auth-pro__title">Checking the request…</h1>
          <p className="auth-pro__subtitle" role="status">One moment.</p>
        </>
      )}

      {state === "ready" && (
        <>
          <span className="auth-x__badge"><PlugZap size={14} aria-hidden="true" /> Connection request</span>
          <h1 id={`${ids}-title`} className="auth-pro__title">Allow {name} to use your data?</h1>
          <p className="auth-pro__subtitle">
            {name} wants to connect to Queryable Chatbot as <strong>{email}</strong>
            {redirectHost ? <> and return to <strong>{redirectHost}</strong></> : null}.
          </p>
          <ul className="oauth-consent__list">
            <li><ShieldCheck size={14} aria-hidden="true" /> List your datasets, read their structure and ask questions about them (read-only)</li>
            <li><ShieldCheck size={14} aria-hidden="true" /> Only what you can see yourself: your role, projects and data masking apply</li>
            {scopes.filter((scope) => SCOPE_LABELS[scope]).map((scope) => (
              <li key={scope}><ShieldCheck size={14} aria-hidden="true" /> {SCOPE_LABELS[scope]}</li>
            ))}
          </ul>
          <p className="auth-pro__subtitle">It cannot change or delete anything, and every question it asks is logged under your name.</p>
        </>
      )}

      {error && <p className="auth-pro__alert auth-pro__alert--error" role="alert">{error}</p>}

      {state === "ready" && (
        <div className="auth-pro__form oauth-consent__actions">
          <button type="button" className="auth-pro__submit" onClick={() => void decide(true)} disabled={Boolean(busy)}>
            {busy === "allow" ? "Connecting…" : <>Allow <ArrowRight size={16} /></>}
          </button>
          <button type="button" className="auth-pro__sso-button" onClick={() => void decide(false)} disabled={Boolean(busy)}>
            {busy === "deny" ? "Cancelling…" : "Deny"}
          </button>
        </div>
      )}
    </Shell>
  );
}
