"""External MCP connections (backend/mcp_connections.py) against a real local MCP server.

A small FastMCP server (official SDK) runs on 127.0.0.1 in a background
thread, so initialize, tools/list and tools/call go over real Streamable HTTP.
"""

import socket
import threading
import time

import pytest

from backend import mcp_connections
from backend.auth import users
from tests.authkit import create_user, sessions

ADMIN = {"username": "mcpadmin", "password": "admin-password-123"}
TOKEN = "local-test-bearer-token-0123456789"  # gitleaks:allow (fake token for a local test server)


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def server():
    import uvicorn
    from mcp.server.fastmcp import FastMCP
    from starlette.responses import JSONResponse

    mcp = FastMCP("test-tools", stateless_http=True)

    @mcp.tool()
    def add(a: int, b: int) -> int:
        """Add two whole numbers."""
        return a + b

    @mcp.tool()
    def fail() -> str:
        """Always fails."""
        raise ValueError("deliberate failure")

    inner = mcp.streamable_http_app()

    async def app(scope, receive, send):
        if scope["type"] == "http":
            headers = dict(scope.get("headers") or [])
            if headers.get(b"authorization") != f"Bearer {TOKEN}".encode():
                await JSONResponse({"error": "unauthorized"}, status_code=401)(scope, receive, send)
                return
        await inner(scope, receive, send)

    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="on")
    instance = uvicorn.Server(config)
    thread = threading.Thread(target=instance.run, daemon=True)
    thread.start()
    for _ in range(100):
        if instance.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}/mcp"
    instance.should_exit = True
    thread.join(timeout=5)


@pytest.fixture()
def admin_client(app_client, user):
    users.delete_many({"username": ADMIN["username"]})
    create_user(ADMIN["username"], ADMIN["password"], "MCP Admin", role="admin")
    assert app_client.post("/api/auth/login", json=ADMIN).status_code == 200
    mcp_connections.connections.delete_many({})
    mcp_connections.calls.delete_many({})
    yield app_client
    mcp_connections.connections.delete_many({})
    mcp_connections.calls.delete_many({})
    users.delete_many({"username": ADMIN["username"]})
    sessions.delete_many({"username": ADMIN["username"]})


def _add(client, url, token=TOKEN):
    auth = {"type": "bearer", "secret": token} if token else {"type": "none"}
    return client.post("/api/mcp/connections", json={"name": "Local tools", "url": url, "auth": auth})


def test_add_discovers_tools_over_real_streamable_http(admin_client, server):
    created = _add(admin_client, server)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["state"] == "connected" and body["last_ok_at"]
    assert body["server"]["name"] == "test-tools"
    assert {t["name"] for t in body["tools"]} == {"add", "fail"}
    add = next(t for t in body["tools"] if t["name"] == "add")
    assert add["input_schema"]["properties"]["a"]["type"] == "integer"
    assert all(t["allowed"] is False for t in body["tools"])  # nothing runs until allowed
    assert body["auth"] == {"type": "bearer", "header": None, "secret_set": True}
    assert TOKEN not in created.text
    stored = mcp_connections.connections.find_one({})
    assert TOKEN not in str(stored)  # encrypted at rest


def test_wrong_token_is_reported_not_shown_as_connected(admin_client, server):
    body = _add(admin_client, server, token="wrong-token-value-xxxxxxxx").json()
    assert body["state"] == "error" and body["last_ok_at"] is None
    assert body["last_error"]


def test_tool_call_needs_permission_and_valid_arguments(admin_client, server):
    connection = _add(admin_client, server).json()
    cid = connection["id"]
    refused = admin_client.post(f"/api/mcp/connections/{cid}/tools/add/call", json={"arguments": {"a": 1, "b": 2}})
    assert refused.status_code == 403
    assert admin_client.patch(f"/api/mcp/connections/{cid}", json={"allowed_tools": ["add", "fail"]}).status_code == 200

    bad = admin_client.post(f"/api/mcp/connections/{cid}/tools/add/call", json={"arguments": {"a": "one"}})
    assert bad.status_code == 422 and bad.json()["detail"]["code"] == "invalid_arguments"

    ok = admin_client.post(f"/api/mcp/connections/{cid}/tools/add/call", json={"arguments": {"a": 2, "b": 987654}})
    assert ok.status_code == 200, ok.text
    result = ok.json()
    assert result["ok"] is True and len(result["trace_id"]) == 32
    assert result["content"][0]["text"] == "987656"

    failed = admin_client.post(f"/api/mcp/connections/{cid}/tools/fail/call", json={"arguments": {}}).json()
    assert failed["ok"] is False

    logs = admin_client.get(f"/api/mcp/connections/{cid}/logs").json()["logs"]
    assert [entry["tool"] for entry in logs] == ["fail", "add"]
    assert logs[1]["argument_keys"] == ["a", "b"] and "987654" not in str(logs)  # values are not logged

    unknown = admin_client.post(f"/api/mcp/connections/{cid}/tools/nope/call", json={"arguments": {}})
    assert unknown.status_code == 404


def test_disable_test_and_delete(admin_client, server):
    cid = _add(admin_client, server).json()["id"]
    admin_client.patch(f"/api/mcp/connections/{cid}", json={"allowed_tools": ["add"], "enabled": False})
    assert admin_client.get("/api/mcp/connections").json()["connections"][0]["state"] == "disabled"
    assert admin_client.post(f"/api/mcp/connections/{cid}/tools/add/call",
                             json={"arguments": {"a": 1, "b": 1}}).status_code == 409
    admin_client.patch(f"/api/mcp/connections/{cid}", json={"enabled": True})
    assert admin_client.post(f"/api/mcp/connections/{cid}/test").json()["state"] == "connected"
    assert admin_client.delete(f"/api/mcp/connections/{cid}").json() == {"deleted": True}
    assert mcp_connections.connections.count_documents({}) == 0


def test_unreachable_server_trips_the_breaker(admin_client):
    url = f"http://127.0.0.1:{_free_port()}/mcp"
    body = _add(admin_client, url, token=None).json()
    assert body["state"] == "error"
    cid = body["id"]
    mcp_connections.connections.update_one({"_id": cid}, {"$set": {"failures": 2}})
    admin_client.post(f"/api/mcp/connections/{cid}/test")
    assert admin_client.get("/api/mcp/connections").json()["connections"][0]["state"] == "paused"


def test_production_refuses_private_addresses(monkeypatch):
    monkeypatch.setattr(mcp_connections, "_app_env", lambda: "production")
    monkeypatch.delenv("MCP_ALLOW_PRIVATE_HOSTS", raising=False)
    assert mcp_connections._private_allowed() is False
    for url in ("http://example.com/mcp", "https://127.0.0.1/mcp", "https://localhost/mcp",
                "https://user:pw@example.com/mcp", "ftp://example.com"):
        with pytest.raises(Exception) as caught:
            mcp_connections.check_url(url)
        assert caught.value.status_code == 400, url


def test_only_admins_manage_connections(logged_in):
    assert logged_in.get("/api/mcp/connections").status_code == 403
    assert logged_in.post("/api/mcp/connections", json={"name": "x", "url": "https://example.com/mcp"}).status_code == 403


# ---------------------------------------------------------------- Phase 10C: chat uses allowed tools


def _admin_user():
    return {"username": ADMIN["username"], "role": "admin"}


def test_chat_lane_calls_only_allowed_tools(admin_client, server, monkeypatch):
    import asyncio

    from backend import mcp_orchestrator

    monkeypatch.setattr(mcp_orchestrator.permissions, "has", lambda user, perm: True)
    _add(admin_client, server)
    listed = admin_client.get("/api/mcp/connections").json()
    conn = (listed.get("connections") or listed)[0]
    cid = conn["id"]
    question = "Use the fail tool from Local tools"

    # Not allowed yet: the lane does not run at all.
    assert asyncio.run(mcp_orchestrator.run(question, _admin_user())) is None
    # Ordinary questions never reach an external server.
    assert asyncio.run(mcp_orchestrator.run("How many companies use AWS?", _admin_user())) is None

    admin_client.patch(f"/api/mcp/connections/{cid}", json={"allowed_tools": ["fail"]})
    result = asyncio.run(mcp_orchestrator.run(question, _admin_user()))
    assert result["tool"] == "fail" and result["ok"] is False and result["trust"] == "external"
    assert result["max_calls"] == 1
    assert mcp_connections.calls.count_documents({"connection_id": cid, "tool": "fail"}) == 1


def test_chat_lane_needs_a_model_for_required_arguments(admin_client, server, monkeypatch):
    import asyncio
    import dataclasses

    from backend import mcp_orchestrator
    from backend.config import settings

    monkeypatch.setattr(mcp_orchestrator.permissions, "has", lambda user, perm: True)
    monkeypatch.setattr("backend.config.settings", dataclasses.replace(settings, openrouter_api_key=""))
    _add(admin_client, server)
    listed = admin_client.get("/api/mcp/connections").json()
    cid = (listed.get("connections") or listed)[0]["id"]
    admin_client.patch(f"/api/mcp/connections/{cid}", json={"allowed_tools": ["add"]})
    result = asyncio.run(mcp_orchestrator.run("add 2 and 3 with Local tools", _admin_user()))
    assert result["ok"] is False and result["tool"] is None and "a, b" in result["error"]

    # With a model, its JSON choice is validated and run once.
    monkeypatch.setattr("backend.config.settings", dataclasses.replace(settings, openrouter_api_key="x"))
    monkeypatch.setattr("backend.personal_agent.llm",
                        lambda messages, max_tokens=0: {"content": '{"tool": "add", "arguments": {"a": 2, "b": 3}}'})
    result = asyncio.run(mcp_orchestrator.run("add 2 and 3 with Local tools", _admin_user()))
    assert result["ok"] is True and result["answer"].strip() == "5"


def test_users_without_permission_never_use_external_tools(monkeypatch):
    from backend import mcp_orchestrator

    monkeypatch.setattr(mcp_orchestrator.permissions, "has", lambda user, perm: False)
    assert mcp_orchestrator.available({"username": "viewer"}) == []


# ---------------------------------------------------------------- Phase 10B: OAuth 2.1 sign-in


@pytest.fixture(scope="module")
def oauth_server():
    """A local OAuth 2.1 authorization server (PKCE, dynamic registration, refresh) in front of a real MCP server."""

    import base64
    import hashlib
    from urllib.parse import urlencode

    import uvicorn
    from mcp.server.fastmcp import FastMCP
    from starlette.applications import Starlette
    from starlette.requests import Request
    from starlette.responses import JSONResponse, RedirectResponse
    from starlette.routing import Mount, Route

    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    state = {"codes": {}, "tokens": set(), "refresh": {}, "clients": set(), "n": 0}

    mcp = FastMCP("oauth-tools", stateless_http=True)

    @mcp.tool()
    def whoami() -> str:
        """Return a fixed greeting."""
        return "signed in"

    inner = mcp.streamable_http_app()

    async def protected(scope, receive, send):
        if scope["type"] == "http":
            headers = dict(scope.get("headers") or [])
            token = headers.get(b"authorization", b"").decode().removeprefix("Bearer ")
            if token not in state["tokens"]:
                await JSONResponse({"error": "unauthorized"}, status_code=401, headers={
                    "WWW-Authenticate": f'Bearer resource_metadata="{base}/.well-known/oauth-protected-resource"'})(scope, receive, send)
                return
        await inner(scope, receive, send)

    async def resource_meta(request):
        return JSONResponse({"resource": f"{base}/mcp", "authorization_servers": [base]})

    async def as_meta(request):
        return JSONResponse({"issuer": base, "authorization_endpoint": f"{base}/authorize", "token_endpoint": f"{base}/token",
                             "registration_endpoint": f"{base}/register", "code_challenge_methods_supported": ["S256"]})

    async def register(request: Request):
        body = await request.json()
        client_id = f"client-{len(state['clients']) + 1}"
        state["clients"].add(client_id)
        state["redirect"] = body["redirect_uris"][0]
        return JSONResponse({"client_id": client_id}, status_code=201)

    async def authorize(request: Request):
        q = request.query_params
        assert q["client_id"] in state["clients"] and q["code_challenge_method"] == "S256" and q["resource"]
        code = f"code-{len(state['codes'])}"
        state["codes"][code] = q["code_challenge"]
        return RedirectResponse(f"{q['redirect_uri']}?{urlencode({'code': code, 'state': q['state']})}", status_code=302)

    def issue():
        state["n"] += 1
        access, refresh = f"access-{state['n']}", f"refresh-{state['n']}"
        state["tokens"].add(access)
        state["refresh"][refresh] = True
        return {"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": 3600}

    async def token(request: Request):
        form = await request.form()
        if form["grant_type"] == "authorization_code":
            challenge = state["codes"].pop(form["code"], None)
            digest = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest()).rstrip(b"=").decode()
            if challenge != digest:
                return JSONResponse({"error": "invalid_grant"}, status_code=400)
            return JSONResponse(issue())
        if form["grant_type"] == "refresh_token" and state["refresh"].pop(form["refresh_token"], None):
            return JSONResponse(issue())
        return JSONResponse({"error": "invalid_grant"}, status_code=400)

    app = Starlette(routes=[
        Route("/.well-known/oauth-protected-resource", resource_meta),
        Route("/.well-known/oauth-authorization-server", as_meta),
        Route("/register", register, methods=["POST"]),
        Route("/authorize", authorize),
        Route("/token", token, methods=["POST"]),
        Mount("/", app=protected),
    ], lifespan=lambda app: inner.router.lifespan_context(app))
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", lifespan="on")
    instance = uvicorn.Server(config)
    thread = threading.Thread(target=instance.run, daemon=True)
    thread.start()
    for _ in range(100):
        if instance.started:
            break
        time.sleep(0.05)
    yield {"url": f"{base}/mcp", "state": state}
    instance.should_exit = True
    thread.join(timeout=5)


def test_oauth_sign_in_with_pkce_then_refresh(admin_client, oauth_server):
    import asyncio
    from datetime import datetime, timedelta, timezone
    from urllib.parse import parse_qs, urlparse

    import httpx

    created = admin_client.post("/api/mcp/connections", json={"name": "OAuth tools", "url": oauth_server["url"],
                                                               "auth": {"type": "oauth"}})
    assert created.status_code == 201, created.text
    conn = created.json()
    assert conn["state"] == "error" and conn["tools"] == []  # no token yet: not shown as connected

    started = admin_client.post(f"/api/mcp/connections/{conn['id']}/oauth/start")
    assert started.status_code == 200, started.text
    consent = started.json()["url"]
    params = parse_qs(urlparse(consent).query)
    assert params["code_challenge_method"] == ["S256"] and params["resource"] == [oauth_server["url"]]

    # The browser visits the consent page; the server redirects back with a code.
    back = httpx.get(consent, follow_redirects=False)
    callback = urlparse(back.headers["location"])
    done = admin_client.get(f"/api/mcp/oauth/callback?{callback.query}", follow_redirects=False)
    assert done.status_code == 302 and "mcp_oauth=connected" in done.headers["location"]

    listed = admin_client.get("/api/mcp/connections").json()["connections"][0]
    assert listed["state"] == "connected" and [t["name"] for t in listed["tools"]] == ["whoami"]
    assert listed["auth"]["type"] == "oauth" and listed["auth"]["secret_set"] and "access-" not in str(listed)

    # A reused state is refused.
    again = admin_client.get(f"/api/mcp/oauth/callback?{callback.query}", follow_redirects=False)
    assert "invalid_state" in again.headers["location"]

    # An expiring token is refreshed before the next call.
    mcp_connections.connections.update_one({"_id": conn["id"]}, {"$set": {
        "auth.expires_at": datetime.now(timezone.utc) + timedelta(seconds=5)}})
    admin_client.patch(f"/api/mcp/connections/{conn['id']}", json={"allowed_tools": ["whoami"]})
    doc = mcp_connections.connections.find_one({"_id": conn["id"]})
    before = doc["auth"]["secret"]
    result = asyncio.run(mcp_connections.call_tool(doc, "whoami", {}, {"username": ADMIN["username"]}))
    assert result["ok"] and result["content"][0]["text"] == "signed in"
    assert mcp_connections.connections.find_one({"_id": conn["id"]})["auth"]["secret"] != before


def test_oauth_refused_without_pkce(monkeypatch):
    from backend import mcp_oauth

    monkeypatch.setattr(mcp_oauth, "_get_json", lambda client, url: (
        {"authorization_endpoint": "https://a.example/auth", "token_endpoint": "https://a.example/token"}
        if "authorization-server" in url else None))
    monkeypatch.setattr(mcp_oauth, "_safe", lambda url: url)

    class Probe:
        headers = {}

    monkeypatch.setattr("httpx.Client.post", lambda self, *a, **k: Probe())
    with pytest.raises(Exception) as caught:
        mcp_oauth.discover("https://a.example/mcp")
    assert "PKCE" in str(caught.value.detail)
