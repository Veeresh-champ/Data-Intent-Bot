"use client";

import { ArrowLeft, ArrowRight, Eye, EyeOff, Fingerprint, Lock, Mail, Moon, ShieldCheck, Sun } from "lucide-react";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useSystemThemeMode } from "@openuidev/react-ui";

import { clearLocalPreferences, errorMessage, fetchAuthConfig, type AuthProvider } from "@/lib/api";
import { useLocalStorage } from "@/lib/use-browser";

/**
 * Sign-in page.
 *
 * With Better Auth (production), the way AI assistants sign people in:
 *  - Email code (EMAIL_CODE_SIGNIN=true): enter your email, a 6-digit code is
 *    emailed, type it, you are in. New addresses get their own empty workspace
 *    when SELF_SIGNUP=true. "Use a password instead" is the secondary option.
 *  - Email + password: then the emailed code (or an authenticator-app code /
 *    backup code) as the second step.
 *  - Optional: "Continue with Google / Microsoft" and passkeys, shown only when
 *    configured on the auth service.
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

type Step = "email" | "code" | "password" | "second";
type SecondMethod = "otp" | "totp" | "backup";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_SECONDS = 30;

function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return email;
  return `${user.slice(0, 2)}${"•".repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
}

function postJson(url: string, body: unknown) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
}

export function AuthScreen({ initialMode }: { initialMode: AuthMode }) {
  const params = useSearchParams();
  const ids = useId();
  const systemMode = useSystemThemeMode();
  const [savedTheme, setSavedTheme] = useLocalStorage("queryable-chat-theme");
  const theme = savedTheme === "dark" || savedTheme === "light" ? savedTheme : systemMode;
  const arrivedForCode = params.get("verify") === "email";

  // What the services offer (filled in on load).
  const [provider, setProvider] = useState<AuthProvider | null>(null);
  const [localSignup, setLocalSignup] = useState(false);
  const [selfSignup, setSelfSignup] = useState(false);
  const [emailCode, setEmailCode] = useState(false);
  const [passkeysOn, setPasskeysOn] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [ssoProviders, setSsoProviders] = useState<SsoProvider[]>([]);

  // Where the person is in the flow.
  const [step, setStep] = useState<Step>(arrivedForCode ? "second" : "password");
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [second, setSecond] = useState<SecondMethod>("otp");
  const [secondMethods, setSecondMethods] = useState<string[]>(arrivedForCode ? ["otp"] : []);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState(() => {
    const value = params.get("error");
    return value ? SSO_ERRORS[value] ?? "Single sign-on didn't complete. Please try again." : "";
  });
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [redirecting, setRedirecting] = useState<SsoProvider | null>(null);
  const [serviceIssue, setServiceIssue] = useState("");
  const [forgot, setForgot] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const expired = params.get("expired") === "1";
  const usesEmail = provider === "better_auth";
  const canSignUp = usesEmail ? selfSignup : localSignup;
  const isSignup = step === "password" && mode === "signup" && canSignUp;
  const cleanEmail = email.trim().toLowerCase();
  const backupMode = step === "second" && second === "backup";

  const failMessage = (response: Response, fallback: string) =>
    errorMessage(response, response.status >= 500 ? backendDownMessage() : fallback);

  // Sends the emailed code for the second step (after a password or an invite).
  const sendSecondCode = useCallback(async () => {
    try {
      const response = await postJson("/api/auth/two-factor/send-otp", {});
      if (!response.ok) {
        setError(await errorMessage(response, "We couldn't send the code. Please sign in again."));
        return;
      }
      setCooldown(RESEND_SECONDS);
      setNotice("We emailed you a 6-digit code.");
    } catch {
      setError(backendDownMessage());
    }
  }, []);

  useEffect(() => {
    // Drop ?error= / ?expired= / ?verify= from the address bar once read.
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);

    fetchAuthConfig()
      .then((config) => {
        setProvider(config.provider);
        setLocalSignup(config.signup_enabled);
        if (config.provider !== "better_auth") {
          if (!config.signup_enabled) setMode("signin");
          return;
        }
        fetch("/api/auth/onboarding/providers", { cache: "no-store" })
          .then((response) => (response.ok ? response.json() : {}))
          .then((data: { providers?: string[]; self_signup?: boolean; passkeys?: boolean; email_code?: boolean; email_code_required?: boolean }) => {
            setSsoProviders((data.providers ?? []).filter((p): p is SsoProvider => p === "google" || p === "microsoft"));
            setSelfSignup(Boolean(data.self_signup));
            setPasskeysOn(Boolean(data.passkeys));
            setEmailCode(Boolean(data.email_code));
            if (!data.self_signup) setMode("signin");
            // A required emailed code makes it the main way in. When it is only a
            // choice, the password form comes first with "Email me a code instead".
            if (data.email_code && data.email_code_required) setStep((current) => (current === "password" ? "email" : current));
          })
          .catch(() => setSsoProviders([]));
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
      .then(({ browserSupportsWebAuthn }) => { if (!cancelled) setPasskeySupported(browserSupportsWebAuthn()); })
      .catch(() => undefined);
    // Arrived from an invite link with the emailed code pending: send it now.
    const codeTimer = arrivedForCode ? setTimeout(() => void sendSecondCode(), 0) : undefined;
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (codeTimer) clearTimeout(codeTimer);
    };
  }, [arrivedForCode, sendSecondCode]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const go = (next: Step) => {
    setStep(next);
    setError("");
    setNotice("");
    setCode("");
    setPassword("");
    setConfirm("");
    setForgot(false);
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError("");
    setPassword("");
    setConfirm("");
    window.history.replaceState(null, "", next === "signup" ? "/signup" : "/login");
  };

  const finish = () => {
    // A different person may have used this browser before.
    clearLocalPreferences();
    window.location.assign("/");
  };

  // ---------------- Email code (main flow) ----------------

  const sendSignInCode = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    if (!EMAIL_RE.test(cleanEmail)) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await postJson("/api/auth/email-otp/send-verification-otp", { email: cleanEmail, type: "sign-in" });
      if (!response.ok) {
        setError(await failMessage(response, "We couldn't send a code right now. Please try again."));
        return;
      }
      setStep("code");
      setCode("");
      setCooldown(RESEND_SECONDS);
      setNotice(canSignUp
        ? `We sent a 6-digit code to ${maskEmail(cleanEmail)}.`
        : `If ${maskEmail(cleanEmail)} has an account, a 6-digit code is on its way.`);
    } catch {
      setError(backendDownMessage());
    } finally {
      setBusy(false);
    }
  };

  const verifySignInCode = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the 6-digit code from the email.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await postJson("/api/auth/sign-in/email-otp", { email: cleanEmail, otp: code, name: cleanEmail.split("@")[0] });
      if (!response.ok) {
        setCode("");
        setError(await failMessage(response, "That code isn't valid or has expired. Request a new one."));
        return;
      }
      finish();
    } catch {
      setError(backendDownMessage());
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Email + password ----------------

  const validatePassword = (): string => {
    if (usesEmail && !EMAIL_RE.test(cleanEmail)) return "Enter a valid email address.";
    if (!isSignup) return "";
    if (!usesEmail && !USERNAME_RE.test(cleanEmail)) {
      return "Usernames are 3–32 characters: letters, numbers, dots, dashes or underscores.";
    }
    const minimum = usesEmail ? 10 : 8;
    if (password.length < minimum) return `Use at least ${minimum} characters for your password.`;
    if (password !== confirm) return "The two passwords don't match.";
    return "";
  };

  const signInWithPassword = async () => {
    const response = await postJson(usesEmail ? "/api/auth/sign-in/email" : "/api/auth/login",
      usesEmail ? { email: cleanEmail, password } : { username: email, password });
    if (!response.ok) {
      setError(await failMessage(response, usesEmail ? "Incorrect email or password." : "Incorrect username or password."));
      if (response.status === 503) setServiceIssue("");
      return;
    }
    const result = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean; twoFactorMethods?: string[] };
    if (!result.twoFactorRedirect) {
      finish();
      return;
    }
    const methods = result.twoFactorMethods ?? [];
    setSecondMethods(methods);
    setPassword("");
    setConfirm("");
    setCode("");
    setStep("second");
    if (methods.includes("otp")) {
      setSecond("otp");
      await sendSecondCode();
    } else {
      setSecond("totp");
    }
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const problem = validatePassword();
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (isSignup) {
        const response = usesEmail
          ? await postJson("/api/auth/sign-up/email", { email: cleanEmail, password, name: name.trim() || cleanEmail.split("@")[0] })
          : await postJson("/api/auth/signup", { username: email.trim(), password, display_name: name.trim() });
        if (!response.ok) {
          setError(await failMessage(response, "Could not create your account."));
          return;
        }
        const result = (await response.json().catch(() => ({}))) as { token?: string | null };
        if (!usesEmail || result.token) {
          finish();
          return;
        }
        // Account created without a session: sign in (with the emailed code when on).
      }
      await signInWithPassword();
    } catch {
      setError(backendDownMessage());
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Second step after a password ----------------

  const verifySecond = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const value = second === "backup" ? code.trim() : code.replace(/\s+/g, "");
    if (second !== "backup" && !/^\d{6}$/.test(value)) {
      setError(second === "otp" ? "Enter the 6-digit code from the email." : "Enter the 6-digit code from your authenticator app.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const url = second === "otp" ? "/api/auth/two-factor/verify-otp"
        : second === "totp" ? "/api/auth/two-factor/verify-totp" : "/api/auth/two-factor/verify-backup-code";
      const response = await postJson(url, { code: value });
      if (!response.ok) {
        setCode("");
        const message = await failMessage(response, "That code isn't valid.");
        if (/cookie|expired/i.test(message)) {
          go(emailCode ? "email" : "password");
          setError("That sign-in attempt expired. Please start again.");
        } else {
          setError(message);
        }
        return;
      }
      finish();
    } catch {
      setError(backendDownMessage());
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Single sign-on and passkeys ----------------

  const signInWith = async (sso: SsoProvider) => {
    if (redirecting) return;
    setError("");
    setRedirecting(sso);
    try {
      const response = await postJson("/api/auth/sign-in/social", { provider: sso, callbackURL: "/", errorCallbackURL: "/login" });
      const body = (await response.json().catch(() => ({}))) as { url?: string; message?: string };
      if (!response.ok || !body.url) {
        setError(body.message ?? "Single sign-on is unavailable right now.");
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

  const signInWithPasskey = async () => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const options = await fetch("/api/auth/passkey/generate-authenticate-options", { credentials: "same-origin", cache: "no-store" });
      if (!options.ok) throw new Error(await errorMessage(options, "Passkey sign-in is unavailable right now."));
      const assertion = await startAuthentication({ optionsJSON: await options.json() });
      const response = await postJson("/api/auth/passkey/verify-authentication", { response: assertion });
      if (!response.ok) throw new Error(await errorMessage(response, "That passkey isn't registered for an account here."));
      finish();
    } catch (problem) {
      const errorName = (problem as { name?: string })?.name;
      if (errorName === "NotAllowedError" || errorName === "AbortError") setError("Passkey sign-in was cancelled.");
      else setError(problem instanceof Error ? problem.message : "Passkey sign-in failed.");
    } finally {
      setBusy(false);
    }
  };

  // ---------------- Render ----------------

  const nextTheme = theme === "dark" ? "light" : "dark";
  const onEntry = step === "email" || step === "password";
  const showSso = usesEmail && ssoProviders.length > 0 && onEntry;
  const showPasskey = usesEmail && passkeysOn && passkeySupported && onEntry && !isSignup;
  const emailedStep = step === "code" || (step === "second" && second === "otp");

  const title = emailedStep ? "Check your email"
    : step === "second" ? "Two-step verification"
      : isSignup ? "Create your account"
        : step === "email" ? (canSignUp ? "Log in or sign up" : "Log in")
          : "Welcome back";
  const subtitle = emailedStep ? notice || "Enter the 6-digit code we emailed you."
    : step === "second" ? (second === "totp" ? "Enter the 6-digit code from your authenticator app." : "Enter one of the backup codes you saved.")
      : isSignup ? "Your own private workspace. Upload data and start asking questions."
        : "Continue to Queryable Chatbot";

  const codeField = (
    <div className="auth-field">
      <label className="auth-label" htmlFor={`${ids}-code`}>{backupMode ? "Backup code" : "Code"}</label>
      <input
        id={`${ids}-code`}
        className={`auth-input ${backupMode ? "" : "auth-x__otp"}`}
        inputMode={backupMode ? "text" : "numeric"}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        autoFocus
        maxLength={backupMode ? 32 : 6}
        placeholder={backupMode ? "xxxxx-xxxxx" : "000000"}
        value={code}
        onChange={(event) => setCode(backupMode ? event.target.value : event.target.value.replace(/\D/g, "").slice(0, 6))}
      />
    </div>
  );

  return (
    <main className="qc-app auth auth-pro auth-x" data-theme={theme}>
      <div className="auth-x__backdrop" aria-hidden="true"><span className="auth-x__grid" /></div>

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

        <section className="auth-pro__card auth-x__card" aria-labelledby={`${ids}-title`}>
          {emailedStep && <span className="auth-x__badge"><Mail size={14} aria-hidden="true" /> Code sent</span>}
          {step === "second" && !emailedStep && (
            <span className="auth-x__badge"><ShieldCheck size={14} aria-hidden="true" /> Extra security step</span>
          )}
          <h1 id={`${ids}-title`} className="auth-pro__title">{title}</h1>
          <p className="auth-pro__subtitle">{subtitle}</p>

          {step === "password" && canSignUp && (
            <div className="auth-x__segment" role="tablist" aria-label="Account">
              <button type="button" role="tab" aria-selected={!isSignup} onClick={() => switchMode("signin")}>Sign in</button>
              <button type="button" role="tab" aria-selected={isSignup} onClick={() => switchMode("signup")}>Create account</button>
              <span className="auth-x__segment-thumb" data-right={isSignup ? "1" : "0"} aria-hidden="true" />
            </div>
          )}

          {serviceIssue && !error && <p className="auth-pro__alert auth-pro__alert--warn" role="status">{serviceIssue}</p>}
          {expired && !error && !serviceIssue && onEntry && (
            <p className="auth-pro__alert" role="status">Your session ended. Please sign in again.</p>
          )}
          {error && <p className="auth-pro__alert auth-pro__alert--error" role="alert">{error}</p>}
          {forgot && !error && step === "password" && (
            <p className="auth-pro__alert" role="status">
              {emailCode
                ? "Choose “Email me a code instead” to sign in without your password, then set a new one in Settings."
                : "Ask your administrator for a password link. It lets you choose a new password once and signs out your other devices."}
            </p>
          )}

          {(showSso || showPasskey) && (
            <>
              <div className="auth-pro__sso">
                {showSso && ssoProviders.map((sso) => (
                  <button key={sso} type="button" className="auth-pro__sso-button" onClick={() => void signInWith(sso)} disabled={Boolean(redirecting)}>
                    {SSO_LABELS[sso].logo}
                    <span>{redirecting === sso ? "Redirecting…" : SSO_LABELS[sso].label}</span>
                  </button>
                ))}
                {showPasskey && (
                  <button type="button" className="auth-pro__sso-button" onClick={() => void signInWithPasskey()} disabled={busy}>
                    <Fingerprint size={18} aria-hidden="true" />
                    <span>Sign in with a passkey</span>
                  </button>
                )}
              </div>
              <div className="auth-pro__divider" role="separator"><span>or</span></div>
            </>
          )}

          {step === "email" && (
            <form className="auth-pro__form" onSubmit={sendSignInCode} noValidate>
              <div className="auth-field">
                <label className="auth-label" htmlFor={`${ids}-email`}>Email</label>
                <input id={`${ids}-email`} className="auth-input" type="email" inputMode="email" autoComplete="email"
                  autoCapitalize="none" spellCheck={false} autoFocus required placeholder="name@company.com"
                  value={email} onChange={(event) => setEmail(event.target.value)} />
              </div>
              <button className="auth-pro__submit" type="submit" disabled={busy || !email}>
                {busy ? "Sending code…" : "Continue with email"}
                {!busy && <ArrowRight size={16} />}
              </button>
              <p className="auth-x__muted">We&apos;ll email you a 6-digit code. No password needed.</p>
              <button type="button" className="auth-pro__hint-link auth-x__center" onClick={() => go("password")}>
                Use a password instead
              </button>
            </form>
          )}

          {step === "code" && (
            <form className="auth-pro__form" onSubmit={verifySignInCode} noValidate>
              {codeField}
              <button className="auth-pro__submit" type="submit" disabled={busy || code.length !== 6}>
                {busy ? "Verifying…" : "Continue"}
                {!busy && <ArrowRight size={16} />}
              </button>
              <div className="auth-x__row">
                <button type="button" className="auth-x__back" onClick={() => go("email")}>
                  <ArrowLeft size={14} aria-hidden="true" /> Use a different email
                </button>
                <button type="button" className="auth-pro__hint-link" disabled={cooldown > 0 || busy} onClick={() => void sendSignInCode()}>
                  {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
                </button>
              </div>
            </form>
          )}

          {step === "second" && (
            <form className="auth-pro__form" onSubmit={verifySecond} noValidate>
              {codeField}
              <button className="auth-pro__submit" type="submit" disabled={busy || !code}>
                {busy ? "Verifying…" : "Verify and continue"}
                {!busy && <ArrowRight size={16} />}
              </button>
              <div className="auth-x__row">
                {second === "otp" ? (
                  <button type="button" className="auth-pro__hint-link" disabled={cooldown > 0} onClick={() => void sendSecondCode()}>
                    {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
                  </button>
                ) : <span />}
                <button type="button" className="auth-x__back" onClick={() => go(emailCode ? "email" : "password")}>
                  <ArrowLeft size={14} aria-hidden="true" /> Back
                </button>
              </div>
              <div className="auth-x__alts">
                {secondMethods.includes("otp") && second !== "otp" && (
                  <button type="button" className="auth-pro__hint-link" onClick={() => { setSecond("otp"); setCode(""); setError(""); void sendSecondCode(); }}>
                    Email me a code
                  </button>
                )}
                {secondMethods.includes("totp") && second !== "totp" && (
                  <button type="button" className="auth-pro__hint-link" onClick={() => { setSecond("totp"); setCode(""); setError(""); }}>
                    Use authenticator app
                  </button>
                )}
                {secondMethods.includes("totp") && second !== "backup" && (
                  <button type="button" className="auth-pro__hint-link" onClick={() => { setSecond("backup"); setCode(""); setError(""); }}>
                    Use a backup code
                  </button>
                )}
              </div>
            </form>
          )}

          {step === "password" && (
            <>
              <form className="auth-pro__form" onSubmit={submitPassword} noValidate>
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
                    autoComplete={usesEmail ? "email" : "username"}
                    autoCapitalize="none"
                    spellCheck={false}
                    autoFocus
                    required
                    placeholder={usesEmail ? "name@company.com" : undefined}
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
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
                  <PasswordField id={`${ids}-confirm`} label="Confirm password" value={confirm} onChange={setConfirm} autoComplete="new-password" />
                )}
                <button className="auth-pro__submit" type="submit" disabled={busy || !email || !password || (isSignup && !confirm)}>
                  {busy ? (isSignup ? "Creating account…" : "Signing in…") : isSignup ? "Create account" : "Sign in"}
                  {!busy && <ArrowRight size={16} />}
                </button>
              </form>
              {emailCode && (
                <button type="button" className="auth-pro__hint-link auth-x__center" onClick={() => go("email")}>
                  Email me a code instead
                </button>
              )}
              <p className="auth-pro__help">
                {!canSignUp
                  ? usesEmail ? "No account yet? Ask your administrator for an invite link." : "Need access? Ask your administrator for an account."
                  : isSignup
                    ? <>Already have an account? <button type="button" onClick={() => switchMode("signin")}>Sign in</button></>
                    : <>New here? <button type="button" onClick={() => switchMode("signup")}>Create an account</button></>}
              </p>
            </>
          )}
        </section>

        <footer className="auth-pro__footer">
          <Lock size={12} aria-hidden="true" />
          <span>Encrypted connection · Your data stays private to you</span>
        </footer>
      </div>
    </main>
  );
}
