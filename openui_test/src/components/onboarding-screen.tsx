"use client";

import { ArrowRight, Lock } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { useSystemThemeMode } from "@openuidev/react-ui";

import { PasswordField } from "@/components/auth-screen";
import { clearLocalPreferences, errorMessage } from "@/lib/api";
import { useLocalStorage } from "@/lib/use-browser";

/**
 * One-time links an administrator shares directly with a person:
 *   /invite#<token>          create your account (your own email + password)
 *   /reset-password#<token>  choose a new password
 * The token sits in the URL fragment, so it never reaches a server log; it is
 * sent once in a POST body and then removed from the address bar.
 */

export type OnboardingKind = "invite" | "reset";

const MIN_PASSWORD = 10;
const ROLE_LABEL: Record<string, string> = { admin: "Administrator", manager: "Manager", analyst: "Analyst" };

type InviteInfo = { name: string; role: string; expires_at: string };
type ResetInfo = { email: string; expires_at: string };

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function OnboardingScreen({ kind }: { kind: OnboardingKind }) {
  const ids = useId();
  const systemMode = useSystemThemeMode();
  const [savedTheme] = useLocalStorage("queryable-chat-theme");
  const theme = savedTheme === "dark" || savedTheme === "light" ? savedTheme : systemMode;

  // Read once on mount (this screen only renders in the browser, see ClientOnly).
  const [token] = useState(() => (typeof window === "undefined" ? "" : window.location.hash.replace(/^#/, "").trim()));
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [reset, setReset] = useState<ResetInfo | null>(null);
  const [linkError, setLinkError] = useState(() =>
    token ? "" : "This link is incomplete. Ask your administrator for a new one.");
  const [checking, setChecking] = useState(Boolean(token));

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    // Keep the token out of the address bar, history and screenshots.
    window.history.replaceState(null, "", window.location.pathname);
    if (!token) return;
    const value = token;
    const path = kind === "invite" ? "/api/auth/onboarding/invite" : "/api/auth/onboarding/reset";
    post(path, { token: value })
      .then(async (response) => {
        if (!response.ok) {
          setLinkError(await errorMessage(response, "This link is invalid, used or expired. Ask your administrator for a new one."));
          return;
        }
        const data = await response.json();
        if (kind === "invite") {
          setInvite(data as InviteInfo);
          setName((data as InviteInfo).name);
        } else {
          setReset(data as ResetInfo);
        }
      })
      .catch(() => setLinkError("The server is unreachable right now. Please try again in a minute."))
      .finally(() => setChecking(false));
  }, [kind, token]);

  const validate = (): string => {
    if (kind === "invite" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return "Enter a valid email address.";
    if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters for your password.`;
    if (password !== confirm) return "The two passwords don't match.";
    return "";
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    setSubmitting(true);
    try {
      const response = kind === "invite"
        ? await post("/api/auth/onboarding/accept", { token, email: email.trim().toLowerCase(), password, name: name.trim() })
        : await post("/api/auth/onboarding/reset", { token, password });
      if (!response.ok) {
        setError(await errorMessage(response, kind === "invite" ? "Could not create your account." : "Could not set your password."));
        return;
      }
      clearLocalPreferences();
      if (kind === "invite") {
        const result = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
        // With emailed sign-in codes the first sign-in still needs the code:
        // the sign-in page sends it and asks for it. Otherwise open the app.
        window.location.assign(result.twoFactorRedirect ? "/login?verify=email" : "/");
        return;
      }
      setDone(true);
    } catch {
      setError("The server is unreachable right now. Please try again in a minute.");
    } finally {
      setSubmitting(false);
    }
  };

  const title = kind === "invite" ? "Set up your account" : "Choose a new password";
  const ready = kind === "invite" ? Boolean(invite) : Boolean(reset);

  return (
    <main className="qc-app auth auth-pro auth-x" data-theme={theme}>
      <div className="auth-x__backdrop" aria-hidden="true"><span className="auth-x__grid" /></div>
      <div className="auth-pro__column">
        <a className="auth-pro__brand" href="/login">
          <img src={theme === "dark" ? "/queryable-logo-dark.svg" : "/queryable-logo-light.svg"} alt="" width={36} height={36} />
          <span>Queryable <span className="auth-brand__accent">Chatbot</span></span>
        </a>

        <section className="auth-pro__card auth-x__card" aria-labelledby={`${ids}-title`}>
          <h1 id={`${ids}-title`} className="auth-pro__title">{done ? "Password updated" : title}</h1>

          {checking && <p className="auth-pro__subtitle" role="status">Checking your link…</p>}

          {!checking && linkError && (
            <>
              <p className="auth-pro__alert auth-pro__alert--error" role="alert">{linkError}</p>
              <p className="auth-pro__help"><a href="/login">Go to sign-in</a></p>
            </>
          )}

          {done && (
            <>
              <p className="auth-pro__subtitle">Your new password is saved and your other sessions were signed out.</p>
              <div className="auth-pro__form">
                <a className="auth-pro__submit" href="/login">Sign in <ArrowRight size={16} /></a>
              </div>
            </>
          )}

          {!checking && !linkError && ready && !done && (
            <>
              <p className="auth-pro__subtitle">
                {kind === "invite" && invite
                  ? <>You were invited as <b>{ROLE_LABEL[invite.role] ?? invite.role}</b>. Enter your email address and choose a password only you know.</>
                  : <>Set a new password for <b>{reset?.email}</b>.</>}
              </p>
              {error && <p className="auth-pro__alert auth-pro__alert--error" role="alert">{error}</p>}
              <form className="auth-pro__form" onSubmit={submit} noValidate>
                {kind === "invite" && (
                  <>
                    <div className="auth-field">
                      <label className="auth-label" htmlFor={`${ids}-name`}>Full name</label>
                      <input id={`${ids}-name`} className="auth-input" autoComplete="name" maxLength={80}
                        value={name} onChange={(event) => setName(event.target.value)} />
                    </div>
                    <div className="auth-field">
                      <label className="auth-label" htmlFor={`${ids}-email`}>Work email</label>
                      <input id={`${ids}-email`} className="auth-input" type="email" autoComplete="email" autoCapitalize="none"
                        spellCheck={false} autoFocus required placeholder="name@company.com"
                        value={email} onChange={(event) => setEmail(event.target.value)} />
                    </div>
                  </>
                )}
                <PasswordField id={`${ids}-password`} label="Password" value={password} onChange={setPassword}
                  autoComplete="new-password" hint={`At least ${MIN_PASSWORD} characters.`} />
                <PasswordField id={`${ids}-confirm`} label="Confirm password" value={confirm} onChange={setConfirm}
                  autoComplete="new-password" />
                <button className="auth-pro__submit" type="submit" disabled={submitting || !password || !confirm || (kind === "invite" && !email)}>
                  {submitting ? "Saving…" : kind === "invite" ? "Create account" : "Save password"}
                  {!submitting && <ArrowRight size={16} />}
                </button>
              </form>
            </>
          )}
        </section>

        <footer className="auth-pro__footer">
          <Lock size={12} aria-hidden="true" />
          <span>This link works once. Never share your password with anyone.</span>
        </footer>
      </div>
    </main>
  );
}
