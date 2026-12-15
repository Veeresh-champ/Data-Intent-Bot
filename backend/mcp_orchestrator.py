"""The chat agent calls *allowed* tools of external MCP servers (Phase 10C).

Flow, for one chat question:

    match (deterministic) -> choose tool + arguments -> permission check
    -> schema validation -> one tools/call -> grounded answer

Rules:

* **Opt-in by wording.** This lane runs only when the question names a
  connected, enabled server (by its name) or one of its *allowed* tools.
  Ordinary data questions never leave the platform.
* **Permissions.** The asking user needs ``integrations:read``; the tool must
  be on the connection's allowed list (set by an admin). ``call_tool`` checks
  both again, with schema validation, the circuit breaker and the audit log.
* **Loop cap.** At most ``MAX_CALLS_PER_QUESTION`` (1) tool call per question;
  the tool's output is never fed back to a planner, so it cannot trigger more
  calls (prompt-injection safe by construction).
* **Timeouts / cancellation.** The call has the connection's tool timeout and
  an overall ``asyncio.wait_for`` limit; a cancelled chat cancels the call.
* **Grounded answer.** The answer is the tool's own output, labelled as
  external and untrusted, never reworded by a model.

Arguments: a tool with no required arguments is called with ``{}``. Otherwise
the model fills them from the question (JSON only, validated against the
schema); without a model the user is told which arguments are needed.
"""

import asyncio
import json
import re

from backend import permissions

MAX_CALLS_PER_QUESTION = 1
OVERALL_TIMEOUT = 60
MAX_ANSWER_CHARS = 6000


def _norm(text):
    return re.sub(r"[\s_\-]+", " ", (text or "").lower()).strip()


def _mentions(question, phrase):
    phrase = _norm(phrase)
    if len(phrase) < 3:
        return False
    return re.search(r"(?<![a-z0-9])" + re.escape(phrase) + r"(?![a-z0-9])", _norm(question)) is not None


def available(user):
    """[(connection doc, [allowed tool dicts])] the user may use from chat."""

    if not permissions.has(user, "integrations:read"):
        return []
    from backend.mcp_connections import connections

    out = []
    try:
        docs = list(connections.find({"enabled": {"$ne": False}}))
    except Exception:  # noqa: BLE001 - no connection store means no external tools
        return []
    for doc in docs:
        allowed = set(doc.get("allowed_tools") or [])
        tools = [t for t in doc.get("tools") or [] if t.get("name") in allowed]
        if tools:
            out.append((doc, tools))
    return out


def match(question, options):
    """(doc, candidate tools) when the question names a server or an allowed tool, else None."""

    for doc, tools in options:
        named = [t for t in tools if _mentions(question, t["name"])]
        if named:
            return doc, named
    for doc, tools in options:
        if _mentions(question, doc.get("name", "")) or _mentions(question, "@" + doc.get("name", "")):
            return doc, tools
    return None


def _required(tool):
    return list((tool.get("input_schema") or {}).get("required") or [])


def choose(question, doc, tools):
    """{"tool", "arguments"} or {"tool": None, "reason"}; the model is asked only when needed."""

    if len(tools) == 1 and not _required(tools[0]):
        return {"tool": tools[0]["name"], "arguments": {}}
    from backend.config import settings

    if not settings.openrouter_api_key:
        if len(tools) == 1:
            return {"tool": None, "reason": f"The tool {tools[0]['name']} needs these arguments: "
                                            f"{', '.join(_required(tools[0]))}. No AI model is configured to fill them."}
        return {"tool": None, "reason": "Name the tool to use: " + ", ".join(t["name"] for t in tools[:10]) + "."}
    from backend.personal_agent import llm, parse_json

    catalogue = [{"name": t["name"], "description": (t.get("description") or "")[:300],
                  "input_schema": t.get("input_schema") or {"type": "object"}} for t in tools[:30]]
    system = ("You choose one tool from an external MCP server for the user's request and fill its arguments "
              "from the request only. Never invent values the request does not give. Reply with JSON only: "
              '{"tool": "<name>", "arguments": {...}} or {"tool": null, "reason": "<what is missing>"}.')
    user_msg = json.dumps({"server": doc.get("name"), "request": question, "tools": catalogue})
    reply = llm([{"role": "system", "content": system}, {"role": "user", "content": user_msg}], max_tokens=600)
    parsed = parse_json(reply.get("content") or "")
    name = parsed.get("tool")
    if not name or name not in {t["name"] for t in tools}:
        return {"tool": None, "reason": str(parsed.get("reason") or "No allowed tool fits this request.")[:300]}
    args = parsed.get("arguments") if isinstance(parsed.get("arguments"), dict) else {}
    return {"tool": name, "arguments": args}


def answer_text(server, tool, body):
    """Plain text of the tool's answer (external, shown as is)."""

    if not body.get("ok"):
        return f"{server} · {tool} did not succeed: {body.get('error') or 'the tool reported an error.'}"
    parts = [c.get("text", "") for c in body.get("content") or [] if c.get("type") == "text"]
    if not parts and body.get("structured") is not None:
        parts = [json.dumps(body["structured"], indent=2, default=str)]
    text = "\n\n".join(p for p in parts if p).strip() or "The tool returned no text."
    return text[:MAX_ANSWER_CHARS] + (" …(cut)" if len(text) > MAX_ANSWER_CHARS else "")


async def run(question, user):
    """None when the question is not for an external tool; otherwise a result dict for the chat."""

    options = await asyncio.to_thread(available, user)
    if not options:
        return None
    found = match(question, options)
    if not found:
        return None
    doc, tools = found
    base = {"server": doc.get("name"), "connection_id": doc["_id"], "trust": "external",
            "max_calls": MAX_CALLS_PER_QUESTION}
    try:
        choice = await asyncio.to_thread(choose, question, doc, tools)
    except Exception as error:  # noqa: BLE001 - the model failing is reported, not raised
        return {**base, "ok": False, "tool": None, "error": f"Could not choose a tool ({type(error).__name__})."}
    if not choice.get("tool"):
        return {**base, "ok": False, "tool": None, "error": choice.get("reason")}

    from fastapi import HTTPException

    from backend.mcp_connections import call_tool

    try:
        body = await asyncio.wait_for(call_tool(doc, choice["tool"], choice["arguments"], user), OVERALL_TIMEOUT)
    except HTTPException as refused:
        detail = refused.detail if isinstance(refused.detail, dict) else {"message": str(refused.detail)}
        return {**base, "ok": False, "tool": choice["tool"], "error": detail.get("message")}
    except asyncio.TimeoutError:
        return {**base, "ok": False, "tool": choice["tool"], "error": "The tool did not answer in time."}
    return {**base, "ok": bool(body.get("ok")), "tool": choice["tool"],
            "argument_keys": sorted(choice["arguments"]), "trace_id": body.get("trace_id"),
            "latency_ms": body.get("latency_ms"), "error": body.get("error"),
            "answer": answer_text(doc.get("name"), choice["tool"], body)}
