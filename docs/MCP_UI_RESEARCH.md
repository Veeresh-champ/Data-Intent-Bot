# MCP UI: research and integration

Status: **implemented and demonstrable** in *Agent connections → Try MCP*.

## What MCP UI is

MCP UI (mcpui.dev) extends the Model Context Protocol so a tool result can carry an interactive view as
an **embedded resource** with a `ui://` URI. The host (the chat app) renders it, typically in a
sandboxed iframe, and the view talks back with `postMessage` "UI actions" (`prompt`, `tool`, `intent`,
`notify`, `link`, `ui-size-change`). Hosts that do not support it simply see an extra resource and
ignore it, so it is backwards compatible with plain MCP clients.

Content types: `rawHtml` (inline HTML), `externalUrl` (an iframe URL) and `remoteDom` (a script that
builds host-native components). The ecosystem has since aligned with the official MCP Apps extension
(`ui://` resources, same iframe + postMessage model); the server SDK used here emits the format both
understand.

## Choices

| Decision | Choice | Reason |
|---|---|---|
| Server SDK | official `mcp-ui-server==1.0.0` (Python), `create_ui_resource` | first-party, tiny, matches our Python MCP server |
| Content type | `rawHtml` | self-contained; no second web server; works offline and under a strict CSP |
| Host renderer | own 70-line component `openui_test/src/components/mcp-ui-frame.tsx` | `@mcp-ui/client` adds ~1.8 MB and pulls the MCP TS SDK and zod v3, which conflicts with the app's zod v4; the HTML resource case needs only an iframe and a message handler |
| Tools with UI | `ask_data` (answer card: answer, table, query, follow-up buttons), `list_datasets` (library card) | the two results that benefit most from a visual |

## Security model

* **Iframe sandbox:** `sandbox="allow-scripts"` only, without `allow-same-origin`. The view gets an
  opaque origin: no access to the app's cookies, storage or DOM, cannot call the API as the user,
  cannot navigate the top page, open pop-ups or submit forms. `referrerPolicy="no-referrer"`.
* **Messages:** accepted only when `event.source` is that iframe's own window, and only `prompt`
  (trimmed, max 500 chars, then run as an `ask_data` question with the user's own permissions) and `ui-size-change`
  (clamped 120–720 px). Everything else is ignored.
* **Generated HTML** (`mcp_server/ui.py`): every value from data is `html.escape`d; follow-up questions
  travel in `data-prompt` attributes, never inside script code; no external scripts, styles, fonts or
  images, so the view cannot send data anywhere. Rows are capped (50 rows, 12 columns).
* Only resources with a `ui://` URI and `text/html` MIME type are rendered.
* The MCP **HTTP** transport (`python -m mcp_server.server --http`) requires
  `Authorization: Bearer <MCP_HTTP_TOKEN>` (32+ chars); stdio is unchanged.

## How to see it

1. Sign in as an admin, upload a CSV.
2. *Agent connections → Try MCP*, pick `list_datasets` or `ask_data`, run.
3. The steps show `initialize → tools/list → tools/call → ui resource`, then the interactive card.
   Clicking a follow-up button inside the card asks that question next (the `prompt` action).

The backend side is `backend/agent_playground.py` (`ui_resources` in the response); any external MCP
client that supports MCP UI (for example via the stdio server) receives the same resources.

## Tests

* `tests/test_agent_api.py::test_mcp_ui_escapes_data_and_has_no_external_loads` – a malicious value
  (`<script>`, `" onmouseover=`) comes out escaped; no `src=`/`href=` to external hosts.
* `tests/test_agent_api.py::test_mcp_http_transport_requires_token` – 401 without/with a wrong token.
* the playground test asserts the `ui resource` step and a `ui://` resource in the response.

## Not done

* `remoteDom` / `externalUrl` resources and the `tool` / `intent` / `link` actions are not used; they
  are not needed for the two views and each widens what the iframe can trigger.
* MCP UI views are shown in the Agent connections playground, not inside the main chat stream
  (the main chat renders answers with OpenUI, which already provides interactive components).
