"""MCP UI resources for the data agent's tool results.

Tools return their JSON as text (every MCP client understands it) plus an
interactive UI resource (``ui://...``, ``text/html``) built with the official
``mcp-ui-server`` SDK. Hosts that support MCP UI render it in a sandboxed
iframe; other hosts ignore it.

Safety rules for the HTML:
  * every value from the data is HTML-escaped; nothing from a result is ever
    placed inside a <script> block except through json.dumps with "<" escaped;
  * no external scripts, styles, images or fonts (works under a strict CSP and
    cannot send data anywhere);
  * the only outward channel is ``window.parent.postMessage`` with the MCP UI
    action types ``prompt`` (ask a follow-up question) and ``notify``; the host
    decides what to do with them.
"""

import html
import json
import uuid

from mcp_ui_server import UIMetadataKey, create_ui_resource

MAX_ROWS = 50
MAX_COLUMNS = 12

_STYLE = """
:root{color-scheme:light dark;--ink:#16181d;--ink2:#5b616e;--line:#e3e5ea;--bg:#fff;--accent:#4f46e5;--soft:#f5f6f8}
@media (prefers-color-scheme:dark){:root{--ink:#eceef2;--ink2:#a2a8b4;--line:#2c3039;--bg:#16181d;--accent:#8b85ff;--soft:#1f2229}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--bg)}
.card{padding:14px 16px}.eyebrow{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink2)}
h1{font-size:16px;margin:4px 0 8px}.answer{margin:0 0 12px}.status{display:inline-block;padding:1px 8px;border-radius:99px;
font-size:12px;background:var(--soft);border:1px solid var(--line)}.wrap{overflow:auto;border:1px solid var(--line);border-radius:8px;max-height:340px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
th{position:sticky;top:0;background:var(--soft);font-weight:600}td.num{text-align:right;font-variant-numeric:tabular-nums}
.muted{color:var(--ink2);font-size:12px;margin-top:8px}.next{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
button{font:inherit;font-size:13px;padding:5px 10px;border-radius:8px;border:1px solid var(--line);background:var(--soft);color:var(--ink);cursor:pointer}
button:hover{border-color:var(--accent)}details{margin-top:10px}pre{white-space:pre-wrap;font-size:12px;background:var(--soft);padding:8px;border-radius:8px}
"""

# Sends MCP UI actions to the host. Questions are read from data-* attributes
# (already escaped by html.escape), never interpolated into script code.
_SCRIPT = """
document.addEventListener('click', function (event) {
  var button = event.target.closest('button[data-prompt]');
  if (!button) return;
  window.parent.postMessage({ type: 'prompt', payload: { prompt: button.getAttribute('data-prompt') } }, '*');
});
"""


def _esc(value):
    if value is None:
        return ""
    if isinstance(value, float):
        value = f"{value:,.2f}".rstrip("0").rstrip(".")
    elif isinstance(value, int) and not isinstance(value, bool):
        value = f"{value:,}"
    elif isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, default=str)
    return html.escape(str(value), quote=True)


def _table(rows):
    rows = [row for row in rows if isinstance(row, dict)][:MAX_ROWS]
    if not rows:
        return ""
    columns = []
    for row in rows:
        for key in row:
            if key not in columns and key != "_id" and len(columns) < MAX_COLUMNS:
                columns.append(key)
    head = "".join(f"<th>{_esc(column)}</th>" for column in columns)
    body = []
    for row in rows:
        cells = []
        for column in columns:
            value = row.get(column)
            numeric = isinstance(value, (int, float)) and not isinstance(value, bool)
            cells.append(f'<td class="{"num" if numeric else ""}">{_esc(value)}</td>')
        body.append(f"<tr>{''.join(cells)}</tr>")
    return f'<div class="wrap"><table><thead><tr>{head}</tr></thead><tbody>{"".join(body)}</tbody></table></div>'


def _page(title, inner):
    return (
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
        f"<title>{_esc(title)}</title><style>{_STYLE}</style></head>"
        f"<body><div class=\"card\">{inner}</div><script>{_SCRIPT}</script></body></html>"
    )


def _resource(kind, page, height):
    return create_ui_resource({
        "uri": f"ui://queryable/{kind}/{uuid.uuid4().hex[:12]}",
        "content": {"type": "rawHtml", "htmlString": page},
        "encoding": "text",
        "uiMetadata": {UIMetadataKey.PREFERRED_FRAME_SIZE: ["100%", f"{height}px"]},
    })


def answer_card(question, result):
    """UI for an ask_data result."""

    result = result if isinstance(result, dict) else {}
    status = result.get("status") or "unknown"
    rows = result.get("rows") or []
    suggestions = [s for s in (result.get("suggested_next_questions") or []) if isinstance(s, str)][:4]
    query = result.get("query")

    parts = [
        '<div class="eyebrow">Queryable data agent</div>',
        f"<h1>{_esc(question)}</h1>",
        f'<span class="status">{_esc(status)}</span>',
        f'<p class="answer">{_esc(result.get("answer") or result.get("message") or "")}</p>',
        _table(rows),
    ]
    if rows:
        shown = min(len(rows), MAX_ROWS)
        parts.append(f'<p class="muted">Showing {shown} row{"s" if shown != 1 else ""} from the query below.</p>')
    if query:
        parts.append(f"<details><summary>Query that ran</summary><pre>{_esc(query)}</pre></details>")
    if suggestions:
        buttons = "".join(f'<button type="button" data-prompt="{_esc(s)}">{_esc(s)}</button>' for s in suggestions)
        parts.append(f'<div class="next">{buttons}</div>')
    height = 220 + min(len(rows), 10) * 30 + (40 if suggestions else 0)
    return _resource("answer", _page(question or "Answer", "".join(parts)), min(height, 640))


def datasets_card(result):
    """UI for a list_datasets result."""

    result = result if isinstance(result, dict) else {}
    datasets = result.get("datasets") if isinstance(result.get("datasets"), list) else []
    rows = []
    for item in datasets:
        if not isinstance(item, dict):
            continue
        fields = item.get("fields") or []
        rows.append({
            "dataset": item.get("name"),
            "about": item.get("kind"),
            "records": item.get("documents"),
            "fields": item.get("field_count", len(fields) if isinstance(fields, (list, dict)) else None),
        })
    if rows:
        buttons = "".join(
            f'<button type="button" data-prompt="{_esc("Summarise the " + str(r["dataset"]) + " dataset")}">'
            f'Summarise {_esc(r["dataset"])}</button>' for r in rows[:4] if r["dataset"])
        inner = ('<div class="eyebrow">Queryable data agent</div><h1>Datasets you can query</h1>'
                 f'{_table(rows)}<div class="next">{buttons}</div>')
    else:
        inner = ('<div class="eyebrow">Queryable data agent</div><h1>No datasets yet</h1>'
                 '<p class="answer">Upload a CSV or Excel file in the app, then ask questions about it here.</p>')
    return _resource("datasets", _page("Datasets", inner), min(200 + len(rows) * 30, 520))
