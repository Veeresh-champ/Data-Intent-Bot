// Multi-factor authentication (authenticator app + backup codes), passkey
// endpoints and the admin "Reset MFA" action, against a real MongoDB.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";

import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3998";
const INTERNAL = "test-internal-secret-0123456789abcdefghij";
const config = {
  port: 0,
  host: "127.0.0.1",
  secret: "test-better-auth-secret-0123456789abcdefghijkl",
  internalSecret: INTERNAL,
  mongodbUri: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
  authDb: "intentbot_test_auth_mfa",
  frontendUrl: FRONTEND,
  secureCookies: false,
  sessionHours: 8,
  inviteHours: 72,
  resetLinkHours: 24,
  loginMaxFailures: 10,
  loginLockoutMinutes: 15,
  passkeys: true,
};
const PASSWORD = "correct-horse-battery";

let app;
let base;
let ipCounter = 10;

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

function cookieFrom(response) {
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function call(path, { method = "GET", body, cookie, internal = false } = {}) {
  const headers = { "content-type": "application/json", origin: FRONTEND, "x-forwarded-for": `10.1.0.${ipCounter++}` };
  if (cookie) headers.cookie = cookie;
  if (internal) headers["x-internal-secret"] = INTERNAL;
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function person(name, role, email) {
  const invite = await app.onboarding.createInvite({ name, role, createdBy: "test" });
  const response = await call("/api/auth/onboarding/accept", {
    method: "POST",
    body: { token: new URL(invite.url).hash.slice(1), email, password: PASSWORD },
  });
  assert.equal(response.status, 200);
  return cookieFrom(response);
}

// What an authenticator app does with the otpauth:// URI (RFC 6238, SHA-1, 30 s, 6 digits).
function base32(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of text.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(uri, offset = 0) {
  const key = base32(new URL(uri).searchParams.get("secret"));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30) + offset));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const at = hmac[hmac.length - 1] & 0xf;
  return String((hmac.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, "0");
}

// Better Auth replaces the session (new cookie) when MFA settings change.
function follow(cookie, response) {
  return cookieFrom(response).includes("session_token=") ? cookieFrom(response) : cookie;
}

const signIn = (email, password = PASSWORD) =>
  call("/api/auth/sign-in/email", { method: "POST", body: { email, password } });

let uri;
let backupCodes;
let userCookie;

test("turning MFA on needs the password and is confirmed with a first code", async () => {
  userCookie = await person("Mia", "analyst", "mia@example.test");
  const wrong = await call("/api/auth/two-factor/enable", { method: "POST", cookie: userCookie, body: { password: "not-it-at-all" } });
  assert.notEqual(wrong.status, 200);

  const enable = await call("/api/auth/two-factor/enable", { method: "POST", cookie: userCookie, body: { password: PASSWORD } });
  assert.equal(enable.status, 200);
  userCookie = follow(userCookie, enable);
  const body = await enable.json();
  uri = body.totpURI;
  backupCodes = body.backupCodes;
  assert.match(uri, /^otpauth:\/\/totp\/Intent%20Bot:mia%40example\.test\?/);
  assert.equal(backupCodes.length, 10);

  // Not active until the first code from the app is confirmed.
  let session = await (await call("/api/auth/get-session", { cookie: userCookie })).json();
  assert.equal(session.user.twoFactorEnabled, false);
  const confirm = await call("/api/auth/two-factor/verify-totp", { method: "POST", cookie: userCookie, body: { code: totp(uri) } });
  assert.equal(confirm.status, 200);
  userCookie = follow(userCookie, confirm);
  session = await (await call("/api/auth/get-session", { cookie: userCookie })).json();
  assert.equal(session.user.twoFactorEnabled, true);
});

test("with MFA on, the password alone gives no session", async () => {
  const response = await signIn("mia@example.test");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).twoFactorRedirect, true);
  const cookie = cookieFrom(response);
  assert.doesNotMatch(cookie, /intentbot\.session_token=[^;]+/);
  const session = await (await call("/api/auth/get-session", { cookie })).json();
  assert.equal(session, null);
});

test("a wrong code is refused; the right code signs in", async () => {
  const challenge = cookieFrom(await signIn("mia@example.test"));
  const wrong = await call("/api/auth/two-factor/verify-totp", { method: "POST", cookie: challenge, body: { code: "000000" === totp(uri) ? "111111" : "000000" } });
  assert.equal(wrong.status, 401);
  const right = await call("/api/auth/two-factor/verify-totp", { method: "POST", cookie: challenge, body: { code: totp(uri) } });
  assert.equal(right.status, 200);
  const session = await (await call("/api/auth/get-session", { cookie: cookieFrom(right) })).json();
  assert.equal(session.user.email, "mia@example.test");
});

test("a code without the password step is refused", async () => {
  const response = await call("/api/auth/two-factor/verify-totp", { method: "POST", body: { code: totp(uri) } });
  assert.notEqual(response.status, 200);
});

test("a backup code works once", async () => {
  const first = cookieFrom(await signIn("mia@example.test"));
  const ok = await call("/api/auth/two-factor/verify-backup-code", { method: "POST", cookie: first, body: { code: backupCodes[0] } });
  assert.equal(ok.status, 200);
  const again = cookieFrom(await signIn("mia@example.test"));
  const reused = await call("/api/auth/two-factor/verify-backup-code", { method: "POST", cookie: again, body: { code: backupCodes[0] } });
  assert.notEqual(reused.status, 200);
});

test("admins see who has MFA; Reset MFA removes it and signs the person out", async () => {
  const adminCookie = await person("Ada", "admin", "ada@example.test");
  const listed = await (await call("/internal/users", { internal: true, cookie: adminCookie })).json();
  const mia = listed.users.find((u) => u.email === "mia@example.test");
  assert.equal(mia.two_factor, true);
  assert.equal(mia.passkeys, 0);

  const analyst = await call("/internal/users/reset-mfa", { method: "POST", internal: true, cookie: userCookie, body: { email: "ada@example.test" } });
  assert.equal(analyst.status, 403);

  const reset = await call("/internal/users/reset-mfa", { method: "POST", internal: true, cookie: adminCookie, body: { email: "mia@example.test" } });
  assert.equal(reset.status, 200);
  assert.equal(await (await call("/api/auth/get-session", { cookie: userCookie })).json(), null);
  const plain = await signIn("mia@example.test");
  assert.equal(plain.status, 200);
  const body = await plain.json();
  assert.ok(!body.twoFactorRedirect && body.user?.email === "mia@example.test");
  assert.ok(await app.onboarding.events.findOne({ action: "user.mfa_reset", email: "mia@example.test" }));
});

test("passkey endpoints: registration needs a session, options are bound to this site", async () => {
  const anonymous = await call("/api/auth/passkey/generate-register-options");
  assert.equal(anonymous.status, 401);
  const cookie = await person("Pat", "analyst", "pat@example.test");
  const options = await (await call("/api/auth/passkey/generate-register-options", { cookie })).json();
  assert.equal(options.rp.id, "localhost");
  assert.equal(options.rp.name, "Intent Bot");
  assert.equal(options.authenticatorSelection.userVerification, "required");
  const login = await call("/api/auth/passkey/generate-authenticate-options");
  assert.equal(login.status, 200);
  assert.equal((await login.json()).rpId, "localhost");
  const forged = await call("/api/auth/passkey/verify-authentication", { method: "POST", body: { response: { id: "x", rawId: "x", type: "public-key", response: {} } } });
  assert.notEqual(forged.status, 200);
  const list = await (await call("/api/auth/passkey/list-user-passkeys", { cookie })).json();
  assert.deepEqual(list, []);
});
