// Better Auth instance: email + password (with email verification and emailed
// password reset), Google / Microsoft sign-in, optional passkeys, and the
// admin plugin with five roles. Public sign-up is off unless
// SELF_SIGNUP is set (accounts then come from admin invite links).

import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { passkey } from "@better-auth/passkey";
import { admin, jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/admin/access";

import { ADMIN_ROLES, COOKIE_PREFIX, DEFAULT_ROLE, MAX_PASSWORD, MIN_PASSWORD } from "./config.js";
import { createMailer } from "./mailer.js";

// Permissions checked by Better Auth itself on its /admin/* endpoints.
// The FastAPI backend repeats the role check for its own routes.
export const ac = createAccessControl(defaultStatements);
// No impersonation for any role: every action is done under the person's own identity.
const MANAGE_PEOPLE = {
  user: ["create", "list", "set-role", "ban", "set-password", "get", "update"],
  session: ["list", "revoke", "delete"],
};
export const roles = {
  user: ac.newRole({ user: [], session: [] }),
  admin: ac.newRole(MANAGE_PEOPLE),
  // Which accounts an admin may touch (users only) is enforced in server.js on
  // top of these statements; only a manager may delete an account.
  manager: ac.newRole({ ...MANAGE_PEOPLE, user: [...MANAGE_PEOPLE.user, "delete"] }),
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

// Send an email without making the request wait for it; a failure is logged.
function sendInBackground(sending) {
  Promise.resolve(sending).catch((error) => {
    console.error(`[email] sending failed: ${error?.message ?? error}`);
  });
}

/**
 * OAuth 2.1 for MCP clients (Better Auth's official mcp() plugin), only with MCP_RESOURCE_URL.
 *
 * - Clients register themselves (RFC 7591), as MCP clients expect; they are public
 *   clients, so PKCE is required and no client secret is issued.
 * - The person signs in on the normal sign-in page and approves the client on
 *   /oauth/consent. Nothing is granted without that approval.
 * - Access tokens are JWTs bound to the MCP endpoint (audience = MCP_RESOURCE_URL),
 *   valid MCP_ACCESS_TOKEN_MINUTES, carrying the person's email so the backend applies
 *   their own role and data access. Refresh tokens rotate.
 * - /token (the session JWT endpoint) is disabled so session tokens never share the
 *   signing key with access tokens.
 */
export function mcpPlugins(config) {
  if (!config.mcpResource) return [];
  return [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/login",
      consentPage: "/oauth/consent",
      resource: config.mcpResource,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // Desktop and CLI clients redirect to a loopback address, web connectors to https.
      clientRegistrationDefaultApplicationType: "infer",
      accessTokenExpiresIn: config.mcpAccessTokenMinutes * 60,
      customAccessTokenClaims: ({ user }) => (user ? { email: user.email } : {}),
    }),
  ];
}

export function createAuth(config, db, client) {
  const mailer = createMailer(config);
  return betterAuth({
    ...(config.mcpResource ? { disabledPaths: ["/token"] } : {}),
    appName: "Intent Bot",
    baseURL: config.frontendUrl,
    basePath: "/api/auth",
    secret: config.secret,
    trustedOrigins: [config.frontendUrl],
    database: mongodbAdapter(db, client ? { client } : {}),
    emailAndPassword: {
      enabled: true,
      // Invite-only unless SELF_SIGNUP is on. New accounts always get the
      // "user" role (the admin plugin does not accept a role from sign-up).
      disableSignUp: !config.selfSignup,
      minPasswordLength: MIN_PASSWORD,
      maxPasswordLength: MAX_PASSWORD,
      // A new password ends every existing session of the account.
      revokeSessionsOnPasswordReset: true,
      // A password sign-in is refused (403) until the address is verified;
      // Better Auth then sends a fresh verification link (sendOnSignIn below).
      requireEmailVerification: Boolean(config.emailVerification),
      // "Forgot password": a single-use link by email. The endpoint answers the
      // same whether or not the address has an account (no account enumeration).
      ...(config.emailLinks
        ? {
          resetPasswordTokenExpiresIn: config.passwordResetMinutes * 60,
          // Not awaited, as the Better Auth docs advise: the answer then takes the
          // same time whether or not the address has an account (no timing leak).
          sendResetPassword: async ({ user, url }) => {
            sendInBackground(mailer.link({ kind: "reset", to: user.email, name: user.name, url, minutes: config.passwordResetMinutes }));
          },
          onPasswordReset: async ({ user }) => {
            await config.onPasswordReset?.(user);
          },
        }
        : {}),
    },
    ...(config.emailLinks
      ? {
        emailVerification: {
          sendOnSignUp: Boolean(config.emailVerification),
          sendOnSignIn: Boolean(config.emailVerification),
          autoSignInAfterVerification: true,
          expiresIn: config.verificationMinutes * 60,
          sendVerificationEmail: async ({ user, url }) => {
            sendInBackground(mailer.link({ kind: "verify", to: user.email, name: user.name, url, minutes: config.verificationMinutes }));
          },
          afterEmailVerification: async (user) => {
            await config.onEmailVerified?.(user);
          },
        },
      }
      : {}),
    socialProviders: socialProviders(config),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: trustedProviders(config),
        // The provider's email must be the account's email.
        allowDifferentEmails: false,
        // A provider identity is only attached to an existing password account
        // whose address was verified here first. Otherwise someone could
        // register a victim's address with their own password and wait for the
        // victim's Google sign-in to be linked into that account.
        requireLocalEmailVerified: true,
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
        // Emailed links: few per address per hour, so the endpoint cannot be
        // used to flood someone's inbox or to guess reset tokens.
        "/request-password-reset": { window: 3600, max: 5 },
        "/reset-password": { window: 60, max: 5 },
        "/send-verification-email": { window: 3600, max: 5 },
        "/passkey/verify-authentication": { window: 60, max: 10 },
        // OAuth for MCP clients: registrations and token requests per address.
        "/oauth2/register": { window: 3600, max: 20 },
        "/oauth2/token": { window: 60, max: 30 },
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
        defaultRole: DEFAULT_ROLE,
        adminRoles: ADMIN_ROLES,
        bannedUserMessage: "This account is suspended. Contact your administrator.",
      }),
      // Passkeys (WebAuthn): fingerprint, face or device PIN instead of a password.
      // Bound to the frontend's host name, so they only work on this site.
      // Only with PASSKEYS=true.
      ...(config.passkeys
        ? [passkey({
          rpName: "Intent Bot",
          rpID: new URL(config.frontendUrl).hostname,
          origin: config.frontendUrl,
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        })]
        : []),
      ...mcpPlugins(config),
    ],
  });
}
