"""External MCP servers: connect, discover tools, test and call them (MCP client manager).

The platform already *is* an MCP server (``mcp_server/``). This module is the
other direction: administrators add remote MCP servers, and the platform acts
as an MCP client (official Python SDK, Streamable HTTP transport):

    initialize -> tools/list (discovery, schemas cached) -> tools/call

Safety, by design:

* Remote servers only (Streamable HTTP). stdio servers would mean starting
  programs on the API host, so they are not offered here; run those next to
  an MCP host such as Claude Desktop instead.
* SSRF guard: in production only https URLs whose host resolves to public
  addresses are accepted (``MCP_ALLOW_PRIVATE_HOSTS=true`` lifts it, for a
  private network on purpose). Redirects are not followed.
* Secrets (bearer token or custom header value) are encrypted at rest and
  never returned; the browser sees only "set" / "not set".
* Per-tool permissions: a tool runs only when it is in the connection's
  allowed list. Arguments are validated against the tool's input schema
  before the call. Each call has a timeout, a trace id and an audit record.
* Circuit breaker: after 3 failures in a row the connection is paused for a
  minute instead of being hammered. No automatic retry of tools/call (a tool
  may not be idempotent); discovery and health checks retry once.
* A connection is shown as healthy only after a real initialize + tools/list
  succeeded; "last_ok_at" is that moment.

    GET    /api/mcp/connections                 -> every connection (no secrets)
    POST   /api/mcp/connections                 -> add (name, url, auth)
    PATCH  /api/mcp/connections/{id}            -> rename, enable/disable, allowed tools, auth
    DELETE /api/mcp/connections/{id}            -> disconnect and forget
    POST   /api/mcp/connections/{id}/test       -> initialize + tools/list now (health check)
    POST   /api/mcp/connections/{id}/tools/{tool}/call -> run one tool with arguments
    GET    /api/mcp/connections/{id}/logs       -> recent calls (no argument values)
"""

import asyncio
import ipaddress
import json
import os
import socket
import time
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend import permissions
from backend.config import settings
from backend.db import db

router = APIRouter(prefix="/api/mcp/connections", tags=["integrations"])

connections = db["app_mcp_connections"]
calls = db["app_mcp_calls"]

CONNECT_TIMEOUT = float(os.getenv("MCP_CLIENT_TIMEOUT_SECONDS", "20"))
CALL_TIMEOUT = float(os.getenv("MCP_TOOL_TIMEOUT_SECONDS", "45"))
MAX_CONNECTIONS = 25
MAX_TOOLS = 200
BREAKER_FAILURES = 3
BREAKER_SECONDS = 60
MAX_RESULT_CHARS = 50_000
HEADER_NAME = r"^[A-Za-z0-9-]{1,64}$"

require_manage = permissions.require("integrations:manage", session_only=True)
require_read = permissions.require("integrations:read", session_only=True)


def _bad(code, message, status=400):
    return HTTPException(status_code=status, detail={"code": code, "message": message})


def ensure_indexes():
    connections.create_index("created_at")
    calls.create_index([("connection_id", 1), ("at", -1)])
    calls.create_index("at", expireAfterSeconds=60 * 60 * 24 * 90)


# --------------------------------------------------
# URL safety and secrets
# --------------------------------------------------

def _app_env():
    return settings.app_env


def _private_allowed():
    if os.getenv("MCP_ALLOW_PRIVATE_HOSTS", "").lower() in {"1", "true", "yes"}:
        return True
    return _app_env() != "production"


def check_url(url):
    """Refuse URLs that could reach the API host's own network (SSRF)."""

    parsed = urlparse(url or "")
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise _bad("bad_url", "Enter the server's full URL, e.g. https://example.com/mcp.")
    if parsed.username or parsed.password:
        raise _bad("bad_url", "Put credentials in the authentication fields, not in the URL.")
    if _private_allowed():
        return url
    if parsed.scheme != "https":
        raise _bad("bad_url", "Only https MCP servers can be added.")
    try:
        infos = socket.getaddrinfo(parsed.hostname, parsed.port or 443, proto=socket.IPPROTO_TCP)
    except socket.gaierror:
        raise _bad("bad_url", "The server's host name could not be resolved.") from None
    for info in infos:
        address = ipaddress.ip_address(info[4][0])
        if (address.is_private or address.is_loopback or address.is_link_local or address.is_reserved
                or address.is_multicast or address.is_unspecified):
            raise _bad("bad_url", "That address is on a private network and cannot be used.")
    return url


def _fernet():
    import base64
    import hashlib

    from cryptography.fernet import Fernet

    secret = os.getenv("MCP_SECRET_KEY") or os.getenv("AUTH_INTERNAL_SECRET") or ""
    if len(secret) < 16:
        raise _bad("not_configured", "Secret storage is not configured (MCP_SECRET_KEY).", 503)
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(b"mcp-connections:" + secret.encode()).digest()))


def _seal(text):
    return _fernet().encrypt(text.encode()).decode() if text else None


def _headers(doc):
    auth = doc.get("auth") or {}
    if auth.get("type") in (None, "none") or not auth.get("secret"):
        return {}
    value = _fernet().decrypt(auth["secret"].encode()).decode()
    if auth["type"] in ("bearer", "oauth"):
        return {"Authorization": f"Bearer {value}"}
    return {auth.get("header") or "X-API-Key": value}


def public(doc):
    """A connection as the browser may see it (never the secret)."""

    auth = doc.get("auth") or {}
    now = datetime.now(timezone.utc)
    paused = doc.get("open_until")
    if paused is not None and paused.tzinfo is None:
        paused = paused.replace(tzinfo=timezone.utc)
    iso = lambda v: (v if v.tzinfo else v.replace(tzinfo=timezone.utc)).isoformat() if isinstance(v, datetime) else v  # noqa: E731
    if not doc.get("enabled", True):
        state = "disabled"
    elif paused and paused > now:
        state = "paused"
    elif doc.get("last_ok_at") and (not doc.get("last_error_at") or doc["last_ok_at"] >= doc["last_error_at"]):
        state = "connected"
    elif doc.get("last_error_at"):
        state = "error"
    else:
        state = "untested"
    return {
        "id": doc["_id"],
        "name": doc["name"],
        "url": doc["url"],
        "transport": doc.get("transport", "streamable_http"),
        "auth": {"type": auth.get("type", "none"), "header": auth.get("header"), "secret_set": bool(auth.get("secret")),
                 **({"client_id": auth.get("client_id"), "signed_in_at": iso(auth.get("signed_in_at")),
                     "expires_at": iso(auth.get("expires_at"))} if auth.get("type") == "oauth" else {})},
        "enabled": doc.get("enabled", True),
        "state": state,
        "server": doc.get("server"),
        "tools": [{"name": t["name"], "description": t.get("description", ""), "input_schema": t.get("input_schema"),
                   "allowed": t["name"] in (doc.get("allowed_tools") or [])} for t in doc.get("tools") or []],
        "last_ok_at": iso(doc.get("last_ok_at")),
        "last_error": doc.get("last_error"),
        "last_error_at": iso(doc.get("last_error_at")),
        "last_latency_ms": doc.get("last_latency_ms"),
        "paused_until": iso(paused) if paused and paused > now else None,
        "created_by": doc.get("created_by"),
        "created_at": iso(doc.get("created_at")),
    }


# --------------------------------------------------
# MCP client
# --------------------------------------------------

def _no_redirect_client(headers=None, timeout=None, auth=None):
    import httpx

    return httpx.AsyncClient(headers=headers, timeout=timeout or httpx.Timeout(CONNECT_TIMEOUT), auth=auth,
                             follow_redirects=False)


async def _session_run(doc, work, timeout):
    """Open an MCP session (initialize), run ``work(session, init_result)``, close it."""

    from mcp import ClientSession
    from mcp.client.streamable_http import streamablehttp_client

    from backend import mcp_oauth

    doc = await mcp_oauth.ensure_fresh(doc)

    async def run():
        async with streamablehttp_client(doc["url"], headers=_headers(doc), timeout=CONNECT_TIMEOUT,
                                         httpx_client_factory=_no_redirect_client) as (read, write, _):
            async with ClientSession(read, write) as session:
                init = await session.initialize()
                return await work(session, init)

    return await asyncio.wait_for(run(), timeout=timeout)


def _error_text(error):
    if isinstance(error, asyncio.TimeoutError):
        return "The server did not answer in time."
    inner = getattr(error, "exceptions", None)
    if inner:  # anyio TaskGroup / ExceptionGroup
        return _error_text(inner[0])
    text = str(error) or type(error).__name__
    return text[:300]


def _breaker_check(doc):
    until = doc.get("open_until")
    if until is not None and until.tzinfo is None:
        until = until.replace(tzinfo=timezone.utc)
    if until and until > datetime.now(timezone.utc):
        raise _bad("paused", f"Paused after repeated failures until {until.isoformat()}. Test the connection later.", 503)


def _record(doc, ok, latency_ms, error=None, extra=None):
    now = datetime.now(timezone.utc)
    if ok:
        update = {"$set": {"last_ok_at": now, "last_latency_ms": latency_ms, "failures": 0, "open_until": None,
                           **(extra or {})}}
    else:
        failures = (doc.get("failures") or 0) + 1
        update = {"$set": {"last_error": error, "last_error_at": now, "last_latency_ms": latency_ms,
                           "failures": failures,
                           "open_until": now + timedelta(seconds=BREAKER_SECONDS) if failures >= BREAKER_FAILURES else None}}
    connections.update_one({"_id": doc["_id"]}, update)


async def discover(doc):
    """initialize + tools/list, retried once on failure. Stores tools and server info."""

    _breaker_check(doc)

    async def work(session, init):
        tools = []
        cursor = None
        while True:
            page = await session.list_tools(cursor) if cursor else await session.list_tools()
            for tool in page.tools:
                tools.append({"name": tool.name, "description": (tool.description or "")[:1000],
                              "input_schema": tool.inputSchema or {"type": "object"}})
            cursor = getattr(page, "nextCursor", None)
            if not cursor or len(tools) >= MAX_TOOLS:
                break
        info = init.serverInfo
        return {"tools": tools[:MAX_TOOLS],
                "server": {"name": info.name, "version": info.version, "protocol": init.protocolVersion}}

    started = time.perf_counter()
    last = None
    for attempt in (1, 2):
        try:
            found = await _session_run(doc, work, CONNECT_TIMEOUT)
            latency = round((time.perf_counter() - started) * 1000)
            known = {t["name"] for t in found["tools"]}
            allowed = [t for t in (doc.get("allowed_tools") or []) if t in known]
            _record(doc, True, latency, extra={**found, "allowed_tools": allowed})
            return connections.find_one({"_id": doc["_id"]})
        except HTTPException:
            raise
        except BaseException as error:  # noqa: BLE001 - reported to the admin, never raised raw
            if isinstance(error, (KeyboardInterrupt, SystemExit)):
                raise
            last = error
            if attempt == 1:
                await asyncio.sleep(0.5)
    latency = round((time.perf_counter() - started) * 1000)
    _record(doc, False, latency, _error_text(last))
    return connections.find_one({"_id": doc["_id"]})


def validate_arguments(schema, arguments):
    import jsonschema

    try:
        jsonschema.validate(arguments, schema or {"type": "object"})
    except jsonschema.ValidationError as error:
        path = ".".join(str(p) for p in error.absolute_path)
        raise _bad("invalid_arguments", f"Arguments do not match the tool's schema"
                   + (f" at '{path}'" if path else "") + f": {error.message[:200]}", 422) from None
    except jsonschema.SchemaError:
        raise _bad("invalid_schema", "The server published an invalid input schema for this tool.", 502) from None


def _content(result):
    out = []
    for item in result.content or []:
        kind = getattr(item, "type", "")
        if kind == "text":
            out.append({"type": "text", "text": item.text[:MAX_RESULT_CHARS]})
        elif kind in ("image", "audio"):
            out.append({"type": kind, "mime_type": getattr(item, "mimeType", None), "note": "binary content not shown"})
        else:
            out.append({"type": kind or "other"})
    return out


async def call_tool(doc, tool_name, arguments, user):
    if not doc.get("enabled", True):
        raise _bad("disabled", "This connection is disabled.", 409)
    tool = next((t for t in doc.get("tools") or [] if t["name"] == tool_name), None)
    if not tool:
        raise _bad("unknown_tool", "This tool was not discovered on the server. Refresh the tools first.", 404)
    if tool_name not in (doc.get("allowed_tools") or []):
        raise _bad("tool_not_allowed", "This tool is not allowed for this connection. Allow it first.", 403)
    validate_arguments(tool.get("input_schema"), arguments)
    _breaker_check(doc)
    trace = uuid.uuid4().hex

    async def work(session, _init):
        return await session.call_tool(tool_name, arguments)

    started = time.perf_counter()
    try:
        result = await _session_run(doc, work, CALL_TIMEOUT)
        latency = round((time.perf_counter() - started) * 1000)
        failed = bool(getattr(result, "isError", False))
        _record(doc, True, latency)  # the server answered: the connection is healthy
        body = {"ok": not failed, "trace_id": trace, "latency_ms": latency, "content": _content(result),
                "structured": getattr(result, "structuredContent", None)}
        error = "The tool reported an error." if failed else None
    except HTTPException:
        raise
    except BaseException as caught:  # noqa: BLE001
        if isinstance(caught, (KeyboardInterrupt, SystemExit)):
            raise
        latency = round((time.perf_counter() - started) * 1000)
        error = _error_text(caught)
        _record(doc, False, latency, error)
        body = {"ok": False, "trace_id": trace, "latency_ms": latency, "error": error}
    calls.insert_one({"connection_id": doc["_id"], "tool": tool_name, "user": user["username"], "trace_id": trace,
                      "ok": body["ok"], "latency_ms": latency, "error": error, "at": datetime.now(timezone.utc),
                      "argument_keys": sorted(arguments)[:50]})
    _audit(user, "mcp.tool_call", doc["_id"], {"tool": tool_name, "ok": body["ok"], "trace_id": trace})
    return body


# --------------------------------------------------
# API
# --------------------------------------------------

class AuthIn(BaseModel):
    type: str = Field("none", pattern="^(none|bearer|header|oauth)$")
    header: str | None = Field(None, pattern=HEADER_NAME)
    secret: str | None = Field(None, max_length=4000)
    client_id: str | None = Field(None, max_length=300)
    client_secret: str | None = Field(None, max_length=2000)


class ConnectionIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    url: str = Field(min_length=8, max_length=500)
    auth: AuthIn = Field(default_factory=AuthIn)


class ConnectionPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=80)
    enabled: bool | None = None
    allowed_tools: list[str] | None = Field(None, max_length=MAX_TOOLS)
    auth: AuthIn | None = None


class CallIn(BaseModel):
    arguments: dict = Field(default_factory=dict)


def _auth_doc(auth: AuthIn, previous=None):
    if auth.type == "none":
        return {"type": "none"}
    if auth.type == "oauth":
        # Tokens come from the sign-in (backend/mcp_oauth.py); an admin may give a pre-registered client.
        keep = previous if (previous or {}).get("type") == "oauth" else {}
        return {"type": "oauth", "client_id": (auth.client_id or "").strip() or keep.get("client_id"),
                "client_secret": _seal(auth.client_secret) if auth.client_secret else keep.get("client_secret"),
                **{k: keep[k] for k in ("secret", "refresh", "expires_at", "token_endpoint", "resource", "signed_in_at")
                   if k in keep}}
    if auth.type == "header" and not auth.header:
        raise _bad("bad_auth", "Give the header name for the key, e.g. X-API-Key.")
    if auth.header and auth.header.lower() in {"host", "content-length", "cookie", "transfer-encoding"}:
        raise _bad("bad_auth", "That header cannot be used for authentication.")
    secret = _seal(auth.secret) if auth.secret else (previous or {}).get("secret")
    if not secret:
        raise _bad("bad_auth", "Enter the token or key.")
    return {"type": auth.type, "header": auth.header if auth.type == "header" else None, "secret": secret}


def _get(connection_id):
    doc = connections.find_one({"_id": str(connection_id)[:64]})
    if not doc:
        raise _bad("not_found", "Connection not found.", 404)
    return doc


@router.get("")
def list_connections(user=Depends(require_read)):
    return {"connections": [public(d) for d in connections.find().sort("created_at", 1)],
            "transports": ["streamable_http"],
            "note": "Remote MCP servers over Streamable HTTP. stdio servers are not started on this host."}


@router.post("", status_code=201)
async def add_connection(payload: ConnectionIn, user=Depends(require_manage)):
    if connections.count_documents({}) >= MAX_CONNECTIONS:
        raise _bad("limit", f"Up to {MAX_CONNECTIONS} connections.", 409)
    url = check_url(payload.url.strip())
    doc = {"_id": uuid.uuid4().hex, "name": payload.name.strip(), "url": url, "transport": "streamable_http",
           "auth": _auth_doc(payload.auth), "enabled": True, "allowed_tools": [], "tools": [],
           "created_by": user["username"], "created_at": datetime.now(timezone.utc)}
    connections.insert_one(doc)
    _audit(user, "mcp.connection_add", doc["_id"], {"name": doc["name"], "url": url, "auth": doc["auth"]["type"]})
    doc = await discover(doc)
    return public(doc)


@router.patch("/{connection_id}")
def update_connection(connection_id: str, payload: ConnectionPatch, user=Depends(require_manage)):
    doc = _get(connection_id)
    changes = {}
    if payload.name is not None:
        changes["name"] = payload.name.strip()
    if payload.enabled is not None:
        changes["enabled"] = payload.enabled
    if payload.allowed_tools is not None:
        known = {t["name"] for t in doc.get("tools") or []}
        unknown = sorted(set(payload.allowed_tools) - known)
        if unknown:
            raise _bad("unknown_tool", f"Not discovered on the server: {', '.join(unknown[:5])}.")
        changes["allowed_tools"] = sorted(set(payload.allowed_tools))
    if payload.auth is not None:
        changes["auth"] = _auth_doc(payload.auth, doc.get("auth"))
    if changes:
        connections.update_one({"_id": doc["_id"]}, {"$set": changes})
        _audit(user, "mcp.connection_update", doc["_id"],
               {k: (v if k != "auth" else v["type"]) for k, v in changes.items()})
    return public(_get(connection_id))


@router.delete("/{connection_id}")
def delete_connection(connection_id: str, user=Depends(require_manage)):
    doc = _get(connection_id)
    connections.delete_one({"_id": doc["_id"]})
    calls.delete_many({"connection_id": doc["_id"]})
    _audit(user, "mcp.connection_delete", doc["_id"], {"name": doc["name"]})
    return {"deleted": True}


@router.post("/{connection_id}/test")
async def test_connection(connection_id: str, user=Depends(require_manage)):
    doc = _get(connection_id)
    connections.update_one({"_id": doc["_id"]}, {"$set": {"open_until": None}})  # an explicit test may try again
    doc = await discover(_get(connection_id))
    return public(doc)


@router.post("/{connection_id}/oauth/start")
def oauth_start(connection_id: str, user=Depends(require_manage)):
    """The authorization server's consent URL for an OAuth 2.1 connection (see backend/mcp_oauth.py)."""

    from backend import mcp_oauth

    doc = _get(connection_id)
    if (doc.get("auth") or {}).get("type") != "oauth":
        raise _bad("not_oauth", "This connection does not use OAuth sign-in.", 409)
    return {"url": mcp_oauth.start(doc, user), "redirect_uri": mcp_oauth.redirect_uri()}


@router.post("/{connection_id}/tools/{tool_name}/call")
async def run_tool(connection_id: str, tool_name: str, payload: CallIn, user=Depends(require_manage)):
    if len(json.dumps(payload.arguments, default=str)) > 20_000:
        raise _bad("too_large", "The arguments are too large.", 413)
    return await call_tool(_get(connection_id), tool_name, payload.arguments, user)


@router.get("/{connection_id}/logs")
def connection_logs(connection_id: str, user=Depends(require_read)):
    doc = _get(connection_id)
    items = []
    for entry in calls.find({"connection_id": doc["_id"]}, {"_id": 0}).sort("at", -1).limit(50):
        entry["at"] = entry["at"].isoformat() if isinstance(entry.get("at"), datetime) else entry.get("at")
        items.append(entry)
    return {"logs": items}


def _audit(user, action, target, details):
    try:
        from backend.admin import _audit as write

        write(user, action, target, details)
    except Exception:  # noqa: BLE001
        pass
