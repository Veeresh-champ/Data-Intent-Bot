"""Remote MCP endpoint of the API: ``/api/mcp`` (Streamable HTTP).

This is how hosted MCP servers (GitHub, Atlassian, Stripe, Linear ...) are
offered: one HTTPS endpoint on the product's own API, which any MCP client
(Claude Code, Claude Desktop, Cursor, VS Code, an in-house agent) connects
to with the caller's own credential. Nothing is installed on the caller's
side and there is no shared service account.

    POST   /api/mcp   JSON-RPC: initialize, tools/list, tools/call, resources/*, prompts/*
    GET    /api/mcp   405 (no server-initiated stream: the server is stateless)
    DELETE /api/mcp   405 (no sessions to end)

How it is protected:

* **Per-caller identity**, with either credential:

  - **OAuth 2.1** (with ``MCP_RESOURCE_URL`` set): what hosted MCP servers use
    and what Claude, ChatGPT, Cursor and VS Code do on their own. A request
    without a token gets ``401`` with ``WWW-Authenticate: Bearer
    resource_metadata=...``; the client discovers the Better Auth service from
    it, registers, the person signs in and approves, and the client sends a
    15-minute access token bound to this endpoint (see ``backend.mcp_auth``).
  - **Personal API key** ``Authorization: Bearer qc-...`` (Settings -> API
    keys), for scripts, CI and clients without OAuth.

  The tools run as that person through the same ``/api/agent/*`` endpoints the
  app uses, so their role, project scope, PII masking and the read-only query
  validator apply unchanged. A revoked key, a suspended account or a removed
  person stops working on the next request. Browser session cookies are not
  accepted here (no CSRF surface).
* **Origin check** (required by the MCP transport spec against DNS
  rebinding): a request with a browser ``Origin`` is refused unless that
  origin is the app itself or listed in ``MCP_ALLOWED_ORIGINS``. Server-side
  clients send no Origin and pass.
* **Rate limit** per person: ``MCP_REQUESTS_PER_MINUTE`` protocol requests
  (default 120); questions are also counted by the chat limit downstream.
* **Read-only tools**, annotated as such (``readOnlyHint``), so clients can
  run them without asking for write approval.
* **Stateless** (no session held in memory): any API instance can answer
  any request, so the service scales out behind a load balancer and survives
  restarts. Responses are plain JSON.
* **Audit.** Every tool call is logged in ``agent_query_log`` (channel
  ``mcp``, person, client, tool, outcome, latency) and shown under
  Admin -> Agent connections.

``MCP_ENDPOINT_ENABLED=false`` turns the endpoint off (404).
"""

import json
import os
import threading
import time
import uuid
from contextlib import asynccontextmanager

import anyio

from backend import auth, mcp_auth
from backend.observability import logger

PATHS = ("/api/mcp", "/api/mcp/")
REALM = "queryable-data"

_manager = None
_app = None
_recent = {}
_recent_lock = threading.Lock()


def enabled():
    return os.getenv("MCP_ENDPOINT_ENABLED", "true").strip().lower() not in {"0", "false", "no", "off"}


def _per_minute():
    try:
        return int(os.getenv("MCP_REQUESTS_PER_MINUTE", "120"))
    except ValueError:
        return 120


def allowed_origins():
    from backend.main import _allowed_origins

    extra = {o.strip().rstrip("/") for o in os.getenv("MCP_ALLOWED_ORIGINS", "").split(",") if o.strip()}
    return _allowed_origins() | extra


@asynccontextmanager
async def running(app):
    """Run the MCP session manager for the lifetime of the API (FastAPI lifespan).

    A new manager per lifespan: the SDK's manager can be started only once.
    """

    global _manager, _app
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from mcp.server.transport_security import TransportSecuritySettings

    from mcp_server import server

    manager = StreamableHTTPSessionManager(
        app=server.mcp._mcp_server,  # noqa: SLF001 - the SDK's own streamable_http_app uses it the same way
        stateless=True,
        json_response=True,
        # Host/Origin are checked below with this API's own allow-list (the SDK's
        # default list only knows localhost, which would refuse the real host name).
        security_settings=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    async with manager.run():
        _manager, _app = manager, app
        try:
            yield
        finally:
            _manager = None


async def _reply(send, status, body, headers=()):
    data = json.dumps(body).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"cache-control", b"no-store"),
                            *[(k.encode(), v.encode()) for k, v in headers]]})
    await send({"type": "http.response.body", "body": data})


def _limited(username):
    """Seconds to wait when the person is over the per-minute limit, else 0."""

    limit = _per_minute()
    if limit <= 0:
        return 0
    now = time.monotonic()
    with _recent_lock:
        recent = [t for t in _recent.get(username, []) if now - t < 60]
        if len(recent) >= limit:
            _recent[username] = recent
            return max(1, int(60 - (now - recent[0])))
        recent.append(now)
        _recent[username] = recent
    return 0


def _client_name(headers):
    agent = headers.get(b"user-agent", b"").decode("latin-1").strip()
    return (agent.split(" ")[0] or "mcp-client")[:64]


async def handle(scope, receive, send):
    """ASGI handler behind ``/api/mcp``."""

    if scope["type"] != "http":
        return
    if not enabled():
        return await _reply(send, 404, {"detail": {"code": "not_found", "message": "Not Found"}})
    headers = dict(scope.get("headers") or [])
    origin = headers.get(b"origin", b"").decode("latin-1").strip().rstrip("/")
    if origin and origin not in allowed_origins():
        return await _reply(send, 403, {"error": "forbidden_origin",
                                        "message": "Requests from this web origin are not allowed."})

    scheme, _, token = headers.get(b"authorization", b"").decode("latin-1").partition(" ")
    token = token.strip() if scheme.lower() == "bearer" else ""
    user, problem = None, None
    if token.startswith(auth.API_KEY_PREFIX):
        user = await anyio.to_thread.run_sync(auth.resolve_api_key, token)
    elif token and mcp_auth.enabled() and mcp_auth.looks_like_jwt(token):
        user, problem = await anyio.to_thread.run_sync(_oauth_user, token)
    if not user:
        error = "invalid_token" if token else None
        how = ("Sign in with OAuth (your MCP client does this when you connect) or send "
               "Authorization: Bearer <personal API key> (Settings -> API keys in the app)."
               if mcp_auth.enabled() else
               "Send Authorization: Bearer <your personal API key> (Settings -> API keys in the app).")
        return await _reply(
            send, 401, {"error": "unauthorized", "message": how},
            [("www-authenticate", mcp_auth.challenge(error, problem))])

    wait = _limited(user["username"])
    if wait:
        return await _reply(send, 429, {"error": "rate_limited",
                                        "message": f"Too many requests. Try again in {wait} seconds."},
                            [("retry-after", str(wait))])
    if scope.get("method") != "POST":
        # Stateless server: no server-initiated stream (GET) and no session to end (DELETE).
        # The transport spec allows 405 for both; an idle stream would only time out behind proxies.
        return await _reply(send, 405, {"error": "method_not_allowed", "message": "Use POST for MCP requests."},
                            [("allow", "POST")])
    if _manager is None or _app is None:
        return await _reply(send, 503, {"error": "unavailable", "message": "The MCP endpoint is starting."})

    import httpx

    from mcp_server import server

    # The tools call /api/agent/*, inside this process, as this person: with their
    # API key, or (OAuth) as the verified person handed over in-process.
    oauth = user.get("auth") == "oauth"
    context = server.IN_PROCESS.set({"transport": httpx.ASGITransport(app=_app),
                                     "headers": {} if oauth else {"authorization": f"Bearer {token}"},
                                     "agent": _client_name(headers),
                                     # One id per HTTP request (stateless: there is no MCP session).
                                     "session": uuid.uuid4().hex[:12]})
    delegated = auth.DELEGATED_USER.set(user if oauth else None)
    try:
        await _manager.handle_request(scope, receive, send)
    except Exception:  # noqa: BLE001 - one broken request must not take the endpoint down
        logger.warning("MCP request failed", exc_info=True)
        raise
    finally:
        auth.DELEGATED_USER.reset(delegated)
        server.IN_PROCESS.reset(context)


def _oauth_user(token):
    """(user, None) for a valid OAuth access token, else (None, reason)."""

    try:
        claims = mcp_auth.verify(token)
    except mcp_auth.InvalidToken as error:
        return None, str(error)
    user = mcp_auth.user_for(claims, auth.users)
    if user is None:
        return None, "account not active"
    return user, None


async def metadata(scope, receive, send):
    """``GET /.well-known/oauth-protected-resource[/api/mcp]`` (RFC 9728)."""

    if not (enabled() and mcp_auth.enabled()):
        return await _reply(send, 404, {"detail": {"code": "not_found", "message": "Not Found"}})
    await _reply(send, 200, mcp_auth.protected_resource_metadata(),
                 [("access-control-allow-origin", "*")])


class _Endpoint:
    """ASGI app object: Starlette's Route treats a plain function as a request handler instead."""

    def __init__(self, target):
        self.target = target

    async def __call__(self, scope, receive, send):
        await self.target(scope, receive, send)


endpoint = _Endpoint(handle)
metadata_endpoint = _Endpoint(metadata)
# RFC 9728: the metadata of https://host/api/mcp lives at
# https://host/.well-known/oauth-protected-resource/api/mcp; the bare path is
# also served for clients that look there first.
METADATA_PATHS = ("/.well-known/oauth-protected-resource/api/mcp", "/.well-known/oauth-protected-resource")
