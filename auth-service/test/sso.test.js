// Single sign-on wiring (no network: only the authorization redirect is checked).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3999";
const base = {
  port: 0, host: "127.0.0.1",
  secret: "test-better-auth-secret-0123456789abcdefghijkl",
  internalSecret: "test-internal-secret-0123456789abcdefghij",
  mongodbUri: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
  frontendUrl: FRONTEND, secureCookies: false, sessionHours: 8, inviteHours: 72,
  resetLinkHours: 24, loginMaxFailures: 10, loginLockoutMinutes: 15,
};

let withSso;
let withoutSso;

async function start(config) {
  const app = await createApp(config);
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  return { app, url: `http://127.0.0.1:${app.server.address().port}` };
}

before(async () => {
  withSso = await start({
    ...base,
    authDb: "intentbot_test_auth_sso",
    social: {
      google: { clientId: "test-google-client", clientSecret: "test-google-secret" },
      microsoft: { clientId: "test-ms-client", clientSecret: "test-ms-secret", tenantId: "11111111-2222-3333-4444-555555555555" },
    },
  });
  withoutSso = await start({ ...base, authDb: "intentbot_test_auth_nosso", social: { google: null, microsoft: null } });
});

after(async () => {
  for (const item of [withSso, withoutSso]) {
    await item.app.db.dropDatabase();
    await item.app.close();
  }
});

test("providers endpoint lists only configured providers", async () => {
  const on = await (await fetch(`${withSso.url}/api/auth/onboarding/providers`)).json();
  assert.deepEqual(on.providers.sort(), ["google", "microsoft"]);
  const off = await (await fetch(`${withoutSso.url}/api/auth/onboarding/providers`)).json();
  assert.deepEqual(off.providers, []);
});

for (const [provider, host] of [["google", "accounts.google.com"], ["microsoft", "login.microsoftonline.com"]]) {
  test(`${provider}: sign-in redirects to the provider with our callback URL`, async () => {
    const response = await fetch(`${withSso.url}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: FRONTEND },
      body: JSON.stringify({ provider, callbackURL: "/", errorCallbackURL: "/login" }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    const target = new URL(body.url);
    assert.equal(target.host, host);
    assert.equal(target.searchParams.get("redirect_uri"), `${FRONTEND}/api/auth/callback/${provider}`);
    assert.equal(target.searchParams.get("prompt"), "select_account");
    assert.ok(target.searchParams.get("state"), "state parameter (CSRF) missing");
    assert.ok(target.searchParams.get("code_challenge"), "PKCE challenge missing");
  });
}

test("unconfigured provider is refused", async () => {
  const response = await fetch(`${withoutSso.url}/api/auth/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: FRONTEND },
    body: JSON.stringify({ provider: "google", callbackURL: "/" }),
  });
  assert.notEqual(response.status, 200);
});

test("foreign callback URL is refused (no open redirect)", async () => {
  const response = await fetch(`${withSso.url}/api/auth/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: FRONTEND },
    body: JSON.stringify({ provider: "google", callbackURL: "https://evil.example/steal" }),
  });
  assert.notEqual(response.status, 200);
});
