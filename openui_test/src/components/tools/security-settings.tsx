"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, Copy, Download, Fingerprint, KeyRound, ShieldCheck, ShieldOff, Trash2 } from "lucide-react";

import { errorMessage } from "@/lib/api";

/**
 * Settings → Security (Better Auth accounts only).
 *
 *  - Two-step verification (MFA): an authenticator app (Google Authenticator,
 *    Microsoft Authenticator, 1Password, Authy…) gives a 6-digit code that is
 *    asked for after the password. Turning it on: confirm the password, scan
 *    the QR code, save the 10 backup codes, enter the first code to confirm.
 *  - Passkeys: sign in with fingerprint, face or the device PIN instead of a
 *    password. Each passkey is tied to this site and to one device/account.
 *
 * All calls go straight to the auth service (/api/auth/*) with the session cookie.
 */

type Passkey = { id: string; name?: string | null; createdAt?: string; deviceType?: string };

async function auth(path: string, init?: { method?: string; body?: unknown }) {
  const response = await fetch(`/api/auth${path}`, {
    method: init?.method ?? "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!response.ok) throw new Error(await errorMessage(response, "Something went wrong. Please try again."));
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function Status({ error, ok }: { error: string; ok: string }) {
  if (error) return <p className="qc-set-status qc-set-status--error" role="alert">{error}</p>;
  if (ok) return <p className="qc-set-status" role="status"><Check size={13} /> {ok}</p>;
  return null;
}

function BackupCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join("\n");
  const download = () => {
    const url = URL.createObjectURL(new Blob([`Intent Bot backup codes\nEach code works once.\n\n${text}\n`], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "intentbot-backup-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="qc-sec-codes">
      <p>Save these backup codes somewhere safe. Each one signs you in once if you lose your phone. They are shown only now.</p>
      <ol>{codes.map((code) => <li key={code}><code>{code}</code></li>)}</ol>
      <div className="qc-sec-actions">
        <button type="button" className="qc-ghost-button" onClick={() => { void navigator.clipboard.writeText(text); setCopied(true); }}>
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className="qc-ghost-button" onClick={download}><Download size={13} /> Download</button>
      </div>
    </div>
  );
}

export function SecurityTab() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [loadError, setLoadError] = useState("");

  // MFA setup flow
  const [step, setStep] = useState<"idle" | "password" | "scan" | "codes">("idle");
  const [password, setPassword] = useState("");
  const [qr, setQr] = useState("");
  const [secret, setSecret] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [action, setAction] = useState<"enable" | "disable" | "regenerate">("enable");
  const [mfaState, setMfaState] = useState({ error: "", ok: "" });
  const [keyState, setKeyState] = useState({ error: "", ok: "" });
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const session = await auth("/get-session");
      setEnabled(Boolean(session?.user?.twoFactorEnabled));
      setPasskeys((await auth("/passkey/list-user-passkeys")) ?? []);
      setLoadError("");
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load(); // eslint-disable-line react-hooks/set-state-in-effect -- loads remote state once
  }, [load]);

  const start = (next: "enable" | "disable" | "regenerate") => {
    setAction(next);
    setStep("password");
    setPassword("");
    setCodes([]);
    setMfaState({ error: "", ok: "" });
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    setBusy("mfa");
    try {
      if (action === "disable") {
        await auth("/two-factor/disable", { method: "POST", body: { password } });
        setStep("idle");
        setMfaState({ error: "", ok: "Two-step verification is off." });
        await load();
      } else if (action === "regenerate") {
        const body = await auth("/two-factor/generate-backup-codes", { method: "POST", body: { password } });
        setCodes(body.backupCodes ?? []);
        setStep("codes");
        setMfaState({ error: "", ok: "New backup codes created. The old ones no longer work." });
      } else {
        const body = await auth("/two-factor/enable", { method: "POST", body: { password } });
        const uri: string = body.totpURI;
        const QRCode = (await import("qrcode")).default;
        setQr(await QRCode.toDataURL(uri, { margin: 1, width: 200 }));
        setSecret(new URL(uri).searchParams.get("secret") ?? "");
        setCodes(body.backupCodes ?? []);
        setCode("");
        setStep("scan");
      }
      setPassword("");
    } catch (err) {
      setMfaState({ error: (err as Error).message, ok: "" });
    } finally {
      setBusy("");
    }
  };

  const confirmCode = async (event: FormEvent) => {
    event.preventDefault();
    setBusy("mfa");
    try {
      await auth("/two-factor/verify-totp", { method: "POST", body: { code: code.replace(/\s+/g, "") } });
      setStep("codes");
      setMfaState({ error: "", ok: "Two-step verification is on. You'll be asked for a code when you sign in with your password." });
      await load();
    } catch (err) {
      setMfaState({ error: (err as Error).message, ok: "" });
    } finally {
      setBusy("");
    }
  };

  const addPasskey = async () => {
    setBusy("passkey");
    setKeyState({ error: "", ok: "" });
    try {
      const { startRegistration } = await import("@simplewebauthn/browser");
      const options = await auth("/passkey/generate-register-options");
      const attestation = await startRegistration({ optionsJSON: options });
      const name = `${navigator.platform || "This device"} · ${new Date().toLocaleDateString()}`;
      await auth("/passkey/verify-registration", { method: "POST", body: { response: attestation, name } });
      setKeyState({ error: "", ok: "Passkey added. Next time choose “Sign in with a passkey”." });
      await load();
    } catch (err) {
      const name = (err as { name?: string })?.name;
      setKeyState({
        error: name === "NotAllowedError" || name === "AbortError" ? "Cancelled." :
          name === "InvalidStateError" ? "This device already has a passkey for your account." : (err as Error).message,
        ok: "",
      });
    } finally {
      setBusy("");
    }
  };

  const removePasskey = async (key: Passkey) => {
    if (!window.confirm(`Remove the passkey "${key.name || "Passkey"}"? You can add it again later.`)) return;
    setBusy("passkey");
    try {
      await auth("/passkey/delete-passkey", { method: "POST", body: { id: key.id } });
      setKeyState({ error: "", ok: "Passkey removed." });
      await load();
    } catch (err) {
      setKeyState({ error: (err as Error).message, ok: "" });
    } finally {
      setBusy("");
    }
  };

  if (loadError) return <p className="qc-set-status qc-set-status--error" role="alert">{loadError}</p>;

  return (
    <>
      <section className="qc-set-card">
        <div className="qc-sec-head">
          <span className={`qc-sec-icon ${enabled ? "is-on" : ""}`}>{enabled ? <ShieldCheck size={18} /> : <ShieldOff size={18} />}</span>
          <div>
            <h3 className="qc-set-card__title">Two-step verification</h3>
            <p className="qc-sec-text">
              {enabled === null ? "Checking…" : enabled
                ? "On. After your password you enter a 6-digit code from your authenticator app."
                : "Off. Add a second step so a stolen password alone can't open your account."}
            </p>
          </div>
          <span className={`qc-sec-pill ${enabled ? "is-on" : ""}`}>{enabled ? "On" : "Off"}</span>
        </div>

        {step === "idle" && enabled !== null && (
          <div className="qc-sec-actions">
            {enabled ? (
              <>
                <button type="button" className="qc-ghost-button" onClick={() => start("regenerate")}><KeyRound size={13} /> New backup codes</button>
                <button type="button" className="qc-ghost-button qc-ghost-button--danger" onClick={() => start("disable")}>Turn off</button>
              </>
            ) : (
              <button type="button" className="qc-primary-button" onClick={() => start("enable")}><ShieldCheck size={13} /> Turn on</button>
            )}
          </div>
        )}

        {step === "password" && (
          <form className="qc-set-form" onSubmit={submitPassword}>
            <label htmlFor="qc-sec-password">Confirm your password</label>
            <input id="qc-sec-password" className="qc-input" type="password" autoComplete="current-password" autoFocus
              value={password} onChange={(e) => setPassword(e.target.value)} />
            <div className="qc-sec-actions">
              <button className="qc-primary-button" type="submit" disabled={!password || busy === "mfa"}>Continue</button>
              <button className="qc-ghost-button" type="button" onClick={() => setStep("idle")}>Cancel</button>
            </div>
          </form>
        )}

        {step === "scan" && (
          <form className="qc-sec-scan" onSubmit={confirmCode}>
            {/* eslint-disable-next-line @next/next/no-img-element -- generated data: URL */}
            {qr && <img src={qr} alt="QR code for your authenticator app" width={200} height={200} />}
            <div className="qc-set-form">
              <ol className="qc-sec-steps">
                <li>Open an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy).</li>
                <li>Scan this QR code, or enter the key: <code className="qc-sec-secret">{secret}</code></li>
                <li>Type the 6-digit code it shows.</li>
              </ol>
              <label htmlFor="qc-sec-code">Code from the app</label>
              <input id="qc-sec-code" className="qc-input qc-sec-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                autoFocus placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
              <div className="qc-sec-actions">
                <button className="qc-primary-button" type="submit" disabled={code.length !== 6 || busy === "mfa"}>Verify and turn on</button>
                <button className="qc-ghost-button" type="button" onClick={() => setStep("idle")}>Cancel</button>
              </div>
            </div>
          </form>
        )}

        {step === "codes" && codes.length > 0 && (
          <>
            <BackupCodes codes={codes} />
            <div className="qc-sec-actions"><button type="button" className="qc-primary-button" onClick={() => setStep("idle")}>I saved them</button></div>
          </>
        )}
        <Status {...mfaState} />
      </section>

      <section className="qc-set-card">
        <div className="qc-sec-head">
          <span className={`qc-sec-icon ${passkeys.length ? "is-on" : ""}`}><Fingerprint size={18} /></span>
          <div>
            <h3 className="qc-set-card__title">Passkeys</h3>
            <p className="qc-sec-text">Sign in with your fingerprint, face or device PIN. Nothing to type and nothing to phish.</p>
          </div>
          <button type="button" className="qc-primary-button" onClick={() => void addPasskey()} disabled={busy === "passkey"}>
            {busy === "passkey" ? "Waiting…" : "Add passkey"}
          </button>
        </div>
        {passkeys.length > 0 && (
          <ul className="qc-sec-list">
            {passkeys.map((key) => (
              <li key={key.id}>
                <Fingerprint size={15} aria-hidden="true" />
                <span>{key.name || "Passkey"}</span>
                <small>{key.createdAt ? new Date(key.createdAt).toLocaleDateString() : ""}</small>
                <button type="button" className="qc-icon-button" aria-label={`Remove ${key.name || "passkey"}`} title="Remove"
                  onClick={() => void removePasskey(key)}><Trash2 size={14} /></button>
              </li>
            ))}
          </ul>
        )}
        <Status {...keyState} />
      </section>
    </>
  );
}
