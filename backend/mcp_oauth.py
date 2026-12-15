"""OAuth 2.1 sign-in for external MCP servers (MCP authorization spec, Phase 10B).

Flow (authorization code + PKCE S256, browser redirect):

1. **Discovery.** The MCP URL is called without a token; the 401's
   ``WWW-Authenticate: Bearer resource_metadata="..."`` (RFC 9728) or the
   ``/.well-known/oauth-protected-resource`` document names the authorization
   server. Its metadata comes from ``/.well-known/oauth-authorization-server``
   (RFC 8414) or ``openid-configuration``. A server that does not list S256 in
   ``code_challenge_methods_supported`` is refused (OAuth 2.1 requires PKCE).
2. **Client.** An admin-given client id (and secret) is used when set;
   otherwise the client registers itself (RFC 7591 dynamic registration).
3. **Authorize.** ``POST /api/mcp/connections/{id}/oauth/start`` returns the
   consent URL (state + PKCE challenge + ``resource`` indicator, RFC 8707).
   The state is single-use, stored hashed, tied to the admin, and expires.
4. **Callback.** ``GET /api/mcp/oauth/callback`` exchanges the code with the
   PKCE verifier and stores the tokens encrypted on the connection, then runs
   a real tool discovery.
5. **Refresh.** Before each session the access token is refreshed when it
   expires within a minute (``ensure_fresh``).

Every URL taken from metadata passes the same SSRF check as the MCP URL.
Tokens are never returned to the browser.
"""

import base64
import hashlib
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode, urlparse

import httpx
from fastapi import APIRouter, Depends
from fastapi.responses import RedirectResponse

from backend.config import settings
from backend.db import db

router = APIRouter(prefix="/api/mcp/oauth", tags=["integrations"])
states = db["app_mcp_oauth_states"]

STATE_MINUTES = 10
TIMEOUT = 15
CALLBACK_PATH = "/api/mcp/oauth/callback"


def ensure_indexes():
    states.create_index("expires_at", expireAfterSeconds=0)


def redirect_uri():
    return os.getenv("MCP_OAUTH_REDIRECT_URI") or settings.frontend_url.rstrip("/") + CALLBACK_PATH


def _mc():
    from backend import mcp_connections

    return mcp_connections


def _safe(url):
    return _mc().check_url(url)


def _origin(url):
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}", (p.path or "").rstrip("/")


def _get_json(client, url):
    try:
        response = client.get(_safe(url), headers={"Accept": "application/json", "MCP-Protocol-Version": "2025-06-18"})
    except httpx.HTTPError:
        return None
    if response.status_code != 200:
        return None
    try:
        return response.json()
    except ValueError:
        return None


def discover(url):
    """{"resource", "authorization_server", "metadata"} for an MCP URL, or raises a 400/502."""

    bad = _mc()._bad
    origin, path = _origin(url)
    with httpx.Client(timeout=TIMEOUT, follow_redirects=False) as client:
        resource_doc = None
        try:
            probe = client.post(_safe(url), json={"jsonrpc": "2.0", "id": 0, "method": "ping"},
                                headers={"Accept": "application/json, text/event-stream"})
            found = re.search(r'resource_metadata="([^"]+)"', probe.headers.get("www-authenticate", ""))
            if found:
                resource_doc = _get_json(client, found.group(1))
        except httpx.HTTPError:
            pass
        for candidate in (f"{origin}/.well-known/oauth-protected-resource{path}",
                          f"{origin}/.well-known/oauth-protected-resource"):
            if resource_doc:
                break
            resource_doc = _get_json(client, candidate)
        servers = (resource_doc or {}).get("authorization_servers") or [origin]
        issuer = servers[0]
        as_origin, as_path = _origin(issuer)
        metadata = None
        for candidate in (f"{as_origin}/.well-known/oauth-authorization-server{as_path}",
                          f"{as_origin}/.well-known/oauth-authorization-server",
                          f"{as_origin}/.well-known/openid-configuration{as_path}"):
            metadata = _get_json(client, candidate)
            if metadata and metadata.get("authorization_endpoint") and metadata.get("token_endpoint"):
                break
            metadata = None
    if not metadata:
        raise bad("oauth_discovery", "This server does not publish OAuth 2.1 authorization metadata.", 502)
    if "S256" not in (metadata.get("code_challenge_methods_supported") or []):
        raise bad("oauth_no_pkce", "The authorization server does not support PKCE (S256), which OAuth 2.1 requires.", 502)
    return {"resource": (resource_doc or {}).get("resource") or url, "authorization_server": issuer,
            "metadata": {k: metadata.get(k) for k in ("authorization_endpoint", "token_endpoint", "registration_endpoint",
                                                     "scopes_supported")}}


def _register(metadata):
    endpoint = metadata.get("registration_endpoint")
    if not endpoint:
        raise _mc()._bad("oauth_client_needed", "This server does not allow automatic registration. "
                         "Enter the client id it gave you.", 400)
    response = httpx.post(_safe(endpoint), timeout=TIMEOUT, json={
        "client_name": "Queryable Chatbot", "redirect_uris": [redirect_uri()],
        "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
        "token_endpoint_auth_method": "none"})
    if response.status_code not in (200, 201) or not response.json().get("client_id"):
        raise _mc()._bad("oauth_register", f"Client registration failed ({response.status_code}).", 502)
    body = response.json()
    return body["client_id"], body.get("client_secret")


def start(doc, user):
    """The consent URL for a connection whose auth type is oauth."""

    mc = _mc()
    auth = doc.get("auth") or {}
    found = discover(doc["url"])
    client_id = auth.get("client_id")
    client_secret = mc._fernet().decrypt(auth["client_secret"].encode()).decode() if auth.get("client_secret") else None
    if not client_id:
        client_id, client_secret = _register(found["metadata"])
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(32)
    states.insert_one({
        "_id": hashlib.sha256(state.encode()).hexdigest(), "connection_id": doc["_id"], "username": user["username"],
        "verifier": mc._seal(verifier), "client_id": client_id, "client_secret": mc._seal(client_secret),
        "token_endpoint": found["metadata"]["token_endpoint"], "resource": found["resource"],
        "expires_at": datetime.now(timezone.utc) + timedelta(minutes=STATE_MINUTES)})
    params = {"response_type": "code", "client_id": client_id, "redirect_uri": redirect_uri(), "state": state,
              "code_challenge": challenge, "code_challenge_method": "S256", "resource": found["resource"]}
    scopes = found["metadata"].get("scopes_supported")
    if scopes:
        params["scope"] = " ".join(scopes)
    return f"{found['metadata']['authorization_endpoint']}?{urlencode(params)}"


def _token_auth(doc_like):
    mc = _mc()
    secret = doc_like.get("client_secret")
    if not secret:
        return None
    return (doc_like["client_id"], mc._fernet().decrypt(secret.encode()).decode())


def _store_tokens(connection_id, tokens, meta):
    mc = _mc()
    now = datetime.now(timezone.utc)
    expires_in = tokens.get("expires_in")
    previous = (mc.connections.find_one({"_id": connection_id}, {"auth": 1}) or {}).get("auth") or {}
    auth = {"type": "oauth", "secret": mc._seal(tokens["access_token"]),
            "refresh": mc._seal(tokens["refresh_token"]) if tokens.get("refresh_token") else previous.get("refresh"),
            "expires_at": now + timedelta(seconds=int(expires_in)) if expires_in else None,
            "token_endpoint": meta["token_endpoint"], "client_id": meta["client_id"],
            "client_secret": meta.get("client_secret"), "resource": meta.get("resource"), "signed_in_at": now}
    mc.connections.update_one({"_id": connection_id}, {"$set": {"auth": auth}})
    return auth


def exchange(record, code):
    mc = _mc()
    verifier = mc._fernet().decrypt(record["verifier"].encode()).decode()
    data = {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri(),
            "client_id": record["client_id"], "code_verifier": verifier, "resource": record["resource"]}
    response = httpx.post(_safe(record["token_endpoint"]), data=data, auth=_token_auth(record), timeout=TIMEOUT)
    body = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
    if response.status_code != 200 or not body.get("access_token"):
        return None
    return _store_tokens(record["connection_id"], body, record)


async def ensure_fresh(doc):
    """The connection with a valid access token (refreshed when it expires within a minute)."""

    auth = doc.get("auth") or {}
    if auth.get("type") != "oauth" or not auth.get("refresh") or not auth.get("expires_at"):
        return doc
    expires = auth["expires_at"] if auth["expires_at"].tzinfo else auth["expires_at"].replace(tzinfo=timezone.utc)
    if expires - datetime.now(timezone.utc) > timedelta(seconds=60):
        return doc
    mc = _mc()
    data = {"grant_type": "refresh_token", "refresh_token": mc._fernet().decrypt(auth["refresh"].encode()).decode(),
            "client_id": auth["client_id"]}
    if auth.get("resource"):
        data["resource"] = auth["resource"]
    async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False) as client:
        response = await client.post(_safe(auth["token_endpoint"]), data=data, auth=_token_auth(auth))
    if response.status_code != 200 or not response.json().get("access_token"):
        return doc  # the call then fails with 401 and the card asks for a new sign-in
    new = _store_tokens(doc["_id"], response.json(), auth)
    return {**doc, "auth": new}


def _back(result):
    return RedirectResponse(f"{settings.frontend_url.rstrip('/')}/?mcp_oauth={result}", status_code=302)


@router.get("/callback")
async def callback(code: str | None = None, state: str | None = None, error: str | None = None,
                   user=Depends(_mc().require_manage)):
    """The authorization server sends the browser back here."""

    if error or not code or not state:
        return _back("cancelled")
    record = states.find_one_and_delete({"_id": hashlib.sha256(state.encode()).hexdigest()})
    expires = (record or {}).get("expires_at")
    if expires is not None and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if not record or record.get("username") != user["username"] or not expires or expires < datetime.now(timezone.utc):
        return _back("invalid_state")
    try:
        stored = exchange(record, code)
    except (httpx.HTTPError, ValueError):
        stored = None
    if not stored:
        return _back("error")
    mc = _mc()
    mc._audit(user, "mcp.oauth_sign_in", record["connection_id"], {})
    doc = mc.connections.find_one({"_id": record["connection_id"]})
    if doc:
        await mc.discover(doc)
    return _back("connected")
