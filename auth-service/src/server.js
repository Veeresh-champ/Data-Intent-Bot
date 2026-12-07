// HTTP entry point of the auth service.
//
//   /api/auth/*                    Better Auth (sign-in, sign-out, session, password change)
//   /api/auth/onboarding/*         invite and password links (public, single use)
//   /internal/*                    called only by the FastAPI backend, with AUTH_INTERNAL_SECRET
//   /healthz                       liveness + MongoDB ping
//
// The browser reaches /api/auth/* through the Next.js proxy on the same origin.
// /internal/* is not proxied by the frontend and also requires the shared secret.

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

import { MongoClient } from "mongodb";

import { createAuth, enabledProviders } from "./auth.js";
import { loadConfig, ROLES } from "./config.js";
import { checkSmtp } from "./mailer.js";
import { cleanName, Onboarding, OnboardingError, validateEmail, validatePassword } from "./onboarding.js";

const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function json(res, status, body, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...extra });
  res.end(JSON.stringify(body));
}

function fail(res, status, code, message) {
  json(res, status, { error: { code, message } });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new OnboardingError(413, "too_large", "Request body too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(buffer) {
  if (!buffer.length) return {};
  try {
    const value = JSON.parse(buffer.toString("utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    throw new OnboardingError(400, "bad_json", "Invalid JSON body.");
  }
}

function headersFrom(req) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
    else headers.set(key, value);
  }
  return headers;
}

function clientIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf) return cf;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress ?? null;
}

async function sendWebResponse(res, response, extraHeaders = {}) {
  const headers = { ...SECURITY_HEADERS, ...extraHeaders };
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") headers[key] = value;
  });
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function createApp(config = loadConfig()) {
  const client = new MongoClient(config.mongodbUri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(config.authDb);
  // Transactions need a replica set or sharded cluster (MongoDB Atlas always is).
  // A standalone server (local development) gets no transactions.
  const hello = await client.db("admin").command({ hello: 1 });
  const transactions = Boolean(hello.setName || hello.msg === "isdbgrid");
  const auth = createAuth(config, db, transactions ? client : undefined);
  const onboarding = new Onboarding(db, config);
  await onboarding.ensureIndexes();
  const authContext = await auth.$context;
  if (config.emailCode && config.emailCodeRequired) {
    // Every existing account also gets the emailed code from now on.
    await db.collection("user").updateMany({ twoFactorEnabled: { $ne: true } }, { $set: { twoFactorEnabled: true } });
  } else {
    // The emailed code is not required after a password: accounts that only
    // had it (no authenticator app set up) sign in with the password alone,
    // or choose "Email me a code" instead.
    const withApp = await db.collection("twoFactor").distinct("userId");
    await db.collection("user").updateMany(
      { twoFactorEnabled: true, _id: { $nin: withApp } },
      { $set: { twoFactorEnabled: false } });
  }

  // Same-origin check for the public onboarding POSTs (Better Auth does its
  // own for its endpoints).
  function originAllowed(req) {
    const origin = req.headers.origin;
    return !origin || origin.replace(/\/+$/, "") === config.frontendUrl;
  }

  async function sessionFor(headers) {
    const result = await auth.api.getSession({ headers });
    if (!result?.user || result.user.banned) return null;
    return result;
  }

  async function requireAdminSession(headers, allowed = ["admin"]) {
    const result = await sessionFor(headers);
    if (!result) throw new OnboardingError(401, "unauthenticated", "Sign in again.");
    if (!allowed.includes(result.user.role)) {
      throw new OnboardingError(403, "forbidden", "Administrators only.");
    }
    return result;
  }

  async function userByEmail(email) {
    const found = await authContext.internalAdapter.findUserByEmail(validateEmail(email));
    if (!found?.user) throw new OnboardingError(404, "not_found", "User not found.");
    return found.user;
  }

  function publicUser(user) {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role || "analyst",
      banned: Boolean(user.banned),
      two_factor: Boolean(user.twoFactorEnabled),
      created_at: user.createdAt ? new Date(user.createdAt).toISOString() : null,
    };
  }

  // ---------------- /internal (backend only) ----------------

  async function handleInternal(req, res, url) {
    if (!safeEqual(req.headers["x-internal-secret"], config.internalSecret)) {
      return fail(res, 401, "unauthorized", "Missing or wrong internal secret.");
    }
    const headers = headersFrom(req);
    headers.delete("x-internal-secret");
    const path = url.pathname;
    const body = req.method === "POST" ? parseJson(await readBody(req)) : {};

    if (path === "/internal/session" && req.method === "GET") {
      const result = await sessionFor(headers);
      if (!result) return fail(res, 401, "unauthenticated", "No valid session.");
      return json(res, 200, {
        user: publicUser(result.user),
        session: { id: result.session.id, expires_at: new Date(result.session.expiresAt).toISOString() },
      });
    }

    if (path === "/internal/invites" && req.method === "GET") {
      await requireAdminSession(headers, ["admin", "manager"]);
      return json(res, 200, { invites: await onboarding.listInvites() });
    }

    if (path === "/internal/invites" && req.method === "POST") {
      const { user } = await requireAdminSession(headers);
      return json(res, 201, await onboarding.createInvite({ name: body.name, role: body.role, createdBy: user.email }));
    }

    const inviteMatch = path.match(/^\/internal\/invites\/([a-f0-9]{24})$/);
    if (inviteMatch && req.method === "DELETE") {
      const { user } = await requireAdminSession(headers);
      await onboarding.revokeInvite(inviteMatch[1], user.email);
      return json(res, 200, { ok: true });
    }

    if (path === "/internal/users" && req.method === "GET") {
      await requireAdminSession(headers, ["admin", "manager"]);
      const result = await auth.api.listUsers({ headers, query: { limit: 500, sortBy: "createdAt", sortDirection: "desc" } });
      const passkeys = new Map();
      for (const row of !config.passkeys ? [] : await db.collection("passkey").aggregate([{ $group: { _id: "$userId", n: { $sum: 1 } } }]).toArray()) {
        passkeys.set(String(row._id), row.n);
      }
      return json(res, 200, {
        users: (result?.users ?? []).map((u) => ({ ...publicUser(u), passkeys: passkeys.get(String(u.id)) ?? 0 })),
      });
    }

    const userAction = path.match(/^\/internal\/users\/(role|ban|unban|revoke-sessions|reset-link|reset-mfa)$/);
    if (userAction && req.method === "POST") {
      const { user: admin } = await requireAdminSession(headers);
      const target = await userByEmail(body.email);
      const action = userAction[1];
      const ip = clientIp(req);

      if (action === "role") {
        if (!ROLES.includes(body.role)) throw new OnboardingError(422, "invalid_role", "Unknown role.");
        await auth.api.setRole({ headers, body: { userId: target.id, role: body.role } });
        await onboarding.record("user.role", { email: target.email, actor: admin.email, ip, details: { role: body.role } });
        return json(res, 200, { ok: true });
      }
      if (action === "ban") {
        await auth.api.banUser({ headers, body: { userId: target.id, banReason: cleanName(body.reason) || undefined } });
        await onboarding.record("user.ban", { email: target.email, actor: admin.email, ip });
        return json(res, 200, { ok: true });
      }
      if (action === "unban") {
        await auth.api.unbanUser({ headers, body: { userId: target.id } });
        await onboarding.record("user.unban", { email: target.email, actor: admin.email, ip });
        return json(res, 200, { ok: true });
      }
      if (action === "revoke-sessions") {
        await auth.api.revokeUserSessions({ headers, body: { userId: target.id } });
        await onboarding.record("user.sessions_revoke", { email: target.email, actor: admin.email, ip });
        return json(res, 200, { ok: true });
      }
      if (action === "reset-mfa") {
        // Lost phone: remove the authenticator, backup codes and passkeys, and
        // sign the person out everywhere. They sign in with their password and
        // can set up MFA again in Settings.
        const where = [{ field: "userId", value: target.id }];
        await authContext.adapter.deleteMany({ model: "twoFactor", where });
        if (config.passkeys) await authContext.adapter.deleteMany({ model: "passkey", where });
        // With required emailed codes the second step stays on (by email).
        await authContext.internalAdapter.updateUser(target.id, { twoFactorEnabled: Boolean(config.emailCode && config.emailCodeRequired) });
        await authContext.internalAdapter.deleteUserSessions(target.id);
        await onboarding.record("user.mfa_reset", { email: target.email, actor: admin.email, ip });
        return json(res, 200, { ok: true });
      }
      // reset-link
      return json(res, 201, await onboarding.createResetLink({ userId: target.id, email: target.email, createdBy: admin.email }));
    }

    return fail(res, 404, "not_found", "Unknown internal endpoint.");
  }

  // ---------------- /api/auth/onboarding (public) ----------------

  async function handleOnboarding(req, res, url) {
    const path = url.pathname.replace(/^\/api\/auth\/onboarding/, "");
    const ip = clientIp(req);
    if (req.method === "POST" && !originAllowed(req)) {
      return fail(res, 403, "forbidden_origin", "Cross-site request blocked.");
    }

    if (path === "/providers" && req.method === "GET") {
      // Public: which "Continue with ..." buttons the sign-in page shows.
      return json(res, 200, {
        providers: enabledProviders(config),
        self_signup: Boolean(config.selfSignup),
        passkeys: Boolean(config.passkeys),
        email_code: Boolean(config.emailCode),
        email_code_required: Boolean(config.emailCode && config.emailCodeRequired),
      });
    }

    if (path === "/password" && (req.method === "GET" || req.method === "POST")) {
      // Settings -> Security: does this account have a password? People who
      // joined with an emailed code have none and may set one here (needed for
      // the authenticator app). Changing an existing one goes through
      // Better Auth's /change-password, which asks for the current password.
      const headers = headersFrom(req);
      const current = await sessionFor(headers);
      if (!current) throw new OnboardingError(401, "unauthenticated", "Sign in again.");
      const account = await authContext.internalAdapter.findCredentialAccount(current.user.id);
      if (req.method === "GET") return json(res, 200, { has_password: Boolean(account?.password) });
      const body = parseJson(await readBody(req));
      const newPassword = validatePassword(body.password);
      if (account?.password) throw new OnboardingError(409, "password_set", "You already have a password. Use Change password.");
      await auth.api.setPassword({ body: { newPassword }, headers });
      await onboarding.record("user.password_set", { email: current.user.email, ip });
      return json(res, 200, { has_password: true });
    }

    if (path === "/invite" && req.method === "POST") {
      // Inspect: token in the body, never in the URL.
      const body = parseJson(await readBody(req));
      return json(res, 200, await onboarding.inspectInvite(body.token));
    }

    if (path === "/accept" && req.method === "POST") {
      const body = parseJson(await readBody(req));
      const email = validateEmail(body.email);
      const password = validatePassword(body.password);
      const invite = await onboarding.claimInvite(body.token, email);
      const name = cleanName(body.name) || invite.name;
      try {
        await auth.api.createUser({ body: { email, password, name, role: invite.role } });
      } catch (error) {
        await onboarding.releaseInvite(invite._id);
        const message = String(error?.body?.message ?? error?.message ?? "");
        if (/already exists/i.test(message)) {
          throw new OnboardingError(409, "email_taken", "An account with this email already exists. Sign in instead.");
        }
        throw error;
      }
      await onboarding.record("invite.accept", { email, ip, details: { role: invite.role } });
      // Sign the new user in straight away.
      const response = await auth.api.signInEmail({
        body: { email, password },
        headers: headersFrom(req),
        asResponse: true,
      });
      return sendWebResponse(res, response);
    }

    if (path === "/reset" && req.method === "POST") {
      const body = parseJson(await readBody(req));
      if (body.password === undefined) {
        return json(res, 200, await onboarding.inspectResetLink(body.token));
      }
      const password = validatePassword(body.password);
      const link = await onboarding.claimResetLink(body.token);
      try {
        const hash = await authContext.password.hash(password);
        const accounts = await authContext.internalAdapter.findAccounts(link.user_id);
        if (accounts.some((account) => account.providerId === "credential")) {
          await authContext.internalAdapter.updatePassword(link.user_id, hash);
        } else {
          await authContext.internalAdapter.linkAccount({
            userId: link.user_id,
            providerId: "credential",
            accountId: link.user_id,
            password: hash,
          });
        }
        // Every existing session of this person ends.
        await authContext.internalAdapter.deleteUserSessions(link.user_id);
        await onboarding.clearFailures(link.email);
      } catch (error) {
        await onboarding.releaseResetLink(link._id);
        throw error;
      }
      await onboarding.record("password_link.use", { email: link.email, ip });
      return json(res, 200, { ok: true, email: link.email });
    }

    return fail(res, 404, "not_found", "Unknown onboarding endpoint.");
  }

  // ---------------- Better Auth ----------------

  // Endpoints the browser must not call directly. Account administration goes
  // through the backend (/api/admin/*), which forwards to /internal/*.
  const BLOCKED = [/^\/api\/auth\/admin\//, /^\/api\/auth\/delete-user/,
    // A required emailed code is a workspace rule, so people cannot switch it off.
    ...(config.emailCode && config.emailCodeRequired ? [/^\/api\/auth\/two-factor\/disable/] : []),
    // Only the passwordless sign-in part of the email-code plugin is used.
    /^\/api\/auth\/email-otp\/(check-verification-otp|verify-email|request-password-reset|reset-password|request-email-change|change-email)/,
    /^\/api\/auth\/forget-password\//,
    /^\/api\/auth\/change-email/, /^\/api\/auth\/request-password-reset/, /^\/api\/auth\/reset-password/,
    ...(config.selfSignup ? [] : [/^\/api\/auth\/sign-up\//])];

  async function handleBetterAuth(req, res, url) {
    if (BLOCKED.some((pattern) => pattern.test(url.pathname))) {
      return fail(res, 404, "not_found", "Not found.");
    }
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    if (url.pathname === "/api/auth/email-otp/send-verification-otp") {
      let type = null;
      try {
        type = parseJson(body).type;
      } catch {
        type = null;
      }
      if (type !== "sign-in") return fail(res, 400, "bad_request", "Only sign-in codes can be requested.");
    }
    const signIn = url.pathname === "/api/auth/sign-in/email" && req.method === "POST";
    const signUp = url.pathname === "/api/auth/sign-up/email" && req.method === "POST";
    let email = null;
    if (signIn || signUp) {
      try {
        email = String(parseJson(body).email ?? "").trim().toLowerCase() || null;
      } catch {
        email = null;
      }
    }
    if (signIn) {
      if (email) {
        const locked = await onboarding.lockedFor(email);
        if (locked) {
          await onboarding.record("login.locked", { email, ip: clientIp(req) });
          return json(res, 429, {
            code: "ACCOUNT_LOCKED",
            message: `Too many failed attempts. Try again in ${Math.ceil(locked / 60)} minute(s).`,
          }, { "retry-after": String(locked) });
        }
      }
    }

    const request = new Request(new URL(url.pathname + url.search, config.frontendUrl), {
      method: req.method,
      headers: headersFrom(req),
      body: body && body.length ? body : undefined,
    });
    const response = await auth.handler(request);

    if (signIn && email) {
      if (response.status === 200) {
        // The password was right. With MFA on, no session exists yet: the
        // response asks for the second step (twoFactorRedirect).
        let pending = false;
        try {
          pending = Boolean((await response.clone().json())?.twoFactorRedirect);
        } catch {
          pending = false;
        }
        await onboarding.clearFailures(email);
        await onboarding.record(pending ? "login.mfa_required" : "login.success", { email, ip: clientIp(req) });
      } else if (response.status === 401 || response.status === 403) {
        const nowLocked = await onboarding.registerFailure(email);
        await onboarding.record(nowLocked ? "login.lockout" : "login.failed", { email, ip: clientIp(req) });
      }
    }
    if (response.status === 200 && ["/api/auth/two-factor/verify-totp", "/api/auth/two-factor/verify-backup-code",
      "/api/auth/two-factor/verify-otp", "/api/auth/sign-in/email-otp",
      "/api/auth/passkey/verify-authentication"].includes(url.pathname)) {
      await onboarding.record(url.pathname.includes("passkey") ? "login.passkey" : "login.mfa_success", { ip: clientIp(req) });
    }
    if (url.pathname === "/api/auth/sign-up/email" && response.status === 200) {
      await onboarding.record("signup", { email: email ?? null, ip: clientIp(req) });
    }
    if (url.pathname === "/api/auth/sign-out") {
      await onboarding.record("logout", { ip: clientIp(req) });
    }
    return sendWebResponse(res, response);
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://internal");
    try {
      if (url.pathname === "/healthz") {
        await db.command({ ping: 1 });
        return json(res, 200, { ok: true });
      }
      if (url.pathname.startsWith("/internal/")) return await handleInternal(req, res, url);
      if (url.pathname.startsWith("/api/auth/onboarding/")) return await handleOnboarding(req, res, url);
      if (url.pathname.startsWith("/api/auth/")) return await handleBetterAuth(req, res, url);
      return fail(res, 404, "not_found", "Not found.");
    } catch (error) {
      if (error instanceof OnboardingError) return fail(res, error.status, error.code, error.message);
      // Better Auth APIError (thrown by auth.api.* calls)
      const status = Number(error?.statusCode ?? error?.status) || 0;
      if (status >= 400 && status < 500) {
        return fail(res, status, error?.body?.code ?? "request_failed", error?.body?.message ?? "Request refused.");
      }
      console.error("auth-service error:", error);
      return fail(res, 500, "internal_error", "Something went wrong.");
    }
  }

  const server = createServer((req, res) => {
    handle(req, res);
  });

  return {
    server,
    auth,
    db,
    onboarding,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await client.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadConfig();
  if (config.emailCode && config.smtp) {
    const problem = await checkSmtp(config.smtp);
    if (problem && !config.emailCodeRequired) {
      // Codes are only a choice here: hide that choice, keep password sign-in.
      config.emailCode = false;
      console.warn(`[email] SMTP login failed (${problem}).`);
      console.warn("[email] \"Email me a code\" is hidden; people sign in with their password. Fix SMTP_* in auth-service/.env and restart.");
    } else if (problem) {
      console.warn(`[email] SMTP login failed (${problem}). EMAIL_CODE_REQUIRED=true, so sign-in codes cannot be delivered until SMTP_* is fixed.`);
    }
  }
  const app = await createApp(config);
  app.server.listen(config.port, config.host, () => {
    console.log(`auth-service listening on http://${config.host}:${config.port}`);
  });
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
