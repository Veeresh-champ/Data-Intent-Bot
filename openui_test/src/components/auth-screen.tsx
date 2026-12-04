"use client";

import { ArrowRight, Eye, EyeOff, Lock, Moon, Sun } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useSystemThemeMode } from "@openuidev/react-ui";

import { clearLocalPreferences, errorMessage, fetchAuthConfig, type AuthProvider } from "@/lib/api";
import { useLocalStorage } from "@/lib/use-browser";

/**
 * Sign-in page.
 *
 * With Better Auth (production): "Continue with Google / Microsoft" single
 * sign-on (shown only for providers configured on the auth service) and email
 * + password. Both only admit people who already have an account; accounts
 * come from invite links an administrator shares. There is no public sign-up.
 *
 * With the built-in login (development): username + password, and an
 * optional "Create account" tab when ALLOW_SIGNUP is on.
 */

export type AuthMode = "signin" | "signup";
type SsoProvider = "google" | "microsoft";

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

const BACKEND_DOWN_LOCAL =
  "The backend isn't running. Start it with start.ps1 (or: uvicorn backend.main:app --reload) and refresh.";
const BACKEND_DOWN_HOSTED = "The service is unreachable right now. Please wait a minute and refresh this page.";
const BACKEND_WAKING = "Starting the service. This can take up to a minute after a quiet period…";
const MONGO_DOWN_LOCAL =
  "MongoDB isn't running, so sign-in can't work yet. Run scripts\\start-mongodb.ps1, then refresh this page.";
const MONGO_DOWN_HOSTED = "The database is unreachable right now. Please try again in a few minutes.";

/* A sleeping hosted backend needs ~30–60 s to start, so retry before giving up. */
const HEALTH_RETRY_MS = 4_000;
const HEALTH_MAX_WAIT_MS = 90_000;

/* Messages for errors returned to /login?error=... after single sign-on. */
const SSO_ERRORS: Record<string, string> = {
  signup_disabled: "There is no account for that email address. Ask your administrator for an invite link.",
  "signup disabled": "There is no account for that email address. Ask your administrator for an invite link.",
  unable_to_link_account:
    "That account's email address isn't verified by the provider, so it can't be used here. Sign in with your password instead.",
  email_does_not_match: "The provider returned a different email address than your account's.",
  account_already_linked_to_different_user: "That sign-in is already connected to another account.",
  email_not_found: "The provider didn't share an email address. Sign in with your password instead.",
  email_not_verified: "Your email address isn't verified with that provider.",
  banned: "This account is disabled. Contact your administrator.",
  access_denied: "Sign-in was cancelled.",
};

function isLocalHost(): boolean {
  if (typeof window === "undefined") return false;
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname);
}

function backendDownMessage(): string {
  return isLocalHost() ? BACKEND_DOWN_LOCAL : BACKEND_DOWN_HOSTED;
}

function mongoDownMessage(): string {
  return isLocalHost() ? MONGO_DOWN_LOCAL : MONGO_DOWN_HOSTED;
}

function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

function MicrosoftLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

const SSO_LABELS: Record<SsoProvider, { label: string; logo: React.ReactNode }> = {
  google: { label: "Continue with Google", logo: <GoogleLogo /> },
  microsoft: { label: "Continue with Microsoft", logo: <MicrosoftLogo /> },
};

export function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  hint,
  aside,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  hint?: string;
  aside?: React.ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="auth-field">
      <div className="auth-label-row">
        <label className="auth-label" htmlFor={id}>{label}</label>
        {aside}
      </div>
      <div className="auth-password">
        <input
          id={id}
          className="auth-input"
          type={visible ? "text" : "password"}
          autoComplete={autoComplete}
          required
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby={hint ? `${id}-hint` : undefined}
        />
        <button
          type="button"
          className="auth-reveal"
          onClick={() => setVisible((current) => !current)}
          aria-label={visible ? "Hide password" : "Show password"}
        >
          {visible ? <EyeOff size={17} /> : <Eye size={17} />}
        </button>
      </div>
      {hint && <p id={`${id}-hint`} className="auth-hint">{hint}</p>}
    </div>
  );
}

export function AuthScreen({ initialMode }: { initialMode: AuthMode }) {
  const params = useSearchParams();
  const ids = useId();
  const systemMode = useSystemThemeMode();
  const [savedTheme, setSavedTheme] = useLocalStorage("queryable-chat-theme");
  const theme = savedTheme === "dark" || savedTheme === "light" ? savedTheme : systemMode;

  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [signupEnabled, setSignupEnabled] = useState(false);
  const [provider, setProvider] = useState<AuthProvider | null>(null);
  const [ssoProviders, setSsoProviders] = useState<SsoProvider[]>([]);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState(() => {
    const code = params.get("error");
    return code ? SSO_ERRORS[code] ?? "Single sign-on didn't complete. Please try again." : "";
  });
  const [submitting, setSubmitting] = useState(false);
  const [redirecting, setRedirecting] = useState<SsoProvider | null>(null);
  const [serviceIssue, setServiceIssue] = useState("");
  const [forgot, setForgot] = useState(false);

  const expired = params.get("expired") === "1";
  const isSignup = mode === "signup" && signupEnabled;
  const usesEmail = provider === "better_auth";

  useEffect(() => {
    // Drop ?error= / ?expired= from the address bar once read.
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);

    fetchAuthConfig()
      .then((config) => {
        setProvider(config.provider);
        setSignupEnabled(config.signup_enabled);
        if (!config.signup_enabled) setMode("signin");
        if (config.provider === "better_auth") {
          fetch("/api/auth/onboarding/providers", { cache: "no-store" })
            .then((response) => (response.ok ? response.json() : { providers: [] }))
            .then((data: { providers?: string[] }) =>
              setSsoProviders((data.providers ?? []).filter((p): p is SsoProvider => p === "google" || p === "microsoft")))
            .catch(() => setSsoProviders([]));
        }
      })
      .catch(() => setProvider("local"));

    // Say up front which service is down instead of failing on submit. A
    // hosted backend may be cold-starting, so keep retrying for a while.
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const checkHealth = async () => {
      try {
        const response = await fetch("/api/health", { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const health = (await response.json()) as { mongodb?: string };
        if (!cancelled) setServiceIssue(health.mongodb === "ok" ? "" : mongoDownMessage());
      } catch {
        if (cancelled) return;
        if (isLocalHost() || Date.now() - started >= HEALTH_MAX_WAIT_MS) {
          setServiceIssue(backendDownMessage());
          return;
        }
        setServiceIssue(BACKEND_WAKING);
        timer = setTimeout(checkHealth, HEALTH_RETRY_MS);
      }
    };
    void checkHealth();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError("");
    setPassword("");
    setConfirm("");
    window.history.replaceState(null, "", next === "signup" ? "/signup" : "/login");
  };

  const validate = (): string => {
    if (usesEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username.trim())) return "Enter a valid email address.";
    if (!isSignup) return "";
    if (!USERNAME_RE.test(username.trim().toLowerCase())) {
      return "Usernames are 3–32 characters: letters, numbers, dots, dashes or underscores.";
    }
    if (password.length < 8) return "Use at least 8 characters for your password.";
    if (password !== confirm) return "The two passwords don't match.";
    return "";
  };

  const signInWith = async (sso: SsoProvider) => {
    if (redirecting) return;
    setError("");
    setRedirecting(sso);
    try {
      const response = await fetch("/api/auth/sign-in/social", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: sso, callbackURL: "/", errorCallbackURL: "/login" }),
      });
      const body = (await response.json().catch(() => ({}))) as { url?: string; message?: string };
      if (!response.ok || !body.url) {
        setError(body.message ?? "Single sign-on is unavailable right now. Sign in with your password.");
        setRedirecting(null);
        return;
      }
      clearLocalPreferences();
      window.location.assign(body.url); // the provider's sign-in page
    } catch {
      setError(backendDownMessage());
      setRedirecting(null);
    }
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
      const url = usesEmail ? "/api/auth/sign-in/email" : isSignup ? "/api/auth/signup" : "/api/auth/login";
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(
          usesEmail
            ? { email: username.trim().toLowerCase(), password }
            : isSignup
              ? { username: username.trim(), password, display_name: name.trim() }
              : { username, password },
        ),
      });
      if (!response.ok) {
        // 503 carries the backend's own explanation (e.g. MongoDB down); any
        // other 5xx without one means the proxy couldn't reach the service.
        setError(
          await errorMessage(
            response,
            response.status >= 500
              ? backendDownMessage()
              : isSignup
                ? "Could not create your account."
                : usesEmail ? "Incorrect email or password." : "Incorrect username or password.",
          ),
        );
        if (response.status === 503) setServiceIssue("");
        return;
      }
      // A different person may have used this browser before.
      clearLocalPreferences();
      window.location.assign("/");
    } catch {
      setError(backendDownMessage());
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = isSignup ? Boolean(username && password && confirm) : Boolean(username && password);
  const nextTheme = theme === "dark" ? "light" : "dark";
  const showSso = usesEmail && ssoProviders.length > 0;

  return (
    <main className="qc-app auth auth-pro" data-theme={theme}>
      <button
        type="button"
        className="qc-icon-button auth-pro__theme"
        onClick={() => setSavedTheme(nextTheme)}
        aria-label={`Switch to ${nextTheme} mode`}
        title={`Switch to ${nextTheme} mode`}
      >
        {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
      </button>

      <div className="auth-pro__column">
        <a className="auth-pro__brand" href="/login">
          <img src={theme === "dark" ? "/queryable-logo-dark.svg" : "/queryable-logo-light.svg"} alt="" width={36} height={36} />
          <span>Queryable <span className="auth-brand__accent">Chatbot</span></span>
        </a>

        <section className="auth-pro__card" aria-labelledby={`${ids}-title`}>
          <h1 id={`${ids}-title`} className="auth-pro__title">{isSignup ? "Create your account" : "Sign in"}</h1>
          <p className="auth-pro__subtitle">
            {isSignup ? "Start asking questions about your data." : "to continue to Queryable Chatbot"}
          </p>

          {signupEnabled && (
            <div className="auth-tabs" role="tablist" aria-label="Account">
              <button type="button" role="tab" aria-selected={!isSignup} className="auth-tab" onClick={() => switchMode("signin")}>
                Sign in
              </button>
              <button type="button" role="tab" aria-selected={isSignup} className="auth-tab" onClick={() => switchMode("signup")}>
                Sign up
              </button>
            </div>
          )}

          {serviceIssue && !error && <p className="auth-pro__alert auth-pro__alert--warn" role="status">{serviceIssue}</p>}
          {expired && !error && !serviceIssue && !isSignup && (
            <p className="auth-pro__alert" role="status">Your session ended. Please sign in again.</p>
          )}
          {error && <p className="auth-pro__alert auth-pro__alert--error" role="alert">{error}</p>}
          {forgot && !error && (
            <p className="auth-pro__alert" role="status">
              Ask your administrator for a password link. It lets you choose a new password once, and signs out your other devices.
            </p>
          )}

          {showSso && (
            <>
              <div className="auth-pro__sso">
                {ssoProviders.map((sso) => (
                  <button
                    key={sso}
                    type="button"
                    className="auth-pro__sso-button"
                    onClick={() => void signInWith(sso)}
                    disabled={Boolean(redirecting)}
                  >
                    {SSO_LABELS[sso].logo}
                    <span>{redirecting === sso ? "Redirecting…" : SSO_LABELS[sso].label}</span>
                  </button>
                ))}
              </div>
              <div className="auth-pro__divider" role="separator"><span>or</span></div>
            </>
          )}

          <form className="auth-pro__form" onSubmit={submit} noValidate>
            {isSignup && (
              <div className="auth-field">
                <label className="auth-label" htmlFor={`${ids}-name`}>
                  Full name <span className="auth-optional">optional</span>
                </label>
                <input id={`${ids}-name`} className="auth-input" autoComplete="name" value={name}
                  onChange={(event) => setName(event.target.value)} />
              </div>
            )}

            <div className="auth-field">
              <label className="auth-label" htmlFor={`${ids}-username`}>
                {provider === null ? "Email or username" : usesEmail ? "Work email" : "Username"}
              </label>
              <input
                id={`${ids}-username`}
                className="auth-input"
                type={usesEmail ? "email" : "text"}
                inputMode={usesEmail ? "email" : undefined}
                autoComplete={usesEmail ? "email" : "username"}
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                required
                placeholder={usesEmail ? "name@company.com" : undefined}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>

            <PasswordField
              id={`${ids}-password`}
              label="Password"
              value={password}
              onChange={setPassword}
              autoComplete={isSignup ? "new-password" : "current-password"}
              hint={isSignup ? "At least 8 characters." : undefined}
              aside={!isSignup && usesEmail ? (
                <button type="button" className="auth-pro__hint-link" onClick={() => setForgot((value) => !value)} aria-expanded={forgot}>
                  Forgot password?
                </button>
              ) : undefined}
            />

            {isSignup && (
              <PasswordField id={`${ids}-confirm`} label="Confirm password" value={confirm} onChange={setConfirm}
                autoComplete="new-password" />
            )}

            <button className="auth-pro__submit" type="submit" disabled={submitting || !canSubmit}>
              {submitting ? (isSignup ? "Creating account…" : "Signing in…") : isSignup ? "Create account" : "Sign in"}
              {!submitting && <ArrowRight size={16} />}
            </button>
          </form>

          <p className="auth-pro__help">
            {!signupEnabled
              ? usesEmail
                ? "No account yet, or forgot your password? Ask your administrator for a one-time link."
                : "Need access? Ask your administrator for an account."
              : isSignup
                ? <>Already have an account? <button type="button" onClick={() => switchMode("signin")}>Sign in</button></>
                : <>Don&apos;t have an account? <button type="button" onClick={() => switchMode("signup")}>Sign up</button></>}
          </p>
        </section>

        <footer className="auth-pro__footer">
          <Lock size={12} aria-hidden="true" />
          <span>Encrypted connection · Your session expires automatically · Access by invitation only</span>
        </footer>
      </div>
    </main>
  );
}
