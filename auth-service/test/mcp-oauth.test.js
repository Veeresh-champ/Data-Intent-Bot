// OAuth 2.1 for MCP clients (Better Auth's official mcp() plugin), end to end
// against a real MongoDB: discovery, client self-registration, sign-in, consent,
// code + PKCE -> access token bound to the MCP endpoint, refresh, the backend's
// user lookup, and the endpoints a browser must not reach.
// Uses a throwaway database (intentbot_test_mcp_oauth) that is dropped afterwards.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import { mcpResource } from "../src/config.js";
import { createApp } from "../src/server.js";

const FRONTEND = "http://localhost:3998";
const RESOURCE = "http://127.0.0.1:8000/api/mcp";
const INTERNAL = "test-internal-secret-0123456789abcdefghij";
const REDIRECT = "http://127.0.0.1:53682/callback";
const config = {
  port: 0,
  host: "127.0.0.1",
  secret: "test-better-auth-secret-0123456789abcdefghijkl",
  internalSecret: INTERNAL,
  mongodbUri: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
  authDb: "intentbot_test_mcp_oauth",
  frontendUrl: FRONTEND,
  secureCookies: false,
  sessionHours: 8,
  inviteHours: 72,
  resetLinkHours: 24,
  loginMaxFailures: 3,
  loginLockoutMinutes: 15,
  mcpResource: RESOURCE,
  mcpAccessTokenMinutes: 15,
};

let app;
let base;
let ip = 20;

before(async () => {
  // Drop first: the plugin seeds the MCP resource when it starts.
  const first = await createApp(config);
  await first.db.dropDatabase();
  await first.close();
  app = await createApp(config);
  await app.onboarding.ensureIndexes();
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.db.dropDatabase();
  await app.close();
});

function call(path, { method = "GET", json, form, cookie, internal = false } = {}) {
  const headers = { origin: FRONTEND, "x-forwarded-for": `10.1.0.${ip++}` };
  if (cookie) headers.cookie = cookie;
  if (internal) headers["x-internal-secret"] = INTERNAL;
  let body;
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  return fetch(`${base}${path}`, { method, headers, body, redirect: "manual" });
}

function decode(token) {
  const [header, payload] = token.split(".").slice(0, 2).map((part) => JSON.parse(Buffer.from(part, "base64url")));
  return { header, payload };
}

// What the sign-in and consent pages send back: the signed part of their query.
function signedQuery(url) {
  const params = new URL(url, FRONTEND).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.toString();
}

async function person(email) {
  const invite = await app.onboarding.createInvite({ name: "Analyst", role: "user", createdBy: "test" });
  const response = await call("/api/auth/onboarding/accept", {
    method: "POST", json: { token: new URL(invite.url).hash.slice(1), email, password: "Correct-horse-9!" },
  });
  assert.equal(response.status, 200);
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

test("MCP_RESOURCE_URL must be https (http only on loopback) without query or fragment", () => {
  assert.equal(mcpResource(""), null);
  assert.equal(mcpResource("https://api.example.com/api/mcp/"), "https://api.example.com/api/mcp");
  assert.equal(mcpResource("http://localhost:8000/api/mcp"), "http://localhost:8000/api/mcp");
  assert.throws(() => mcpResource("http://api.example.com/api/mcp"), /https/);
  assert.throws(() => mcpResource("https://api.example.com/api/mcp?x=1"), /query/);
  assert.throws(() => mcpResource("not a url"), /full URL/);
});

test("discovery is served at the root with the issuer path, as MCP clients look for it", async () => {
  for (const path of ["/.well-known/oauth-authorization-server/api/auth", "/.well-known/openid-configuration/api/auth"]) {
    const response = await call(path);
    assert.equal(response.status, 200, path);
    const meta = await response.json();
    assert.equal(meta.issuer, `${FRONTEND}/api/auth`);
    assert.equal(meta.registration_endpoint, `${FRONTEND}/api/auth/oauth2/register`);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
  }
});

test("client registers itself, person signs in and approves, token is bound to the MCP endpoint", async () => {
  const registered = await call("/api/auth/oauth2/register", {
    method: "POST",
    json: { client_name: "Claude Code", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.ok(client.client_id);
  assert.equal(client.client_secret, undefined); // public client: PKCE instead of a secret

  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "s1",
    scope: "openid profile email offline_access", resource: RESOURCE,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });

  // Signed out: sent to the sign-in page with the signed request.
  const signedOut = await (await call(`/api/auth/oauth2/authorize?${query}`)).json();
  assert.match(signedOut.url, /^\/login\?/);

  // Signing in with that request continues the flow to the consent page.
  const cookie = await person("mcp-analyst@example.com");
  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    json: { email: "mcp-analyst@example.com", password: "Correct-horse-9!", oauth_query: signedQuery(signedOut.url) },
  });
  assert.equal(signIn.status, 200);
  const next = await signIn.json();
  assert.equal(next.redirect, true);
  assert.match(next.url, /^\/oauth\/consent\?/);

  // The consent page shows who is asking...
  const info = await call(`/api/auth/oauth2/public-client?client_id=${client.client_id}`, { cookie });
  assert.equal(info.status, 200);
  assert.equal((await info.json()).client_name, "Claude Code");

  // ...and approving sends the browser back to the client with a code.
  const consent = await call("/api/auth/oauth2/consent", { method: "POST", cookie, json: { accept: true, oauth_query: signedQuery(next.url) } });
  assert.equal(consent.status, 200);
  const back = new URL((await consent.json()).url);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "s1");

  // Without the PKCE verifier the code is useless.
  const code = back.searchParams.get("code");
  const stolen = await call("/api/auth/oauth2/token", {
    method: "POST", form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: "x".repeat(50), resource: RESOURCE },
  });
  assert.notEqual(stolen.status, 200);

  // The code was spent by that attempt; run the approval again for a fresh one.
  const again = await (await call(`/api/auth/oauth2/authorize?${query}`, { cookie })).json();
  const code2 = new URL(again.url).searchParams.get("code")
    ?? new URL((await (await call("/api/auth/oauth2/consent", { method: "POST", cookie, json: { accept: true, oauth_query: signedQuery(again.url) } })).json()).url).searchParams.get("code");
  const exchanged = await call("/api/auth/oauth2/token", {
    method: "POST", form: { grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE },
  });
  assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json();
  const { header, payload } = decode(tokens.access_token);
  assert.equal(header.typ, "at+jwt");
  assert.equal(header.alg, "EdDSA");
  assert.ok([].concat(payload.aud).includes(RESOURCE));
  assert.equal(payload.iss, `${FRONTEND}/api/auth`);
  assert.equal(payload.azp, client.client_id);
  assert.equal(payload.email, "mcp-analyst@example.com");
  assert.ok(payload.exp - payload.iat <= 15 * 60);
  assert.ok(tokens.refresh_token);

  // The backend verifies the signature with the published keys...
  const jwks = await (await call("/api/auth/jwks")).json();
  assert.ok(jwks.keys.some((key) => key.kid === header.kid));

  // ...and looks the person up by "sub" so a suspension applies at once.
  const lookup = await call(`/internal/user?id=${payload.sub}`, { internal: true });
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).user.email, "mcp-analyst@example.com");
  assert.equal((await call(`/internal/user?id=${payload.sub}`)).status, 401); // needs the internal secret
  assert.equal((await call("/internal/user?id=000000000000000000000000", { internal: true })).status, 404);

  // Refresh tokens rotate.
  const refreshed = await call("/api/auth/oauth2/token", {
    method: "POST", form: { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id, resource: RESOURCE },
  });
  assert.equal(refreshed.status, 200);
  assert.notEqual((await refreshed.json()).refresh_token, tokens.refresh_token);
});

test("denying consent returns access_denied to the client", async () => {
  const client = await (await call("/api/auth/oauth2/register", {
    method: "POST", json: { client_name: "Unknown tool", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
  })).json();
  const cookie = await person("mcp-careful@example.com");
  const query = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "s2", scope: "openid", resource: RESOURCE,
    code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), code_challenge_method: "S256",
  });
  const pending = await (await call(`/api/auth/oauth2/authorize?${query}`, { cookie })).json();
  const denied = await call("/api/auth/oauth2/consent", { method: "POST", cookie, json: { accept: false, oauth_query: signedQuery(pending.url) } });
  const url = new URL((await denied.json()).url);
  assert.equal(url.searchParams.get("error"), "access_denied");
  assert.equal(url.searchParams.get("code"), null);
});

test("a browser session cannot create, change or list OAuth clients", async () => {
  const cookie = await person("mcp-admin-attempt@example.com");
  for (const [method, path] of [["POST", "/api/auth/oauth2/create-client"], ["GET", "/api/auth/oauth2/get-clients"],
    ["POST", "/api/auth/oauth2/delete-client"], ["POST", "/api/auth/oauth2/client/rotate-secret"],
    ["POST", "/api/auth/admin/oauth2/create-client"], ["GET", "/api/auth/admin/oauth2/resources"]]) {
    const response = await call(path, { method, cookie, json: method === "POST" ? {} : undefined });
    assert.equal(response.status, 404, path);
  }
});

test("the session JWT endpoint is off, so session tokens never share the signing key", async () => {
  const cookie = await person("mcp-token-check@example.com");
  const response = await call("/api/auth/token", { cookie });
  assert.equal(response.status, 404);
});
