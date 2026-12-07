// Environment for the auth service. Nothing here is ever sent to a browser.

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`${name} is required (see auth-service/.env.example)`);
  }
  return value.trim();
}

function int(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) ? value : fallback;
}

// Single sign-on (OAuth 2.0 / OpenID Connect). A provider is offered only when
// both its client id and secret are set. Redirect URI to register with the
// provider: <FRONTEND_URL>/api/auth/callback/<google|microsoft>
function socialConfig() {
  const google = process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()
    ? { clientId: process.env.GOOGLE_CLIENT_ID.trim(), clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim() }
    : null;
  const microsoft = process.env.MICROSOFT_CLIENT_ID?.trim() && process.env.MICROSOFT_CLIENT_SECRET?.trim()
    ? {
      clientId: process.env.MICROSOFT_CLIENT_ID.trim(),
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET.trim(),
      // Your company's Entra ID tenant id. "common"/"organizations" let any
      // Microsoft account through the provider (sign-in is still limited to invited people).
      tenantId: process.env.MICROSOFT_TENANT_ID?.trim() || "organizations",
    }
    : null;
  return { google, microsoft };
}

function smtpConfig() {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.replace(/\s+/g, "");
  if (!host || !user || !pass) return null;
  return {
    host,
    port: Number.parseInt(process.env.SMTP_PORT ?? "587", 10) || 587,
    user,
    pass,
    from: process.env.MAIL_FROM?.trim() || `Queryable Chatbot <${user}>`,
  };
}

export function loadConfig() {
  const secret = required("BETTER_AUTH_SECRET");
  if (secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters (use: openssl rand -base64 32)");
  }
  const internalSecret = required("AUTH_INTERNAL_SECRET");
  if (internalSecret.length < 32) {
    throw new Error("AUTH_INTERNAL_SECRET must be at least 32 characters");
  }
  const appDb = process.env.MONGODB_APP_DB?.trim() || "";
  const authDb = required("MONGODB_AUTH_DB");
  if (appDb && appDb === authDb) {
    throw new Error("MONGODB_AUTH_DB must differ from the application database");
  }

  const frontendUrl = required("FRONTEND_URL").replace(/\/+$/, "");
  const config = {
    port: int("PORT", 4000),
    host: process.env.HOST?.trim() || "0.0.0.0",
    secret,
    internalSecret,
    mongodbUri: required("MONGODB_URI"),
    authDb,
    // The browser reaches this service through the frontend's /api/auth/* proxy,
    // so the public base URL is the frontend's own origin.
    frontendUrl,
    secureCookies: process.env.COOKIE_SECURE
      ? ["1", "true", "yes", "on"].includes(process.env.COOKIE_SECURE.toLowerCase())
      : frontendUrl.startsWith("https://"),
    sessionHours: int("SESSION_HOURS", 8),
    inviteHours: int("INVITE_HOURS", 72),
    resetLinkHours: int("RESET_LINK_HOURS", 24),
    loginMaxFailures: int("LOGIN_MAX_FAILURES_PER_ACCOUNT", 10),
    loginLockoutMinutes: int("LOGIN_LOCKOUT_MINUTES", 15),
    social: socialConfig(),
    // PASSKEYS=true: "Sign in with a passkey" and Settings -> Passkeys. Off by default.
    passkeys: ["1", "true", "yes", "on"].includes(String(process.env.PASSKEYS ?? "").trim().toLowerCase()),
    // EMAIL_CODE_SIGNIN=true: every email + password sign-in also needs a
    // 6-digit code sent to that email address (needs SMTP_* in production).
    emailCode: ["1", "true", "yes", "on"].includes(String(process.env.EMAIL_CODE_SIGNIN ?? "").trim().toLowerCase()),
    // EMAIL_CODE_REQUIRED=true: a password sign-in ALSO needs the emailed code.
    // false (default): people choose either the password or the emailed code;
    // a password sign-in alone is enough (unless they set up an authenticator app).
    emailCodeRequired: ["1", "true", "yes", "on"].includes(String(process.env.EMAIL_CODE_REQUIRED ?? "").trim().toLowerCase()),
    emailCodeMinutes: 10,
    smtp: smtpConfig(),
    // SELF_SIGNUP=true: anyone may create an account (email + password or
    // single sign-on) and starts as a standard user with an empty workspace.
    // false (default): accounts only come from admin invite links.
    selfSignup: ["1", "true", "yes", "on"].includes(String(process.env.SELF_SIGNUP ?? "").trim().toLowerCase()),
  };
  if (config.emailCode && !config.smtp && process.env.NODE_ENV === "production") {
    throw new Error("EMAIL_CODE_SIGNIN=true needs SMTP_HOST, SMTP_USER and SMTP_PASS to send the codes.");
  }
  return config;
}

export const ROLES = ["admin", "manager", "analyst"];
export const COOKIE_PREFIX = "intentbot";
export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 128;
