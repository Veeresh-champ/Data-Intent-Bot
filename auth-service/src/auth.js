// Better Auth instance: email + password, admin plugin with three roles,
// public sign-up switched off (accounts come from admin invite links).

import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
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
  // disableSignUp: single sign-on only signs in people who already have an
  // account (created from an invite link). It never creates accounts.
  if (google) {
    providers.google = { ...google, disableSignUp: true, prompt: "select_account" };
  }
  if (microsoft) {
    providers.microsoft = { ...microsoft, disableSignUp: true, prompt: "select_account" };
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
      // No public registration: invite links create accounts server-side.
      disableSignUp: true,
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
        "/change-password": { window: 60, max: 5 },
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
    ],
  });
}
