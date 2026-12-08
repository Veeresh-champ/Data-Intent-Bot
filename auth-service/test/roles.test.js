// Five-role model: who may create, change, suspend and inspect whom; the
// one-time Super Admin bootstrap; sign-in activity for the admin console.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import { normalizeRole, ROLES } from "../src/config.js";
import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3996";
const INTERNAL = "test-internal-secret-0123456789abcdefghij";
const SECRET = "test-better-auth-secret-0123456789abcdefghijkl";
const MONGO = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017";
const DB = "intentbot_test_auth_roles";
const config = {
  port: 0,
  host: "127.0.0.1",
  secret: SECRET,
  internalSecret: INTERNAL,
  mongodbUri: MONGO,
  authDb: DB,
  frontendUrl: FRONTEND,
  secureCookies: false,
  sessionHours: 8,
  inviteHours: 72,
  resetLinkHours: 24,
  loginMaxFailures: 10,
  loginLockoutMinutes: 15,
};
const PASSWORD = "a-long-password-1";

let app;
let base;
let ip = 10;
const cookies = {};

before(async () => {
  app = await createApp(config);
  await app.db.dropDatabase();
  await app.onboarding.ensureIndexes();
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.db.dropDatabase();
  await app.close();
});

function call(path, { method = "GET", body, cookie, internal = true } = {}) {
  const headers = { "content-type": "application/json", origin: FRONTEND, "x-forwarded-for": `10.1.0.${ip++}` };
  if (cookie) headers.cookie = cookie;
  if (internal) headers["x-internal-secret"] = INTERNAL;
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function post(path, cookie, body) {
  return call(path, { method: "POST", cookie, body });
}

async function join(name, role, email) {
  const invite = await app.onboarding.createInvite({ name, role, createdBy: "test" });
  const response = await call("/api/auth/onboarding/accept", {
    method: "POST", internal: false, body: { token: new URL(invite.url).hash.slice(1), email, password: PASSWORD },
  });
  assert.equal(response.status, 200, `${email} could not join`);
  cookies[role] = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return cookies[role];
}

async function roleOf(email) {
  return (await app.db.collection("user").findOne({ email })).role;
}

test("the five roles exist, lowest to highest; old names map to the new ones", () => {
  assert.deepEqual(ROLES, ["viewer", "analyst", "data_manager", "admin", "super_admin"]);
  assert.equal(normalizeRole("manager"), "data_manager");
  assert.equal(normalizeRole("admin"), "admin");
  // An unknown or missing role never becomes a powerful one.
  assert.equal(normalizeRole("owner"), "viewer");
  assert.equal(normalizeRole(undefined), "viewer");
});

test("every role can be invited from the server shell and signs in with that role", async () => {
  for (const role of ROLES) {
    const cookie = await join(`Person ${role}`, role, `${role}@example.com`);
    const session = await (await call("/internal/session", { cookie })).json();
    assert.equal(session.user.role, role);
  }
});

test("registering never makes an administrator: sign-up is closed and takes no role", async () => {
  const response = await call("/api/auth/sign-up/email", {
    method: "POST", internal: false, body: { email: "first@example.com", password: PASSWORD, name: "First", role: "super_admin" },
  });
  assert.notEqual(response.status, 200);
  assert.equal(await app.db.collection("user").countDocuments({ email: "first@example.com" }), 0);
});

test("viewer and analyst cannot reach the people endpoints; data manager can only read", async () => {
  for (const role of ["viewer", "analyst"]) {
    assert.equal((await call("/internal/users", { cookie: cookies[role] })).status, 403);
    assert.equal((await call("/internal/invites", { cookie: cookies[role] })).status, 403);
    assert.equal((await post("/internal/events", cookies[role], {})).status, 403);
    assert.equal((await post("/internal/events/summary", cookies[role], { days: 7 })).status, 403);
  }
  const manager = cookies.data_manager;
  assert.equal((await call("/internal/users", { cookie: manager })).status, 200);
  assert.equal((await call("/internal/invites", { cookie: manager })).status, 200);
  assert.equal((await post("/internal/events", manager, {})).status, 200);
  for (const [path, body] of [
    ["/internal/invites", { name: "X", role: "viewer" }],
    ["/internal/users/role", { email: "viewer@example.com", role: "analyst" }],
    ["/internal/users/ban", { email: "viewer@example.com" }],
    ["/internal/users/revoke-sessions", { email: "viewer@example.com" }],
    ["/internal/users/reset-link", { email: "viewer@example.com" }],
    ["/internal/users/sessions", { email: "viewer@example.com" }],
  ]) {
    assert.equal((await post(path, manager, body)).status, 403, `${path} should be refused for a data manager`);
  }
});

test("an admin manages people below admin, and nothing at admin level or above", async () => {
  const admin = cookies.admin;
  // Allowed: roles below admin.
  assert.equal((await post("/internal/users/role", admin, { email: "viewer@example.com", role: "data_manager" })).status, 200);
  assert.equal(await roleOf("viewer@example.com"), "data_manager");
  assert.equal((await post("/internal/users/role", admin, { email: "viewer@example.com", role: "viewer" })).status, 200);
  assert.equal((await post("/internal/invites", admin, { name: "New Analyst", role: "analyst" })).status, 201);

  // Refused: handing out admin or super admin, in a role change or an invite.
  for (const role of ["admin", "super_admin"]) {
    assert.equal((await post("/internal/users/role", admin, { email: "analyst@example.com", role })).status, 403);
    assert.equal((await post("/internal/invites", admin, { name: "Sneaky", role })).status, 403);
  }
  assert.equal(await roleOf("analyst@example.com"), "analyst");

  // Refused: touching a super admin in any way.
  for (const [path, body] of [
    ["/internal/users/role", { email: "super_admin@example.com", role: "viewer" }],
    ["/internal/users/ban", { email: "super_admin@example.com" }],
    ["/internal/users/revoke-sessions", { email: "super_admin@example.com" }],
    ["/internal/users/reset-link", { email: "super_admin@example.com" }],
    ["/internal/users/sessions", { email: "super_admin@example.com" }],
  ]) {
    assert.equal((await post(path, admin, body)).status, 403, `${path} on a super admin should be refused`);
  }
  assert.equal(await roleOf("super_admin@example.com"), "super_admin");
  assert.equal((await call("/internal/session", { cookie: cookies.super_admin })).status, 200);
  // Two-step sign-in was removed: its admin reset endpoint no longer exists.
  assert.equal((await post("/internal/users/reset-mfa", admin, { email: "analyst@example.com" })).status, 404);

  // Refused: changing their own account (no self-promotion, no self-lockout).
  assert.equal((await post("/internal/users/role", admin, { email: "admin@example.com", role: "super_admin" })).status, 400);
  assert.equal((await post("/internal/users/ban", admin, { email: "admin@example.com" })).status, 400);
  assert.equal(await roleOf("admin@example.com"), "admin");

  // Unknown roles are refused for everyone.
  assert.equal((await post("/internal/users/role", admin, { email: "analyst@example.com", role: "owner" })).status, 422);
});

test("a super admin appoints and manages administrators", async () => {
  const root = cookies.super_admin;
  assert.equal((await post("/internal/users/role", root, { email: "analyst@example.com", role: "admin" })).status, 200);
  assert.equal(await roleOf("analyst@example.com"), "admin");
  assert.equal((await post("/internal/users/role", root, { email: "analyst@example.com", role: "analyst" })).status, 200);
  const invite = await post("/internal/invites", root, { name: "Second Root", role: "super_admin" });
  assert.equal(invite.status, 201);
  assert.equal((await invite.json()).role, "super_admin");
  assert.equal((await post("/internal/users/role", root, { email: "super_admin@example.com", role: "viewer" })).status, 400);
});

test("people list: last sign-in, signed-in devices and verification, never a secret", async () => {
  const response = await call("/internal/users", { cookie: cookies.admin });
  const text = await response.text();
  const { users } = JSON.parse(text);
  const analyst = users.find((u) => u.email === "analyst@example.com");
  assert.equal(analyst.role, "analyst");
  assert.equal(analyst.email_verified, false);
  assert.ok(analyst.active_sessions >= 1);
  assert.ok(!Number.isNaN(Date.parse(analyst.last_login_at)));
  assert.ok(!/password|token|secret/i.test(text), "the people list must not carry credentials");
});

test("signed-in devices of one person are listed without the session token", async () => {
  const response = await post("/internal/users/sessions", cookies.admin, { email: "analyst@example.com" });
  assert.equal(response.status, 200);
  const { sessions } = await response.json();
  assert.ok(sessions.length >= 1);
  const stored = await app.db.collection("session").find({}).toArray();
  for (const session of sessions) {
    assert.deepEqual(Object.keys(session).sort(), ["created_at", "expires_at", "id", "ip", "user_agent"]);
    assert.ok(!stored.some((row) => row.token === session.id), "the session token left the service");
  }
  // Signing the person out ends them all.
  assert.equal((await post("/internal/users/revoke-sessions", cookies.admin, { email: "analyst@example.com" })).status, 200);
  assert.equal((await call("/internal/session", { cookie: cookies.analyst })).status, 401);
  assert.equal((await (await post("/internal/users/sessions", cookies.admin, { email: "analyst@example.com" })).json()).sessions.length, 0);
});

test("sign-in activity: searchable, paginated, summarised per day", async () => {
  const failed = await call("/api/auth/sign-in/email", {
    method: "POST", internal: false, body: { email: "viewer@example.com", password: "not-the-password" },
  });
  assert.equal(failed.status, 401);

  const page = await (await post("/internal/events", cookies.data_manager, { page: 1, page_size: 5 })).json();
  assert.equal(page.events.length, 5);
  assert.equal(page.page_size, 5);
  assert.ok(page.total > 5 && page.pages > 1);
  assert.ok(page.actions.includes("invite.accept") && page.actions.includes("user.role"));
  assert.ok(Date.parse(page.events[0].at) >= Date.parse(page.events[4].at), "newest first");

  const byPerson = await (await post("/internal/events", cookies.admin, { email: "Viewer@Example.com", action: "login.failed" })).json();
  assert.equal(byPerson.total, 1);
  assert.equal(byPerson.events[0].email, "viewer@example.com");
  const roles = await (await post("/internal/events", cookies.admin, { action: "user." })).json();
  assert.ok(roles.total >= 4 && roles.events.every((event) => event.action.startsWith("user.")));
  const change = roles.events.find((event) => event.action === "user.role" && event.details.role === "admin");
  assert.equal(change.details.from, "analyst");
  assert.equal(change.actor, "super_admin@example.com");
  const future = await (await post("/internal/events", cookies.admin, { date_from: "2999-01-01" })).json();
  assert.equal(future.total, 0);

  const summary = await (await post("/internal/events/summary", cookies.admin, { days: 7 })).json();
  assert.equal(summary.series.length, 7);
  assert.equal(summary.signups, ROLES.length);
  assert.equal(summary.failed, 1);
  assert.equal(summary.series.reduce((sum, day) => sum + day.signups, 0), summary.signups);
  assert.ok(!JSON.stringify(page).includes(PASSWORD));
});

test("starting the service renames roles of the three-role model", async () => {
  await app.db.collection("user").updateOne({ email: "data_manager@example.com" }, { $set: { role: "manager" } });
  const again = await createApp(config);
  try {
    assert.equal(await roleOf("data_manager@example.com"), "data_manager");
  } finally {
    await again.close();
  }
});

function bootstrap(...args) {
  const script = fileURLToPath(new URL("../scripts/bootstrap-super-admin.js", import.meta.url));
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      BETTER_AUTH_SECRET: SECRET,
      AUTH_INTERNAL_SECRET: INTERNAL,
      MONGODB_URI: MONGO,
      MONGODB_AUTH_DB: DB,
      MONGODB_APP_DB: "",
      FRONTEND_URL: FRONTEND,
    },
  });
}

test("bootstrap command: promotes an existing account once, from the server shell only", async () => {
  // Already has a super admin: refused.
  const refused = bootstrap("--email", "analyst@example.com");
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(await roleOf("analyst@example.com"), "analyst");

  // Unknown account and missing argument.
  assert.equal(bootstrap("--email", "nobody@example.com").status, 1);
  assert.equal(bootstrap().status, 2);

  // A workspace without a super admin (upgraded from the old model).
  await app.db.collection("user").updateMany({ role: "super_admin" }, { $set: { role: "admin" } });
  const promoted = bootstrap("--email", "Analyst@Example.com");
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(await roleOf("analyst@example.com"), "super_admin");
  const event = await app.db.collection("qc_auth_events").findOne({ action: "user.role", actor: "server-shell" });
  assert.equal(event.email, "analyst@example.com");
  assert.equal(event.details.bootstrap, true);

  // Running it again changes nothing and is not an error.
  assert.equal(bootstrap("--email", "analyst@example.com").status, 0);
  assert.equal(await app.db.collection("user").countDocuments({ role: "super_admin" }), 1);
});
