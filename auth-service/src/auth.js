// Better Auth instance: email + password, admin plugin with three roles,
// public sign-up switched off (accounts come from admin invite links).

import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { passkey } from "@better-auth/passkey";
import { admin, twoFactor } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/admin/access";

import { COOKIE_PREFIX, MAX_PASSWORD, MIN_PASSWORD } from "./config.js";

// Permissions checked by Better Auth itself on its /admin/* endpoints.
// The FastAPI backend repeats the role check for its own routes.
export const ac = createAccessControl(defaultStatements);
export const roles = {
  admin: ac.newRole({
    // No impersonation: every action is done under the admin's own identity.
    user: ["create", "list", "set-role", "ban", "delete", "set-password", "get", "update"],
    session: ["list", "revoke", "delete"],
  }),
  manager: ac.newRole({ user: ["list", "get"], session: ["list"] }),
  analyst: ac.newRole({ user: [], session: [] }),
};

/** Names of the single sign-on providers that are configured. */
export function enabledProviders(config) {
  return Object.entries(config.social ?? {}).filter(([, value]) => value).map(([name]) => name);
}

function socialProviders(config) {
  const providers = {};
  const { google, microsoft } = config.social ?? {};
  // Invite-only (default): single sign-on only signs in people who already
  // have an account. With SELF_SIGNUP it may create one (standard user).
  const disableSignUp = !config.selfSignup;
  if (google) {
    providers.google = { ...google, disableSignUp, prompt: "select_account" };
  }
  if (microsoft) {
    providers.microsoft = { ...microsoft, disableSignUp, prompt: "select_account" };
  }
  return providers;
}

/** Providers whose email address may be linked to an existing account without
 * an email_verified claim. Google always sends the claim, so it needs no trust.
 * Microsoft is trusted only when restricted to one company tenant. */
function trustedProviders(config) {
  const tenant = config.social?.microsoft?.tenantId;
  return tenant && !["common", "organizations", "consumers"].includes(tenant) ? ["microsoft"] : [];
}

export function createAuth(config, db, client) {
  return betterAuth({
    appName: "Intent Bot",
    baseURL: config.frontendUrl,
    basePath: "/api/auth",
    secret: config.secret,
    trustedOrigins: [config.frontendUrl],
    database: mongodbAdapter(db, client ? { client } : {}),
    emailAndPassword: {
      enabled: true,
      // Invite-only unless SELF_SIGNUP is on. New accounts always get the
      // "analyst" role (the admin plugin does not accept a role from sign-up).
      disableSignUp: !config.selfSignup,
      autoSignIn: true,
      minPasswordLength: MIN_PASSWORD,
      maxPasswordLength: MAX_PASSWORD,
      revokeSessionsOnPasswordReset: true,
    },
    socialProviders: socialProviders(config),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: trustedProviders(config),
        // The provider's email must be the account's email.
        allowDifferentEmails: false,
      },
    },
    user: {
      // Email is the stable identity the backend keys data by.
      changeEmail: { enabled: false },
      deleteUser: { enabled: false },
    },
    session: {
      // Absolute lifetime: a session is never extended, users sign in again.
      expiresIn: config.sessionHours * 3600,
      disableSessionRefresh: true,
      // Always read the database so revocations and bans apply at once.
      cookieCache: { enabled: false },
    },
    rateLimit: {
      enabled: true,
      // Stored in MongoDB so limits survive restarts and multiple instances.
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 3600, max: 5 },
        "/change-password": { window: 60, max: 5 },
        // Second-step codes: few tries per IP (each sign-in challenge is also
        // limited to a handful of attempts by the two-factor plugin itself).
        "/two-factor/verify-totp": { window: 60, max: 5 },
        "/two-factor/verify-backup-code": { window: 60, max: 5 },
        "/two-factor/enable": { window: 60, max: 5 },
        "/two-factor/disable": { window: 60, max: 5 },
        "/passkey/verify-authentication": { window: 60, max: 10 },
      },
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      useSecureCookies: config.secureCookies,
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax", path: "/" },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"] },
    },
    plugins: [
      admin({
        ac,
        roles,
        defaultRole: "analyst",
        adminRoles: ["admin"],
        bannedUserMessage: "This account is disabled. Contact your administrator.",
      }),
      // Multi-factor authentication: an authenticator-app code (TOTP) after the
      // password, with one-time backup codes. Only email + password sign-in asks
      // for it; passkeys are already two factors (device + biometric/PIN) and
      // single sign-on relies on the company's own MFA.
      twoFactor({
        issuer: "Intent Bot",
        backupCodeOptions: { amount: 10, length: 10, storeBackupCodes: "encrypted" },
        twoFactorCookieMaxAge: 600,
      }),
      // Passkeys (WebAuthn): fingerprint, face or device PIN instead of a password.
      // Bound to the frontend's host name, so they only work on this site.
      passkey({
        rpName: "Intent Bot",
        rpID: new URL(config.frontendUrl).hostname,
        origin: config.frontendUrl,
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      }),
    ],
  });
}
