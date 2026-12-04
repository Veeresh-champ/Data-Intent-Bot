"use client";

import { ArrowLeft, ArrowRight, Eye, EyeOff, Fingerprint, KeyRound, Lock, Moon, ShieldCheck, Sun } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useSystemThemeMode } from "@openuidev/react-ui";

import { clearLocalPreferences, errorMessage, fetchAuthConfig, type AuthProvider } from "@/lib/api";
import { useLocalStorage } from "@/lib/use-browser";

/**
 * Sign-in page.
 *
 * With Better Auth (production):
 *  - "Continue with Google / Microsoft" (only providers configured on the auth service)
 *  - "Sign in with a passkey" (fingerprint, face or device PIN)
 *  - email + password, then an authenticator-app code when the person turned MFA on
 *  - "Create account" when the auth service runs with SELF_SIGNUP=true; otherwise
 *    accounts come from invite links an administrator shares.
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
  signup_disabled: "There is no account for that email address yet.",
  "signup disabled": "There is no account for that email address yet.",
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
  const [selfSignup, setSelfSignup] = useState(false);
  // Second step after a correct password when the person turned MFA on.
  const [mfa, setMfa] = useState(false);
  const [code, setCode] = useState("");
  const [useBackup, setUseBackup] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState(false);

  const expired = params.get("expired") === "1";
  const usesEmail = provider === "better_auth";
  const canSignUp = usesEmail ? selfSignup : signupEnabled;
  const isSignup = mode === "signup" && canSignUp;

  useEffect(() => {
    // Drop ?error= / ?expired= from the address bar once read.
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);

    fetchAuthConfig()
      .then((config) => {
        setProvider(config.provider);
        setSignupEnabled(config.signup_enabled);
        if (config.provider === "better_auth") {
          fetch("/api/auth/onboarding/providers", { cache: "no-store" })
            .then((response) => (response.ok ? response.json() : { providers: [] }))
            .then((data: { providers?: string[]; self_signup?: boolean }) => {
              setSsoProviders((data.providers ?? []).filter((p): p is SsoProvider => p === "google" || p === "microsoft"));
              setSelfSignup(Boolean(data.self_signup));
              if (!data.self_signup) setMode("signin");
            })
            .catch(() => setSsoProviders([]));
        } else if (!config.signup_enabled) {
          setMode("signin");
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
    import("@simplewebauthn/browser")
      .then(({ browserSupportsWebAuthn }) => setPasskeySupported(browserSupportsWebAuthn()))
      .catch(() => setPasskeySupported(false));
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
    if (usesEmail) {
      if (password.length < 10) return "Use at least 10 characters for your password.";
      if (password !== confirm) return "The two passwords don't match.";
      return "";
    }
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
      const email = username.trim().toLowerCase();
      const url = usesEmail
        ? isSignup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"
        : isSignup ? "/api/auth/signup" : "/api/auth/login";
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(
          usesEmail
            ? isSignup
              ? { email, password, name: name.trim() || email.split("@")[0] }
              : { email, password }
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
      const result = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
      if (result.twoFactorRedirect) {
        // Password was right; MFA is on, so ask for the authenticator code.
        setPassword("");
        setMfa(true);
        return;
      }
      finish();
    } catch {
      setError(backendDownMessage());
    } finally {
      setSubmitting(false);
    }
  };

  const finish = () => {
    // A different person may have used this browser before.
    clearLocalPreferences();
    window.location.assign("/");
  };

  const verifyCode = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const value = useBackup ? code.trim() : code.replace(/\s+/g, "");
    if (!useBackup && !/^\d{6}$/.test(value)) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setError("");
    setSubmitting(true);
    try {
      const response = await fetch(useBackup ? "/api/auth/two-factor/verify-backup-code" : "/api/auth/two-factor/verify-totp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code: value }),
      });
      if (!response.ok) {
        setCode("");
        const message = await errorMessage(response, useBackup ? "That backup code isn't valid." : "That code isn't valid. Check the time on your phone and try again.");
        if (/cookie|expired|too many/i.test(message)) {
          // The 10-minute sign-in challenge ran out: start again with the password.
          setMfa(false);
          setError("That sign-in attempt expired. Enter your password again.");
        } else {
          setError(message);
        }
        return;
      }
      finish();
    } catch {
      setError(backendDownMessage());
    } finally {
      setSubmitting(false);
    }
  };

  const signInWithPasskey = async () => {
    if (passkeyBusy) return;
    setError("");
    setPasskeyBusy(true);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const options = await fetch("/api/auth/passkey/generate-authenticate-options", { credentials: "same-origin", cache: "no-store" });
      if (!options.ok) throw new Error(await errorMessage(options, "Passkey sign-in is unavailable right now."));
      const assertion = await startAuthentication({ optionsJSON: await options.json() });
      const response = await fetch("/api/auth/passkey/verify-authentication", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ response: assertion }),
      });
      if (!response.ok) throw new Error(await errorMessage(response, "That passkey isn't registered for an account here."));
      finish();
    } catch (problem) {
      const name = (problem as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "AbortError") setError("Passkey sign-in was cancelled.");
      else setError(problem instanceof Error ? problem.message : "Passkey sign-in failed.");
    } finally {
      setPasskeyBusy(false);
    }
  };

  const canSubmit = isSignup ? Boolean(username && password && confirm) : Boolean(username && password);
  const nextTheme = theme === "dark" ? "light" : "dark";
  const showSso = usesEmail && ssoProviders.length > 0;

  const title = mfa ? "Two-step verification" : isSignup ? "Create your account" : "Welcome back";
  const subtitle = mfa
    ? useBackup
      ? "Enter one of the backup codes you saved when you turned on MFA."
      : "Open your authenticator app and enter the 6-digit code for Intent Bot."
    : isSignup
      ? "Your own private workspace. Upload data and start asking questions."
      : "Sign in to your workspace";

  return (
    <main className="qc-app auth auth-pro auth-x" data-theme={theme}>
      <div className="auth-x__backdrop" aria-hidden="true">
        <span className="auth-x__orb auth-x__orb--a" />
        <span className="auth-x__orb auth-x__orb--b" />
        <span className="auth-x__grid" />
      </div>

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
        <a className="auth-x__brand" href="/login">
          <span className="auth-x__mark" aria-hidden="true">
            <img src={theme === "dark" ? "/queryable-logo-dark.svg" : "/queryable-logo-light.svg"} alt="" width={28} height={28} />
          </span>
          <span className="auth-x__wordmark">Intent<span>Bot</span></span>
        </a>

        <section className="auth-pro__card auth-x__card" aria-labelledby={`${ids}-title`}>
          {mfa ? (
            <span className="auth-x__badge"><ShieldCheck size={14} aria-hidden="true" /> Extra security step</span>
          ) : null}
          <h1 id={`${ids}-title`} className="auth-pro__title">{title}</h1>
          <p className="auth-pro__subtitle">{subtitle}</p>

          {canSignUp && !mfa && (
            <div className="auth-x__segment" role="tablist" aria-label="Account">
              <button type="button" role="tab" aria-selected={!isSignup} onClick={() => switchMode("signin")}>Sign in</button>
              <button type="button" role="tab" aria-selected={isSignup} onClick={() => switchMode("signup")}>Create account</button>
              <span className="auth-x__segment-thumb" data-right={isSignup ? "1" : "0"} aria-hidden="true" />
            </div>
          )}

          {serviceIssue && !error && <p className="auth-pro__alert auth-pro__alert--warn" role="status">{serviceIssue}</p>}
          {expired && !error && !serviceIssue && !isSignup && !mfa && (
            <p className="auth-pro__alert" role="status">Your session ended. Please sign in again.</p>
          )}
          {error && <p className="auth-pro__alert auth-pro__alert--error" role="alert">{error}</p>}
          {forgot && !error && !mfa && (
            <p className="auth-pro__alert" role="status">
              Ask your administrator for a password link. It lets you choose a new password once and signs out your other devices.
            </p>
          )}

          {mfa ? (
            <form className="auth-pro__form" onSubmit={verifyCode} noValidate>
              <div className="auth-field">
                <label className="auth-label" htmlFor={`${ids}-code`}>{useBackup ? "Backup code" : "Authentication code"}</label>
                <input
                  id={`${ids}-code`}
                  className={`auth-input ${useBackup ? "" : "auth-x__otp"}`}
                  inputMode={useBackup ? "text" : "numeric"}
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus
                  maxLength={useBackup ? 32 : 7}
                  placeholder={useBackup ? "xxxxx-xxxxx" : "000000"}
                  value={code}
                  onChange={(event) => setCode(useBackup ? event.target.value : event.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                />
              </div>
              <button className="auth-pro__submit" type="submit" disabled={submitting || !code}>
                {submitting ? "Verifying…" : "Verify and continue"}
                {!submitting && <ArrowRight size={16} />}
              </button>
              <div className="auth-x__row">
                <button type="button" className="auth-pro__hint-link" onClick={() => { setUseBackup((v) => !v); setCode(""); setError(""); }}>
                  {useBackup ? "Use authenticator app" : "Use a backup code"}
                </button>
                <button type="button" className="auth-x__back" onClick={() => { setMfa(false); setCode(""); setError(""); setUseBackup(false); }}>
                  <ArrowLeft size={14} aria-hidden="true" /> Back
                </button>
              </div>
            </form>
          ) : (
            <>
              {(showSso || (usesEmail && passkeySupported && !isSignup)) && (
                <>
                  <div className="auth-pro__sso">
                    {showSso && ssoProviders.map((sso) => (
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
                    {usesEmail && passkeySupported && !isSignup && (
                      <button type="button" className="auth-pro__sso-button" onClick={() => void signInWithPasskey()} disabled={passkeyBusy}>
                        <Fingerprint size={18} aria-hidden="true" />
                        <span>{passkeyBusy ? "Waiting for your device…" : "Sign in with a passkey"}</span>
                      </button>
                    )}
                  </div>
                  <div className="auth-pro__divider" role="separator"><span>or with email</span></div>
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
                    {provider === null ? "Email or username" : usesEmail ? "Email" : "Username"}
                  </label>
                  <input
                    id={`${ids}-username`}
                    className="auth-input"
                    type={usesEmail ? "email" : "text"}
                    inputMode={usesEmail ? "email" : undefined}
                    autoComplete={usesEmail ? (isSignup ? "email" : "username webauthn") : "username"}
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
                  hint={isSignup ? `At least ${usesEmail ? 10 : 8} characters.` : undefined}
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
                  {submitting ? (isSignup ? "Creating account…" : "Signing in…") : isSignup ? "Create account" : "Continue"}
                  {!submitting && <ArrowRight size={16} />}
                </button>
              </form>

              <p className="auth-pro__help">
                {!canSignUp
                  ? usesEmail
                    ? "No account yet? Ask your administrator for an invite link."
                    : "Need access? Ask your administrator for an account."
                  : isSignup
                    ? <>Already have an account? <button type="button" onClick={() => switchMode("signin")}>Sign in</button></>
                    : <>New here? <button type="button" onClick={() => switchMode("signup")}>Create an account</button></>}
              </p>
            </>
          )}
        </section>

        <ul className="auth-x__trust" aria-label="Security">
          <li><Lock size={12} aria-hidden="true" /> Encrypted connection</li>
          <li><KeyRound size={12} aria-hidden="true" /> MFA &amp; passkeys</li>
          <li><ShieldCheck size={12} aria-hidden="true" /> Your data stays private to you</li>
        </ul>
      </div>
    </main>
  );
}
