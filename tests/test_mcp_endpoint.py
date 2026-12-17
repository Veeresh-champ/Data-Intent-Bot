"""The remote MCP endpoint /api/mcp (backend/mcp_gateway.py), spoken to as an MCP client would.

Covers: per-caller API-key authentication (missing, wrong, revoked), the
browser Origin check, 405 for GET/DELETE (stateless server), the MCP
handshake and tool listing with read-only annotations, tool calls that run
as the calling person (their datasets only), the audit log, the per-person
rate limit and the off switch.
"""

import hashlib
import json
import secrets
from datetime import datetime, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import mcp_gateway
from backend.auth import API_KEY_PREFIX, api_keys, users
from backend.db import db

ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json",
          "MCP-Protocol-Version": "2025-06-18"}
PEOPLE = ("mcp-owner@example.invalid", "mcp-other@example.invalid")


def _key(username):
    key = API_KEY_PREFIX + secrets.token_urlsafe(32)
    api_keys.insert_one({"_id": f"k-{username}", "username": username, "name": "t",
                         "key_hash": hashlib.sha256(key.encode()).hexdigest(), "prefix": key[:7], "suffix": key[-4:],
                         "created_at": datetime.now(timezone.utc), "last_used_at": None, "revoked_at": None})
    return key


@pytest.fixture()
def mcp(mongo, monkeypatch):  # noqa: ARG001 - mongo: clean test database
    import backend.main as main
    from backend import data_catalog

    monkeypatch.setenv("MCP_REQUESTS_PER_MINUTE", "0")
    mcp_gateway._recent.clear()
    for name in PEOPLE:
        users.delete_many({"username": name})
        api_keys.delete_many({"username": name})
        users.insert_one({"username": name, "email": name, "display_name": name, "role": "user", "plan": "team",
                          "disabled": False, "created_at": datetime.now(timezone.utc)})
    keys = {name: _key(name) for name in PEOPLE}
    owner = users.find_one({"username": PEOPLE[0]})
    data_catalog.import_file("accounts.csv", b"Company Name,Country,Employees\nAcme,India,50\nBeta,USA,900\n",
                             actor=owner, name="mcp_private", visibility="private")
    with TestClient(main.app) as client:  # runs the lifespan: the MCP session manager starts
        yield client, keys
    for name in PEOPLE:
        users.delete_many({"username": name})
        api_keys.delete_many({"username": name})
    db["mcp_private"].drop()
    data_catalog.datasets.delete_many({"name": "mcp_private"})
    db["agent_query_log"].delete_many({"channel": "mcp"})


def rpc(client, key, method, params=None, headers=None, rid=1):
    body = {"jsonrpc": "2.0", "id": rid, "method": method, **({"params": params} if params is not None else {})}
    auth = {"Authorization": f"Bearer {key}"} if key else {}
    return client.post("/api/mcp", content=json.dumps(body), headers={**ACCEPT, **auth, **(headers or {})})


def tool_json(response):
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    return json.loads(result["content"][0]["text"])


def test_every_request_needs_a_valid_personal_key(mcp):
    client, keys = mcp
    missing = rpc(client, None, "tools/list")
    assert missing.status_code == 401
    assert missing.headers["www-authenticate"].startswith('Bearer realm="queryable-data"')
    assert rpc(client, "qc-not-a-real-key", "tools/list").status_code == 401
    assert rpc(client, "sk-other-format", "tools/list").status_code == 401
    assert rpc(client, keys[PEOPLE[1]], "tools/list").status_code == 200
    api_keys.update_one({"username": PEOPLE[1]}, {"$set": {"revoked_at": datetime.now(timezone.utc)}})
    assert rpc(client, keys[PEOPLE[1]], "tools/list").status_code == 401  # revocation applies at once


def test_browser_origins_are_checked_and_server_clients_pass(mcp, monkeypatch):
    client, keys = mcp
    key = keys[PEOPLE[0]]
    assert rpc(client, key, "tools/list", headers={"Origin": "https://evil.example"}).status_code == 403
    monkeypatch.setenv("MCP_ALLOWED_ORIGINS", "https://agents.partner.example")
    assert rpc(client, key, "tools/list", headers={"Origin": "https://agents.partner.example"}).status_code == 200
    assert rpc(client, key, "tools/list").status_code == 200  # no Origin: a server-side client


def test_stateless_server_refuses_streams_and_session_deletes(mcp):
    client, keys = mcp
    auth = {"Authorization": f"Bearer {keys[PEOPLE[0]]}"}
    for method in ("GET", "DELETE"):
        response = client.request(method, "/api/mcp", headers={**ACCEPT, **auth})
        assert response.status_code == 405 and response.headers["allow"] == "POST"


def test_handshake_and_read_only_tool_list(mcp):
    client, keys = mcp
    init = rpc(client, keys[PEOPLE[0]], "initialize", {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "test-client", "version": "1"}})
    assert init.status_code == 200
    assert init.json()["result"]["serverInfo"]["name"] == "queryable-data-agent"
    assert "mcp-session-id" not in {k.lower() for k in init.headers}  # stateless: any instance can answer
    tools = rpc(client, keys[PEOPLE[0]], "tools/list").json()["result"]["tools"]
    names = {t["name"] for t in tools}
    assert {"list_datasets", "ask_data", "get_insights", "get_data_provenance"} <= names
    assert all(t["annotations"]["readOnlyHint"] is True and t["annotations"]["destructiveHint"] is False
               for t in tools)


def test_tools_run_as_the_calling_person(mcp):
    client, keys = mcp
    call = {"name": "list_datasets", "arguments": {}}
    owner = tool_json(rpc(client, keys[PEOPLE[0]], "tools/call", call))
    other = tool_json(rpc(client, keys[PEOPLE[1]], "tools/call", call))
    assert "mcp_private" in [d["name"] for d in owner["datasets"]]
    assert "mcp_private" not in [d["name"] for d in other["datasets"]]  # private to its owner
    refused = tool_json(rpc(client, keys[PEOPLE[1]], "tools/call",
                            {"name": "inspect_dataset", "arguments": {"dataset": "mcp_private"}}))
    assert refused["status"] == "error" and refused["http_status"] == 404
    logged = list(db["agent_query_log"].find({"channel": "mcp", "tool": "list_datasets"}, {"_id": 0}))
    assert {entry["user"] for entry in logged} == set(PEOPLE)
    assert len({entry["session"] for entry in logged}) == 2  # one audit id per request


def test_rate_limit_per_person(mcp, monkeypatch):
    client, keys = mcp
    monkeypatch.setenv("MCP_REQUESTS_PER_MINUTE", "2")
    assert rpc(client, keys[PEOPLE[0]], "tools/list").status_code == 200
    assert rpc(client, keys[PEOPLE[0]], "tools/list").status_code == 200
    limited = rpc(client, keys[PEOPLE[0]], "tools/list")
    assert limited.status_code == 429 and int(limited.headers["retry-after"]) >= 1
    assert rpc(client, keys[PEOPLE[1]], "tools/list").status_code == 200  # another person is not affected


def test_endpoint_can_be_switched_off(mcp, monkeypatch):
    client, keys = mcp
    monkeypatch.setenv("MCP_ENDPOINT_ENABLED", "false")
    assert rpc(client, keys[PEOPLE[0]], "tools/list").status_code == 404


def test_platform_mcp_client_connects_to_its_own_endpoint(mcp):
    """Interoperability: the official SDK client (as used by Admin -> MCP connections) talks to /api/mcp."""

    import anyio
    from mcp import ClientSession
    from mcp.client.streamable_http import streamablehttp_client

    client, keys = mcp

    def factory(headers=None, timeout=None, auth=None):
        # Every request of the SDK client goes through the running test app.
        return httpx.AsyncClient(transport=_SyncBridge(client), base_url="http://testserver", headers=headers,
                                 timeout=timeout, auth=auth)

    async def run():
        async with streamablehttp_client("http://testserver/api/mcp",
                                         headers={"Authorization": f"Bearer {keys[PEOPLE[0]]}"},
                                         httpx_client_factory=factory) as (read, write, _):
            async with ClientSession(read, write) as session:
                await session.initialize()
                listed = await session.list_tools()
                result = await session.call_tool("list_datasets", {})
                return listed, result

    listed, result = anyio.run(run)
    assert any(t.name == "ask_data" for t in listed.tools)
    assert "mcp_private" in [d["name"] for d in json.loads(result.content[0].text)["datasets"]]


class _SyncBridge(httpx.AsyncBaseTransport):
    """Send the SDK client's async requests through the (sync) TestClient, which owns the app's event loop."""

    def __init__(self, client):
        self.client = client

    async def handle_async_request(self, request):
        import anyio

        body = await request.aread()
        response = await anyio.to_thread.run_sync(lambda: self.client.request(
            request.method, request.url.path, content=body, headers=dict(request.headers)))
        return httpx.Response(response.status_code, headers=response.headers, content=response.content)

