"""OAuth 2.1 on the remote MCP endpoint (backend/mcp_auth.py + backend/mcp_gateway.py).

The API is the resource server; tokens are minted here the way Better Auth's
mcp() plugin mints them (EdDSA, ``typ: at+jwt``, ``aud`` = the MCP resource,
``azp``, ``sub``, ``email``), with a key served as the JWKS. Covers discovery
(401 challenge -> RFC 9728 metadata), a valid token running the tools as its
person, every way a token must be refused, suspension applying before expiry,
and that the person handed to the in-process calls never outlives the request.
The full sign-in -> consent -> token flow against the real auth service is in
auth-service/test/mcp-oauth.test.js.
"""

import json
import time
from datetime import datetime, timezone

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from backend import better_auth, mcp_auth, mcp_gateway
from backend.auth import users
from backend.db import db

RESOURCE = "https://data.example.test/api/mcp"
ISSUER = "https://data.example.test/api/auth"
ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json",
          "MCP-Protocol-Version": "2025-06-18"}
PEOPLE = {"u-owner": "oauth-owner@example.invalid", "u-other": "oauth-other@example.invalid"}

KEY = Ed25519PrivateKey.generate()
OTHER_KEY = Ed25519PrivateKey.generate()


def mint(sub="u-owner", key=KEY, typ="at+jwt", **overrides):
    now = int(time.time())
    claims = {"sub": sub, "email": PEOPLE.get(sub, "x@example.invalid"), "aud": [RESOURCE, f"{ISSUER}/oauth2/userinfo"],
              "azp": "client-123", "client_id": "client-123", "scope": "openid profile email offline_access",
              "iss": ISSUER, "iat": now, "exp": now + 900, **overrides}
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, key, algorithm="EdDSA", headers={"typ": typ, "kid": "k1"})


class _Keys:
    """Stands in for PyJWKClient: the auth service's JWKS holds KEY only."""

    def get_signing_key_from_jwt(self, token):
        return jwt.PyJWK.from_dict({**json.loads(jwt.algorithms.OKPAlgorithm.to_jwk(KEY.public_key())),
                                    "alg": "EdDSA", "kid": "k1"})


@pytest.fixture()
def oauth(mongo, monkeypatch):  # noqa: ARG001 - mongo: clean test database
    import backend.main as main
    from backend import data_catalog

    monkeypatch.setenv("MCP_RESOURCE_URL", RESOURCE)
    monkeypatch.setenv("MCP_OAUTH_ISSUER", ISSUER)
    monkeypatch.setenv("MCP_REQUESTS_PER_MINUTE", "0")
    monkeypatch.setattr(mcp_auth, "_client", lambda: _Keys())
    mcp_gateway._recent.clear()
    mcp_auth.forget()
    directory = {uid: {"id": uid, "email": email, "name": email, "role": "user", "banned": False, "email_verified": True}
                 for uid, email in PEOPLE.items()}
    lookups = []

    def fake_call(method, path, request=None, json=None):  # noqa: ARG001
        assert method == "GET" and path.startswith("/internal/user?id=")
        uid = path.split("=", 1)[1]
        lookups.append(uid)
        return (200, {"user": directory[uid]}) if uid in directory else (404, {})

    monkeypatch.setattr(better_auth, "call", fake_call)
    for email in PEOPLE.values():
        users.delete_many({"username": email})
    users.insert_one({"username": PEOPLE["u-owner"], "email": PEOPLE["u-owner"], "role": "user", "plan": "team",
                      "disabled": False, "created_at": datetime.now(timezone.utc)})
    owner = users.find_one({"username": PEOPLE["u-owner"]})
    data_catalog.import_file("accounts.csv", b"Company Name,Country\nAcme,India\nBeta,USA\n",
                             actor=owner, name="oauth_private", visibility="private")
    with TestClient(main.app) as client:
        yield client, directory, lookups
    for email in PEOPLE.values():
        users.delete_many({"username": email})
    db["oauth_private"].drop()
    data_catalog.datasets.delete_many({"name": "oauth_private"})
    db["agent_query_log"].delete_many({"channel": "mcp"})
    mcp_auth.forget()


def rpc(client, token, method="tools/list", params=None):
    body = {"jsonrpc": "2.0", "id": 1, "method": method, **({"params": params} if params is not None else {})}
    headers = {**ACCEPT, **({"Authorization": f"Bearer {token}"} if token else {})}
    return client.post("/api/mcp", content=json.dumps(body), headers=headers)


def datasets_of(response):
    assert response.status_code == 200, response.text
    return [d["name"] for d in json.loads(response.json()["result"]["content"][0]["text"])["datasets"]]


def test_discovery_starts_from_the_401_challenge(oauth):
    client, _, _ = oauth
    missing = rpc(client, None)
    assert missing.status_code == 401
    challenge = missing.headers["www-authenticate"]
    assert 'resource_metadata="https://data.example.test/.well-known/oauth-protected-resource/api/mcp"' in challenge
    assert "error=" not in challenge  # RFC 6750: no error code when no credential was sent
    for path in mcp_gateway.METADATA_PATHS:
        meta = client.get(path)
        assert meta.status_code == 200
        assert meta.json()["resource"] == RESOURCE
        assert meta.json()["authorization_servers"] == [ISSUER]
        assert meta.json()["bearer_methods_supported"] == ["header"]


def test_metadata_is_hidden_when_oauth_is_off(oauth, monkeypatch):
    client, _, _ = oauth
    monkeypatch.delenv("MCP_RESOURCE_URL")
    assert client.get(mcp_gateway.METADATA_PATHS[0]).status_code == 404
    assert "resource_metadata" not in rpc(client, None).headers["www-authenticate"]
    assert rpc(client, mint()).status_code == 401  # tokens are not accepted either


def test_a_valid_token_runs_the_tools_as_its_person(oauth):
    client, _, _ = oauth
    call = {"name": "list_datasets", "arguments": {}}
    assert "oauth_private" in datasets_of(rpc(client, mint("u-owner"), "tools/call", call))
    # First sign-in through OAuth: the account is mirrored like a browser sign-in.
    assert "oauth_private" not in datasets_of(rpc(client, mint("u-other"), "tools/call", call))
    assert users.find_one({"username": PEOPLE["u-other"]})["auth_id"] == "u-other"
    logged = {entry["user"] for entry in db["agent_query_log"].find({"channel": "mcp", "tool": "list_datasets"})}
    assert logged == set(PEOPLE.values())


@pytest.mark.parametrize("bad", [
    lambda: mint(aud="https://other.example/api/mcp"),          # token for another resource
    lambda: mint(iss="https://evil.example/api/auth"),           # another issuer
    lambda: mint(exp=int(time.time()) - 120),                    # expired
    lambda: mint(typ="JWT"),                                     # an ID / session token, not an access token
    lambda: mint(azp=None),                                      # no authorized party
    lambda: mint(key=OTHER_KEY),                                 # forged signature
    lambda: mint(sub="u-removed"),                               # person no longer exists
    lambda: jwt.encode({"sub": "u-owner", "aud": RESOURCE, "iss": ISSUER, "azp": "c", "iat": int(time.time()),
                        "exp": int(time.time()) + 900}, "secret-that-is-long-enough-0123456789", algorithm="HS256",
                       headers={"typ": "at+jwt"}),                # symmetric algorithm
    lambda: mint() + "x",                                        # tampered
])
def test_tokens_that_must_be_refused(oauth, bad):
    client, _, _ = oauth
    response = rpc(client, bad())
    assert response.status_code == 401
    assert 'error="invalid_token"' in response.headers["www-authenticate"]


def test_suspension_applies_before_the_token_expires(oauth):
    client, directory, _ = oauth
    token = mint("u-owner")
    assert rpc(client, token).status_code == 200
    directory["u-owner"]["banned"] = True
    mcp_auth.forget()  # what AUTH_SESSION_CACHE_SECONDS (10 s) expiring does
    assert rpc(client, token).status_code == 401


def test_the_person_is_never_handed_beyond_the_request(oauth):
    client, _, _ = oauth
    assert rpc(client, mint("u-owner"), "tools/call", {"name": "list_datasets", "arguments": {}}).status_code == 200
    from backend.auth import DELEGATED_USER

    assert DELEGATED_USER.get() is None
    # A direct call without credentials stays anonymous, and a token is not a key for the REST API.
    assert client.get("/api/agent/datasets").status_code == 401
    assert client.get("/api/agent/datasets", headers={"Authorization": f"Bearer {mint()}"}).status_code == 401
