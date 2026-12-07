// EMAIL_CODE_SIGNIN=true with EMAIL_CODE_REQUIRED=false: each person chooses
// how to sign in, with a password OR with a 6-digit emailed code. A password
// sign-in does not ask for the code as well.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3995";
const INTERNAL = "test-internal-secret-0123456789abcdefghij";
const PASSWORD = "correct-horse-battery";
const outbox = new Map();
const config = {
  port: 0,
  host: "127.0.0.1",
  secret: "test-better-auth-secret-0123456789abcdefghijkl",
  internalSecret: INTERNAL,
  mongodbUri: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
  authDb: "intentbot_test_auth_choice",
  frontendUrl: FRONTEND,
  secureCookies: false,
  sessionHours: 8,
  inviteHours: 72,
  resetLinkHours: 24,
  loginMaxFailures: 10,
  loginLockoutMinutes: 15,
  selfSignup: true,
  emailCode: true,
  emailCodeRequired: false,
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

function call(path, { method = "GET", body, cookie } = {}) {
  const headers = { "content-type": "application/json", origin: FRONTEND, "x-forwarded-for": `10.4.0.${ip++}` };
  if (cookie) headers.cookie = cookie;
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const cookieFrom = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const session = async (cookie) => (await call("/api/auth/get-session", { cookie })).json();

async function signInWithPassword(email) {
  const response = await call("/api/auth/sign-in/email", { method: "POST", body: { email, password: PASSWORD } });
  assert.equal(response.status, 200);
  assert.notEqual((await response.clone().json()).twoFactorRedirect, true);
  return response;
}

async function signInWithCode(email) {
  outbox.delete(email);
  const send = await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" } });
  assert.equal(send.status, 200);
  const done = await call("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp: outbox.get(email).code } });
  assert.equal(done.status, 200);
  return done;
}

test("the sign-in page offers the code as a choice, not a required step", async () => {
  const features = await (await call("/api/auth/onboarding/providers")).json();
  assert.equal(features.email_code, true);
  assert.equal(features.email_code_required, false);
});

test("password sign-in alone gives a session; no code is asked", async () => {
  const signup = await call("/api/auth/sign-up/email", { method: "POST", body: { name: "Pia", email: "pia@example.test", password: PASSWORD } });
  assert.equal(signup.status, 200);
  const signedIn = await signInWithPassword("pia@example.test");
  assert.equal((await session(cookieFrom(signedIn))).user.email, "pia@example.test");
  assert.equal(outbox.has("pia@example.test"), false);
});

test("the same person can sign in with an emailed code instead; then both ways keep working", async () => {
  // First code sign-in on an address nobody has proven yet: Better Auth drops
  // the unproven password (someone else may have registered this address).
  const byCode = await signInWithCode("pia@example.test");
  const cookie = cookieFrom(byCode);
  assert.equal((await session(cookie)).user.email, "pia@example.test");
  // Settings -> Security: set the password again, now on a proven address.
  const set = await call("/api/auth/onboarding/password", { method: "POST", cookie, body: { password: PASSWORD } });
  assert.equal(set.status, 200);
  const byPassword = await signInWithPassword("pia@example.test");
  assert.equal((await session(cookieFrom(byPassword))).user.email, "pia@example.test");
  // From now on the code no longer removes the password.
  await signInWithCode("pia@example.test");
  await signInWithPassword("pia@example.test");
});

test("a new address can join with just an emailed code", async () => {
  const done = await signInWithCode("quinn@example.test");
  assert.equal((await session(cookieFrom(done))).user.email, "quinn@example.test");
});
