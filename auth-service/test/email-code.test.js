// EMAIL_CODE_SIGNIN=true: every email + password sign-in needs a 6-digit code
// sent to that email address. The mailer is replaced by a fake that keeps the
// last code per address.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3996";
const INTERNAL = "test-internal-secret-0123456789abcdefghij";
const PASSWORD = "correct-horse-battery";
const outbox = new Map();
const config = {
  port: 0,
  host: "127.0.0.1",
  secret: "test-better-auth-secret-0123456789abcdefghijkl",
  internalSecret: INTERNAL,
  mongodbUri: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
  authDb: "intentbot_test_auth_code",
  frontendUrl: FRONTEND,
  secureCookies: false,
  sessionHours: 8,
  inviteHours: 72,
  resetLinkHours: 24,
  loginMaxFailures: 10,
  loginLockoutMinutes: 15,
  selfSignup: true,
  emailCode: true,
  emailCodeRequired: true,
  emailCodeMinutes: 10,
  sendMail: async ({ to, code, minutes }) => { outbox.set(to, { code, minutes }); },
};

let app;
let base;
let ip = 10;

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

function call(path, { method = "GET", body, cookie, internal = false } = {}) {
  const headers = { "content-type": "application/json", origin: FRONTEND, "x-forwarded-for": `10.3.0.${ip++}` };
  if (cookie) headers.cookie = cookie;
  if (internal) headers["x-internal-secret"] = INTERNAL;
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const cookieFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const session = async (cookie) => (await call("/api/auth/get-session", { cookie })).json();

async function signInWithCode(email) {
  const first = await call("/api/auth/sign-in/email", { method: "POST", body: { email, password: PASSWORD } });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.twoFactorRedirect, true);
  assert.ok(body.twoFactorMethods.includes("otp"));
  const challenge = cookieFrom(first);
  outbox.delete(email);
  const sent = await call("/api/auth/two-factor/send-otp", { method: "POST", cookie: challenge, body: {} });
  assert.equal(sent.status, 200);
  const mail = outbox.get(email);
  assert.match(mail.code, /^\d{6}$/);
  assert.equal(mail.minutes, 10);
  const verified = await call("/api/auth/two-factor/verify-otp", { method: "POST", cookie: challenge, body: { code: mail.code } });
  return { challenge, verified, code: mail.code };
}

test("the sign-in page is told codes are emailed", async () => {
  assert.equal((await (await call("/api/auth/onboarding/providers")).json()).email_code, true);
});

test("sign-up creates the account but no session; the emailed code signs in", async () => {
  const signup = await call("/api/auth/sign-up/email", { method: "POST", body: { name: "Ola", email: "ola@example.test", password: PASSWORD } });
  assert.equal(signup.status, 200);
  assert.equal(await session(cookieFrom(signup)), null);
  const { verified } = await signInWithCode("ola@example.test");
  assert.equal(verified.status, 200);
  assert.equal((await session(cookieFrom(verified))).user.email, "ola@example.test");
});

test("password alone gives no session; a wrong code is refused; a code works once", async () => {
  const first = await call("/api/auth/sign-in/email", { method: "POST", body: { email: "ola@example.test", password: PASSWORD } });
  assert.equal(await session(cookieFrom(first)), null);
  const challenge = cookieFrom(first);
  await call("/api/auth/two-factor/send-otp", { method: "POST", cookie: challenge, body: {} });
  const code = outbox.get("ola@example.test").code;
  const wrong = await call("/api/auth/two-factor/verify-otp", { method: "POST", cookie: challenge, body: { code: code === "000000" ? "111111" : "000000" } });
  assert.notEqual(wrong.status, 200);
  const right = await call("/api/auth/two-factor/verify-otp", { method: "POST", cookie: challenge, body: { code } });
  assert.equal(right.status, 200);
  const again = await call("/api/auth/two-factor/verify-otp", { method: "POST", cookie: challenge, body: { code } });
  assert.notEqual(again.status, 200);
});

test("a code cannot be requested without the password step", async () => {
  const response = await call("/api/auth/two-factor/send-otp", { method: "POST", body: {} });
  assert.notEqual(response.status, 200);
});

test("people cannot switch the emailed code off", async () => {
  const { verified } = await signInWithCode("ola@example.test");
  const response = await call("/api/auth/two-factor/disable", { method: "POST", cookie: cookieFrom(verified), body: { password: PASSWORD } });
  assert.equal(response.status, 404);
});

test("invite links: accepting asks for the emailed code before the first session", async () => {
  const invite = await app.onboarding.createInvite({ name: "Ivy", role: "admin", createdBy: "test" });
  const accept = await call("/api/auth/onboarding/accept", {
    method: "POST", body: { token: new URL(invite.url).hash.slice(1), email: "ivy@example.test", password: PASSWORD },
  });
  assert.equal(accept.status, 200);
  assert.equal((await accept.json()).twoFactorRedirect, true);
  const challenge = cookieFrom(accept);
  await call("/api/auth/two-factor/send-otp", { method: "POST", cookie: challenge, body: {} });
  const done = await call("/api/auth/two-factor/verify-otp", { method: "POST", cookie: challenge, body: { code: outbox.get("ivy@example.test").code } });
  assert.equal(done.status, 200);
  const admin = cookieFrom(done);
  // Reset MFA keeps the emailed code on.
  const reset = await call("/internal/users/reset-mfa", { method: "POST", internal: true, cookie: admin, body: { email: "ola@example.test" } });
  assert.equal(reset.status, 200);
  const after = await call("/api/auth/sign-in/email", { method: "POST", body: { email: "ola@example.test", password: PASSWORD } });
  assert.equal((await after.json()).twoFactorRedirect, true);
});

test("passwordless: email -> code -> signed in (like other AI assistants)", async () => {
  outbox.delete("ola@example.test");
  const send = await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email: "ola@example.test", type: "sign-in" } });
  assert.equal(send.status, 200);
  const { code } = outbox.get("ola@example.test");
  const wrong = await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email: "ola@example.test", otp: code === "000000" ? "111111" : "000000" } });
  assert.notEqual(wrong.status, 200);
  const done = await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email: "ola@example.test", otp: code } });
  assert.equal(done.status, 200);
  assert.equal((await session(cookieFrom(done))).user.email, "ola@example.test");
  const reuse = await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email: "ola@example.test", otp: code } });
  assert.notEqual(reuse.status, 200);
});

test("passwordless sign-up: a new address gets a standard account, never a chosen role", async () => {
  await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email: "neo@example.test", type: "sign-in" } });
  const done = await call("/api/auth/sign-in/email-otp", {
    method: "POST", body: { email: "neo@example.test", otp: outbox.get("neo@example.test").code, name: "Neo", role: "admin" },
  });
  if (done.status === 200) {
    const me = await (await call("/internal/session", { internal: true, cookie: cookieFrom(done) })).json();
    assert.equal(me.user.role, "analyst");
    assert.equal(me.user.email, "neo@example.test");
  } else {
    assert.equal(done.status, 400);
  }
});

test("only sign-in codes can be requested; reset and email-change routes are closed", async () => {
  const verify = await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email: "ola@example.test", type: "forget-password" } });
  assert.equal(verify.status, 400);
  for (const path of ["/api/auth/email-otp/reset-password", "/api/auth/email-otp/change-email", "/api/auth/forget-password/email-otp"]) {
    assert.equal((await call(path, { method: "POST", body: {} })).status, 404, path);
  }
});

test("an emailed code proves the inbox: passwordless sign-in later keeps the password and other sessions", async () => {
  const email = "pia@example.test";
  const signup = await call("/api/auth/sign-up/email", { method: "POST", body: { name: "Pia", email, password: PASSWORD } });
  assert.equal(signup.status, 200);
  const { verified } = await signInWithCode(email);
  assert.equal(verified.status, 200);
  const laptop = cookieFrom(verified);
  assert.equal((await session(laptop)).user.emailVerified, true);

  outbox.delete(email);
  await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" } });
  const phone = await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp: outbox.get(email).code } });
  assert.equal(phone.status, 200);
  assert.equal((await session(laptop)).user.email, email, "the first session survives");
  const again = await signInWithCode(email);
  assert.equal(again.verified.status, 200, "the password still works");
});

test("Settings -> Security: a code-only account can set a password once, then change it; devices can be listed and signed out", async () => {
  const email = "quinn@example.test";
  outbox.delete(email);
  await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" } });
  const laptop = cookieFrom(await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp: outbox.get(email).code } }));
  assert.equal((await call("/api/auth/onboarding/password")).status, 401);
  assert.deepEqual(await (await call("/api/auth/onboarding/password", { cookie: laptop })).json(), { has_password: false });
  const short = await call("/api/auth/onboarding/password", { method: "POST", cookie: laptop, body: { password: "short" } });
  assert.equal(short.status, 422);
  const set = await call("/api/auth/onboarding/password", { method: "POST", cookie: laptop, body: { password: PASSWORD } });
  assert.equal(set.status, 200);
  const twice = await call("/api/auth/onboarding/password", { method: "POST", cookie: laptop, body: { password: PASSWORD } });
  assert.equal(twice.status, 409);
  const { verified } = await signInWithCode(email);
  assert.equal(verified.status, 200, "the new password works (with the emailed code)");
  const phone = cookieFrom(verified);

  const sessions = await (await call("/api/auth/list-sessions", { cookie: laptop })).json();
  assert.equal(sessions.length, 2);
  const changed = await call("/api/auth/change-password", {
    method: "POST", cookie: laptop, body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true },
  });
  assert.equal(changed.status, 200);
  assert.equal(await session(phone), null, "other devices are signed out");
  const stillHere = cookieFrom(changed) || laptop;
  const out = await call("/api/auth/revoke-other-sessions", { method: "POST", cookie: stillHere, body: {} });
  assert.equal(out.status, 200);
  assert.equal((await session(stillHere)).user.email, email);
});
