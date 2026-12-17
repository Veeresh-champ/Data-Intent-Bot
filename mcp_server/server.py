"""Queryable Data Agent as an MCP server.

Wraps the backend's agent API (``/api/agent/*``) so any MCP client (Claude
Desktop, Claude Code, a custom agent, another company's personal agent) can
use our data without its own database access, schema knowledge or keys: this
server holds one personal API key and knows which endpoint to call for what.

Run it:

    # stdio, for Claude Desktop / Claude Code / local agents
    python -m mcp_server.server

    # Streamable HTTP, for remote agents (http://127.0.0.1:8765/mcp).
    # Requires MCP_HTTP_TOKEN: clients send "Authorization: Bearer <token>".
    python -m mcp_server.server --http --port 8765

Environment:

    QC_API_URL   backend base URL           (default http://127.0.0.1:8000)
    QC_API_KEY   a personal key, qc-...      (Settings -> API keys in the app)
    QC_PROJECT   optional default project id to scope every call
    MCP_HTTP_TOKEN  required with --http: shared bearer token (32+ characters)
                    every HTTP client must send. The server acts with QC_API_KEY's
                    permissions, so never expose it without this token.
"""

import argparse
import contextvars
import hmac
import json
import os
import sys
import uuid

import warnings

import httpx

# FastMCP's settings model (pydantic-settings) warns about its own 'lifespan'
# field on import; it is harmless and not ours to fix, so keep consoles clean.
warnings.filterwarnings("ignore", message=r"Field 'lifespan' has an incomplete definition",
                        module=r"pydantic_settings\..*")

from mcp.server.fastmcp import Context, FastMCP  # noqa: E402
from mcp.types import TextContent, ToolAnnotations  # noqa: E402

from mcp_server import ui  # noqa: E402

API_URL = os.getenv("QC_API_URL", "http://127.0.0.1:8000").rstrip("/")
API_KEY = os.getenv("QC_API_KEY", "")
DEFAULT_PROJECT = os.getenv("QC_PROJECT") or None
TIMEOUT = float(os.getenv("QC_TIMEOUT_SECONDS", "120"))
SESSION = uuid.uuid4().hex[:12]

# Set by the backend's in-app playground (backend/agent_playground.py) when it
# runs this server in-process: calls then go straight to the FastAPI app with
# the signed-in user's own credentials instead of QC_API_KEY over the network.
IN_PROCESS = contextvars.ContextVar("in_process", default=None)

mcp = FastMCP(
    "queryable-data-agent",
    instructions=(
        "You are talking to a data agent that answers questions about the datasets its users "
        "uploaded. Start with list_datasets to see what exists. "
        "Use ask_data for factual questions, find_opportunities for business use cases, and "
        "profile_options + match_profile to find accounts that fit the person you work for. "
        "inspect_dataset explains each field's meaning; get_insights and get_analytics return computed "
        "findings; get_data_provenance shows the file, worksheet and source rows behind a result. "
        "Pass caller_context (one line about the person you work for: role, industry, market, goal) "
        "so results can be judged against their needs. Answers include the executed query and rows: "
        "quote values from the rows, never invent them. status 'unanswerable' or 'no_data' means the "
        "data does not contain it; say so instead of guessing."
    ),
)


def _headers(ctx: Context | None, caller_context: str | None):
    agent = "mcp-client"
    try:
        info = ctx.session.client_params.clientInfo  # type: ignore[union-attr]
        agent = info.name if info and info.name else agent
    except Exception:  # noqa: BLE001 - client info is optional
        pass
    local = IN_PROCESS.get()
    if agent == "mcp-client" and local and local.get("agent"):
        agent = local["agent"]  # stateless HTTP: no initialize on this request, so the client's User-Agent
    session = (local or {}).get("session") or SESSION
    headers = {"X-Agent-Name": agent[:64], "X-Agent-Session": session, "X-Agent-Channel": "mcp"}
    if local:
        headers.update(local.get("headers") or {})
    elif API_KEY:
        headers["Authorization"] = f"Bearer {API_KEY}"
    if caller_context:
        headers["X-Agent-Persona"] = " ".join(caller_context.split())[:300]
    return headers


async def _call(method, path, ctx, caller_context=None, **kwargs):
    local = IN_PROCESS.get()
    client = (httpx.AsyncClient(transport=local["transport"], base_url="http://in-process", timeout=TIMEOUT)
              if local else httpx.AsyncClient(base_url=API_URL, timeout=TIMEOUT))
    async with client:
        response = await client.request(method, path, headers=_headers(ctx, caller_context), **kwargs)
    if response.status_code >= 400:
        try:
            detail = response.json().get("detail")
        except ValueError:
            detail = response.text[:300]
        message = detail.get("message") if isinstance(detail, dict) else detail
        return {"status": "error", "http_status": response.status_code, "message": message}
    return response.json()


# Every tool only reads: clients may run them without asking for write approval.
READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)


def _project(project):
    return project or DEFAULT_PROJECT


def _with_ui(result, card):
    """JSON text for every client, plus an MCP UI resource for hosts that render it."""

    content = [TextContent(type="text", text=json.dumps(result, ensure_ascii=False, default=str))]
    if isinstance(result, dict) and result.get("status") != "error":
        try:
            content.append(card())
        except Exception:  # noqa: BLE001 - the UI is optional; the JSON is the answer
            pass
    return content


@mcp.tool(annotations=READ_ONLY)
async def list_datasets(ctx: Context, dataset: str | None = None, project: str | None = None) -> list:
    """List the datasets this agent can query: name, kind of records, row count and field names.

    Call this first. Pass dataset=<name> to get one dataset's field types and sample values.
    """

    params = {k: v for k, v in {"project": _project(project), "dataset": dataset}.items() if v}
    result = await _call("GET", "/api/agent/datasets", ctx, params=params or None)
    if dataset:  # one dataset's field details: JSON only
        return [TextContent(type="text", text=json.dumps(result, ensure_ascii=False, default=str))]
    return _with_ui(result, lambda: ui.datasets_card(result))


@mcp.tool(annotations=READ_ONLY)
async def ask_data(question: str, ctx: Context, caller_context: str | None = None,
                   project: str | None = None) -> list:
    """Ask a plain-English question about the data (counts, lists, rankings, comparisons, filters).

    Returns: status (answered | no_data | unanswerable | general | failed), answer text, the exact
    read-only query that ran, up to 50 result rows, intent, and suggested_next_questions.
    caller_context: one line about the person you work for, e.g. "Head of Sales planning next
    quarter's targets". Used for logging and evaluation, never for access.
    """

    result = await _call("POST", "/api/agent/ask", ctx, caller_context,
                         json={"question": question, "project": _project(project)})
    return _with_ui(result, lambda: ui.answer_card(question, result))


@mcp.tool(annotations=READ_ONLY)
async def find_opportunities(ctx: Context, caller_context: str | None = None,
                             project: str | None = None) -> dict:
    """Business use cases the data supports (e.g. a pre-renewal campaign, expansion,
    cloud migration), each with status, recommended action, timing and the top accounts with the
    field-level evidence behind them. 'needs_data' means the field is missing, not that the answer is no.
    """

    params = {"project": _project(project)} if _project(project) else None
    return await _call("GET", "/api/agent/opportunities", ctx, caller_context, params=params)


@mcp.tool(annotations=READ_ONLY)
async def profile_options(ctx: Context, project: str | None = None) -> dict:
    """Valid values for match_profile: industries, countries, size/revenue bands and use-case ids."""

    params = {"project": _project(project)} if _project(project) else None
    return await _call("GET", "/api/agent/profile-options", ctx, params=params)


@mcp.tool(annotations=READ_ONLY)
async def match_profile(ctx: Context,
                        industries: list[str] | None = None,
                        countries: list[str] | None = None,
                        sizes: list[str] | None = None,
                        revenues: list[str] | None = None,
                        growth: bool | None = None,
                        use_case: str | None = None,
                        include_unknown: bool = True,
                        limit: int = 20,
                        caller_context: str | None = None,
                        project: str | None = None) -> dict:
    """Rank accounts that fit an ideal customer profile (the person you work for sells to them).

    sizes / revenues use bands: small, mid, large, enterprise (percentiles within each dataset).
    Returns a drop-out funnel, ranked accounts with a score, per-criterion fit
    (match / unknown / any) and evidence, plus notes on missing data. Call profile_options first.
    """

    body = {
        "project": _project(project),
        "use_case": use_case,
        "include_unknown": include_unknown,
        "limit": max(1, min(limit, 200)),
        "profile": {"industries": industries or [], "countries": countries or [], "sizes": sizes or [],
                    "revenues": revenues or [], "growth": growth},
    }
    return await _call("POST", "/api/agent/match", ctx, caller_context, json=body)


@mcp.tool(annotations=READ_ONLY)
async def inspect_dataset(dataset: str, ctx: Context, project: str | None = None) -> dict:
    """One dataset in depth: row count, source file and worksheet, data quality, and what each field
    means (semantic mapping with confidence and review status). Use it before writing questions that
    depend on a specific field, e.g. which column holds the technology or the country.
    """

    params = {"project": _project(project)} if _project(project) else None
    return await _call("GET", f"/api/agent/datasets/{dataset}/inspect", ctx, params=params)


@mcp.tool(annotations=READ_ONLY)
async def get_insights(dataset: str, ctx: Context, project: str | None = None) -> dict:
    """Ranked, evidence-based findings computed from every record of one dataset (concentration,
    outliers, gaps, leaders). Each finding carries its numbers; quote them, never invent new ones.
    """

    params = {k: v for k, v in {"collection": dataset, "project": _project(project)}.items() if v}
    return await _call("GET", "/api/agent/insights", ctx, params=params)


@mcp.tool(annotations=READ_ONLY)
async def get_analytics(dataset: str, ctx: Context, project: str | None = None) -> dict:
    """Computed analytics for one dataset: KPIs, distributions, comparisons and the analyses the data
    supports. Analyses the data cannot support are left out rather than estimated.
    """

    params = {k: v for k, v in {"collection": dataset, "project": _project(project)}.items() if v}
    return await _call("GET", "/api/agent/analytics", ctx, params=params)


@mcp.tool(annotations=READ_ONLY)
async def get_data_provenance(query: dict, ctx: Context, project: str | None = None) -> dict:
    """Where a result came from. Pass the exact `query` object an ask_data answer returned. Returns the
    dataset, file, worksheet, original column names, filters, calculation, mapping version and the real
    source row numbers in the original file (or the reason they cannot be listed).
    """

    return await _call("POST", "/api/agent/provenance", ctx, json={"query": query, "project": _project(project)})


@mcp.resource("queryable://manifest")
async def manifest() -> str:
    """What this data agent can do (its agent card)."""

    async with httpx.AsyncClient(base_url=API_URL, timeout=30) as client:
        return json.dumps((await client.get("/api/agent/manifest")).json(), indent=2)


@mcp.prompt()
def research_for(person: str) -> str:
    """Starter prompt: research the data on behalf of a person."""

    return (f"You work for: {person}. Use the queryable-data-agent tools to find the 3 most useful, "
            "evidence-backed insights in the data for this person. Start with list_datasets, then use "
            "ask_data, find_opportunities and match_profile. Pass caller_context every time. For each "
            "insight give the numbers, the query or evidence behind it, and why it matters to them.")


class BearerTokenMiddleware:
    """ASGI middleware: every HTTP request must carry the shared bearer token."""

    def __init__(self, app, token):
        self.app = app
        self.token = token.encode("utf-8")

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        scheme, _, value = headers.get(b"authorization", b"").partition(b" ")
        if scheme.lower() != b"bearer" or not hmac.compare_digest(value.strip(), self.token):
            body = json.dumps({"error": "unauthorized", "message": "Send Authorization: Bearer <MCP_HTTP_TOKEN>."}).encode()
            await send({"type": "http.response.start", "status": 401,
                        "headers": [(b"content-type", b"application/json"), (b"www-authenticate", b"Bearer")]})
            await send({"type": "http.response.body", "body": body})
            return
        return await self.app(scope, receive, send)


def http_app(token):
    """The Streamable HTTP app behind bearer-token authentication."""

    if len(token or "") < 32:
        raise ValueError("MCP_HTTP_TOKEN must be set to 32+ random characters to serve MCP over HTTP.")
    return BearerTokenMiddleware(mcp.streamable_http_app(), token)


def main():
    parser = argparse.ArgumentParser(description="Queryable Data Agent MCP server")
    parser.add_argument("--http", action="store_true", help="serve Streamable HTTP instead of stdio")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if args.http:
        import uvicorn

        try:
            app = http_app(os.getenv("MCP_HTTP_TOKEN", ""))
        except ValueError as error:
            print(error, file=sys.stderr)
            sys.exit(2)
        uvicorn.run(app, host=args.host, port=args.port)
    else:
        mcp.run()


if __name__ == "__main__":
    main()
