# Data Intelligence Platform: audit, coverage and status

Branch: `feature/data-platform-foundation` (remote `Data-Intent-Bot`).
Last updated 2026-12-15. This file checks the master project brief line by line.
Every line is marked with one of these:

* **Done**: built, and tested as listed under "Test results".
* **Partly done**: some of it is built; the gap is stated.
* **Existing**: was already in the app before this branch; checked, not rebuilt.
* **Blocked**: waiting on a credential or a decision from the owner.
* **Not done**: not started on this branch.

Nothing here counts a mocked test as a live provider check. Mocked tests are
named as mocked.

---

## 1. Repository audit (Phase 0)

### What the app was before this branch

| Area | Found | Execution path traced |
|---|---|---|
| Frontend | Next.js (App Router, a release that differs from older docs, per `openui_test/AGENTS.md`), React, TypeScript, `@openuidev/react-ui` `AgentInterface` (chat, sidebar, routes), lucide icons, own CSS per area (`src/app/*.css`) | `cloud-chat.tsx` → `AgentInterface` routes → tool pages under `components/tools/` |
| Backend | FastAPI (`backend/main.py`), MongoDB via pymongo with a read-only connection for queries (`db.read_db`, `max_time_ms`), Better Auth sessions, roles and permissions (`permissions.require`), project isolation (`projects.allowed_collections`) | question → `chat_service` → `langchain_agent` (planner, Jev router, lane planner) → `validator.validate_query` → `query_executor` (read-only) → `result_summary` → OpenUI answer |
| Upload | `data_catalog.py`: CSV/XLSX/JSON, staging, versions, rollback, retention, temporary uploads, quality report | `POST /api/catalog/upload` → `_read_file` → `_extract_table` → `_standardize` → `_save_import` |
| Agents | MCP server (`mcp_server/`, FastMCP, stdio + Streamable HTTP), agent API with API keys (`/api/agent/*`), A2A (`a2a.py`), personal agent, in-app playground | `mcp_server/server.py` → `/api/agent/*` → same guarded pipeline |
| Integrations | Treg people sample in the Cloudflare Worker (`openui_test/people-sample.mjs`, D1 usage table), Zoom: only a link | browser → Worker `/api/people-sample` → treg |
| Infrastructure | Cloudflare Worker + D1 (`wrangler.jsonc`, `custom-worker.js` proxies `/api/*`), Render (`render.yaml`: API + auth service), MongoDB Atlas, Docker, GitHub Actions (backend, auth service, frontend, security, docker jobs) | — |

### Problems found, with causes

| # | Problem | Root cause | Status |
|---|---|---|---|
| 1 | Column mapping only renamed columns; nothing knew what a column *meant* (revenue, technology, country…) | No semantic layer: `profiling.field_roles` guessed from names alone, separately in each module | **Fixed**: `backend/semantic_mapping.py` |
| 2 | Excel title rows above the header were never detected | Rows arrive padded to 301 columns, so the "row is narrower than the header" test never passed (`_title_rows` measured padded width) | **Fixed**: width = last filled cell |
| 3 | Provenance could not point at the file's own rows | Source row numbers were dropped at import; nothing stored them | **Fixed**: `app_dataset_rows` keeps row/line/record numbers per record and version |
| 4 | Upload preview was a small modal | Design: preview rendered inside the catalog dialog | **Fixed**: full-screen import workspace |
| 5 | MCP server lacked inspect_dataset, get_insights, get_analytics, get_data_provenance | Not built | **Fixed** |
| 6 | No way to connect *to* other MCP servers | Not built (only `personal_agent.py` for A2A) | **Fixed**: MCP client manager |
| 7 | Zoom was only a link | Not built | **Fixed**: OAuth meeting creation (live check blocked, see Phase 8) |
| 8 | Treg endpoint id was a constant; secret named `TREG_TOKEN`; no price check | Built before the brief | **Fixed**: catalog discovery, price gate, `TREG_API_TOKEN` |
| 9 | The planner never saw what columns mean | Schema context listed field names and types only | **Fixed**: confirmed meanings added to the planner context |
| 10 | Backup and experiment files in `backend/` (`*_backup.py`, `*_before_*.py`, `gemini_test.py`) | Kept by hand during earlier work | Not tracked or imported. **Not deleted**: removing them is the owner's call |
| 11 | `next build` failed with EPERM | OneDrive turned an old `.next/static` folder into a cloud placeholder that Node cannot delete | Fixed locally by deleting the generated folder; keep `.next` out of OneDrive sync |

Not found: broken endpoints in the existing test suite (the suite passed before any change), or inconsistent API shapes worth breaking compatibility for.

---

## 2. Coverage, phase by phase

### Phase 1: UI components (21st.dev references)

| Line | Status | Where / gap |
|---|---|---|
| Check docs and compatibility; don't install blindly | Done | Components are rebuilt in the app's CSS, not installed (no new npm dependencies), so nothing clashes with this Next/React version |
| AI Search Hero | **Done (not yet checked by eye)** | `components/ai-search-hero.tsx` replaces the library welcome via `AgentInterface.Welcome` children: one centred column in normal flow (nothing positioned over the text, so it cannot overlap), live dataset/record counts, suggestion chips grouped by dataset. Production build passes; a signed-in visual check is still needed |
| AI Prompt Box (submit, Enter, loading, clear, voice, responsive) | **Done** on the welcome screen: `AiPromptBox` (Enter sends, Shift+Enter new line, Esc clears, stop while answering, voice input where supported, 4,000-character limit, grows with text, mobile layout). Inside a thread the library composer is kept |
| Suggestions after answers | Existing (improved) | `query-results.tsx` `FollowUpSuggestions` from `result_summary.follow_ups`; clickable, run only when picked. The planner now gets confirmed meanings (Phase 7) |
| KPI Stat Card | Existing, reused | `query-results.tsx`, `project-dashboard.tsx`; new `StatCard` in the import workspace; values come from data |
| Results table (Origin UI): sort, pages, search, scroll, export, empty states | Existing | `query-results.tsx` (page sizes 10/25/50, search, sort, CSV export controlled by permission) |
| Five-person Sheet | Existing (improved) | `people-sample-sheet.tsx`: now shows the not-configured message and the catalog price |
| Drag-and-drop upload: validation, progress, errors, supported files | Existing | `file-dropzone.tsx` + upload progress in `dataset-upload.tsx` |
| Import Patchbay: original columns, samples, types, suggested meaning, confidence, status, corrections | Done | `import-patchbay.tsx` + new `semantic-mapping.tsx` in the workspace's Map step |
| Reusable design system | Partly done | Shared `qc-*` tokens; new `iw-*`, `sm-*`, `mc-*` classes use the same variables |

### Phase 2: semantic mapping engine

| Line | Status | Where |
|---|---|---|
| Read worksheets, detect headers (incl. title rows) | Done | `data_catalog._read_file/_extract_table` (+ title-row fix) |
| Types, values, missing, duplicates, categorical, numeric, dates, geography, money, identifiers, relationships | Done | `semantic_mapping.profile_column`, `value_evidence`, `relationships` |
| Meaning not from names only; rules + profiling | Done | Name rules **and** value evidence (emails, URLs, countries/cities, technology words, dates, years, phones) |
| AI-assisted classification | **Not done, on purpose** | The engine is deterministic and explains every choice. Low confidence goes to a person, not to an LLM guess. An LLM pass can be added as a *suggestion* source later |
| Brief's examples (employee_total, annual_revenue, contract_end, technology_used, market, deployment) | Done | Tested in `tests/test_semantic_mapping.py` |
| Each mapping: original, meaning, type, category, confidence, reason, samples, status | Done | Personal data samples hidden |
| Manual correction; low confidence = needs review | Done | Confidence below 0.7 means needs review. Publishing is blocked until each column is reviewed |
| Saved with versions | Done | `app_dataset_mappings`, `mapping_version`; `PUT` refuses stale versions (409); history route |
| All modules use the confirmed mapping | Done | `profiling.field_roles` (dashboards, opportunities), provenance, the query planner, and now the Insights page and Analytics lab charts (`backend/chart_explain.apply_mapping` / `metric_of`). Only a *confirmed* mapping changes chart roles |

### Phase 3: full-screen import workspace

| Line | Status |
|---|---|
| Upload → Preview → Profile → Map → Validate → Confirm/Publish | Done (`import-workspace.tsx` steps) |
| Full viewport, no small modal | Done (portal, whole screen) |
| Spreadsheet preview: sticky headers, scrolling, worksheet tabs, row/column counts, column search, type marks, mapping status, quality | Done |
| Original next to mapped fields | Done (Map step) |
| Save, cancel, confirm | Done |
| Large files | Partly done: the preview shows the first 200 rows (`WORKSPACE_ROWS`), import is done server-side in batches; no paged preview beyond 200 rows |
| Keep staging, rollback, retention | Done (unchanged paths; covered by the existing suite) |

### Phase 4: datacards and catalog

| Line | Status |
|---|---|
| Built from metadata, not hardcoded | Existing |
| Name, description, category, records, quality, owner, permissions | Existing |
| Column count, available dimensions/measures | Existing (fields panel) |
| Last updated | **Done on this branch** (version + import date on the card) |
| Mapping state | **Done on this branch** (confirmed vX / N to review) |
| Completeness | Existing (quality panel) |
| Relationships, related datasets, KPIs on the card | **Done**: "Related & KPIs" on each card (`GET /api/catalog/{name}/card`, `backend/datacard_extras.py`): records, main-measure total/average from column meanings, distinct companies/countries/technologies; candidate keys and repeated companies; related datasets the user may read, with the count of actually shared company/website/id values (strong) or shared dimensions (weak) |
| Preview, search, filter, export, provenance, history, compare | Existing (file view, catalog search, export by permission, import history, compare) |
| Drill-down, change chart type from the card | **Done**: "Drill down" on each KPI and "Compare" on each related dataset open a question in chat; every Insights card and lab tile whose data fits several shapes has a "View as" switch (bars / columns / donut, Pareto kept where it applies; donut only for small non-negative parts) |

### Phase 5: provenance

| Line | Status |
|---|---|
| Dataset id, filename, worksheet, original columns, version, filters, aggregation, calculation, query id | Done (`provenance.build`, `query_fingerprint`) |
| Real source row references, never invented | Done: the validated leading filter is re-run on the read-only connection, and the stored file row numbers are shown. The panel says so when rows can't be traced (e.g. after `$group`) |
| Plain-language explanation | Done (`provenance.explanation`) |
| Panel from chatbot answers | Done (`query-inspector.tsx` SourceRowsPanel) |
| Panel from charts and insights | **Done**: "Show source rows" on every chart (`GET /api/analytics/chart-source`): how many records have every charted column, how many are left out, and the first 20 records with their original file row numbers; personal-data columns never read |

### Phase 6: insights and analytics redesign

| Line | Status |
|---|---|
| Overview: KPIs, trends, top/bottom, geography, quality, findings | Existing (`project-dashboard.tsx`, Insights hub, maps) |
| Exploration charts | Existing for most (bar, line, area, pie/donut, treemap, heatmap, scatter, histogram, map, Sankey, network in the analytics lab). Box/violin plots, correlation matrix and Pareto were not checked one by one |
| Advanced: forecasting, clustering, anomalies, statistical tests | Existing: trends, anomalies, outliers (`auto_insights.py`). **Added**: regression (least squares on the best predictor of the main measure, R², slope, typical error, fitted line on the scatter) and k-means clusters on standardised measures (`data_views.py`). Scenario analysis: not done |
| Explanation for every chart (12 points) | **Done**: `backend/chart_explain.explain` adds question, chart, how to read, finding, numbers, columns with meanings, records used/left out, scope, method, caveats, why it matters, action (+ next question, source versions) to every Insights card and lab tile; `explain-panel.tsx` shows it behind "Explain this chart" |
| Insights Studio (observation → evidence → implication → next question) | **Done**: "Insights Studio" layout on the Insights page (chart + four steps per finding; next question runs only when clicked) |
| Pick charts from structure and meanings; "More visualizations" | **Done**: confirmed meanings set roles and the main measure (e.g. a confirmed technology column becomes a group-by, a confirmed revenue column the main measure, identifiers/contacts are never charted). The lab has a "More visualizations" toggle with up to 12 further charts the data supports |

Still open in Phase 6: per-chart provenance button (row-level), box/violin/correlation-matrix checks one by one, regression/clustering/scenario analysis, and a by-eye check of the new layout in a signed-in browser.

### Phase 7: chatbot and contextual suggestions

| Line | Status |
|---|---|
| Find "AWS" as a technology, find the right field | **Done on this branch**: confirmed meanings (e.g. `technology=tech_stack`) are added to the planner context, with the rule that technology questions filter that field case-insensitively. Detection also recognises AWS/Azure/GCP/… values when suggesting meanings |
| Validated query, real counts, provenance | Existing (validator, read-only executor, provenance panel) |
| Related questions, only ones the data supports, never run on their own | Existing (`result_summary.follow_ups` from real fields; run only when clicked) |
| Keep inspection and guardrails | Kept (no change to validator or executor) |

Not verified: a live LLM answer to "Show companies using AWS" on real data. That needs the model key and a dataset with a confirmed technology column.

### Phase 8: Zoom

| Line | Status |
|---|---|
| Booking link `https://scheduler.zoom.us/sredeep`, visible, official page, configurable | Done (sidebar → Meetings; `ZOOM_SCHEDULER_URL` / `NEXT_PUBLIC_ZOOM_SCHEDULER_URL`, `off` hides it) |
| Embedded scheduler | Not done on purpose: opens the official page in a new tab; embedding was not confirmed as supported |
| OAuth connect, title, description, date/time, time zone, duration, invitees, security (waiting room, passcode), create, link, copy, open, upcoming list | Done (`backend/zoom_meetings.py`, `zoom-meetings.tsx`) |
| Secrets server-side; token refresh; state check; time zones; permissions; errors; rate limits | Done: tokens Fernet-encrypted; state is single-use, hashed and tied to the user; refresh happens before expiry and once after a 401; 429 is reported |
| Success only when Zoom confirms | Done (only a 201 with a `join_url`) |
| No credentials → setup state | Done |
| **Live check with a real Zoom app** | **Blocked**: needs `ZOOM_CLIENT_ID/SECRET/REDIRECT_URI`. Tests use a fake Zoom (mocked) |

### Phase 9: Treg five-person sample

| Line | Status |
|---|---|
| Read integrate.md and llms.txt; real schemas | Done before this branch (see `docs/PEOPLE_SAMPLE.md`); the catalog response format was re-checked with one public, free, unauthenticated request |
| Browser → backend auth → Worker → treg → D1 | Done (the Worker checks the session against the backend) |
| Secret `TREG_API_TOKEN` in `X-Treg-Token`; never in code, logs or browser | Done (`TREG_TOKEN` still read for the old deployment) |
| Exact not-configured message | Done (Worker and sheet) |
| Catalog discovery, use the returned id | Done: `GET /catalog/search` (`companyenrich people search`, then `people`). Note: `q=people` alone does not return `companyenrich.people.search` in its top results, hence the first query |
| Call `/call/<id>`, page size 5, filters seniority/department/country | Done |
| Price check before calling | Done: catalog `per_result` price × 5 (≈ $0.098 today) must be ≤ `TREG_MAX_COST_USD`; otherwise nothing is called |
| Reuse the answer's criteria; validate | Done. **Industry is shown but not applied**: the provider has no industry filter |
| Sheet with real fields and all states; no fake people | Done |
| One D1 row per request with timestamp, user, criteria, endpoint id, rows, call id, cost micro; `X-Treg-Meta: customer=<user id>`; original cost kept; micro → $ | Done |
| Logging, history, costs, rate limits, permissions, errors, duplicate protection | Done (idempotency key; `GET /api/people-sample/usage`; `GET /api/people-sample/status`) |
| Mocks only in isolated tests; no billable calls | Done. **No live call has been made** |
| **Live verification** | **Blocked**: waits for Deep's dedicated token |

### Phase 10: MCP and agents

| Line | Status |
|---|---|
| A. Official-SDK server with the 8 tools; stdio + Streamable HTTP | Done (4 tools added; all go through the secured `/api/agent/*`) |
| B. MCP client: add, configure, auth, initialize, tools/list, discovery, schema validation, tools/call, results, test, health, disconnect; secrets never in browser | **Done on this branch** (`backend/mcp_connections.py`) |
| B. Transport choice | Partly done: Streamable HTTP only. stdio would start programs on the API server, so it is refused on purpose |
| B. OAuth 2.1 | **Done** (`backend/mcp_oauth.py`): protected-resource discovery (401 `resource_metadata` / RFC 9728), authorization-server metadata (RFC 8414), dynamic client registration (RFC 7591) or an admin-given client, authorization code + PKCE S256 (servers without S256 are refused), `resource` indicator, single-use hashed state tied to the admin, encrypted tokens, refresh before expiry. Tested end to end against a local authorization server in front of a real MCP server |
| C. Orchestration: intent → tools → arguments → permissions → execute → grounded answer | **Done**: `backend/mcp_orchestrator.py`. A chat question that names a connected server or an allowed tool is matched deterministically; the model fills arguments only when the tool needs them (validated against the schema); the answer is the tool's own output, labelled external |
| C. Limits, timeouts, retries, circuit breaker, trace ids, audit, per-tool permissions | Done for external MCP calls |
| C. Cancellation, safe parallel calls, loop prevention for external tools | **Done**: one call per question, overall timeout, cancelled with the chat request; tool output is never fed back to a planner, so it cannot trigger more calls |
| C. Multi-user isolation | Existing (projects and datasets). External MCP connections are org-wide and admin-only |
| A2A kept | Kept, unchanged |
| D. UI: servers, type, status, auth status, tools, last success, last error, history, response time; add/test/refresh/enable/disable/disconnect/logs/test tools | **Done** (Agent connections → External MCP servers) |
| "Connected" only after a real health check | Done |

### Phase 11: security (checked on this branch's changes)

* New routes all require a session and permission: `integrations:manage/read` for MCP, `datasets:read` plus owner/admin for mappings, a session for Zoom and the people sample.
* Secrets: Zoom tokens and MCP secrets are encrypted at rest and never returned. The Treg token stays in the Worker only.
* SSRF guard for MCP URLs in production (https only; public addresses only; no credentials in URLs; redirects not followed).
* OAuth state is single-use, hashed, has a TTL and is tied to the user.
* PII: samples are hidden in the mapping UI; MCP call logs store argument names, never values.
* Not done on this branch: a full re-audit of CORS/CSRF, dependency scanning beyond the CI security job, or prompt-injection tests for external MCP tool output (it is shown to admins only and never fed to the planner).

### Phase 12: performance

* Indexes added: source rows `(d, r)`, mappings by name/version, OAuth state TTL, MCP calls with a 90-day TTL.
* Source-row lookups re-run only the validated leading filter, with a limit of 20 and `max_time_ms`.
* The catalog lookup in the Worker is cached for an hour.
* Not done: load testing, memory profiling of very large workbooks.

### Phase 13: testing

See "Test results". Not done: Docker build, an end-to-end browser run (no local sign-in), live Zoom, live Treg.

---

## 3. Test results (all run on 2026-12-15, on this branch)

| Check | Result |
|---|---|
| Backend suite `pytest tests` | **565 passed**, 0 failed |
| Worker and frontend unit tests `npm run test:unit` | **54 passed**, 0 failed (incl. 8 new Treg catalog/price tests, **mocked** treg) |
| Frontend typecheck `tsc --noEmit` | clean |
| Frontend lint (changed files) | clean |
| Production build `next build` | passed |
| MCP client tests | 7 passed, against a **real** local MCP server (official SDK) over Streamable HTTP |
| Zoom tests | 11 passed, **mocked** Zoom API |
| Sample-data end-to-end (scratch script on a throwaway database) | 36/36 checks: xlsx with title row, blank row, duplicate and 2 sheets; semicolon CSV; JSON; real row numbers in provenance; dashboards/insights; mapping versions; isolation. Sample datasets deleted and the database dropped afterwards |
| Docker build | not run |
| Live Zoom / live Treg | not run (no credentials) |

---

## 4. Environment variables added

| Variable | Where | Purpose |
|---|---|---|
| `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_REDIRECT_URI` | Render (API) | Zoom OAuth app. Redirect = `<frontend>/api/integrations/zoom/callback` |
| `ZOOM_TOKEN_KEY` | Render (API) | Encrypts Zoom tokens (falls back to a key derived from `AUTH_INTERNAL_SECRET`) |
| `ZOOM_SCHEDULER_URL` / `NEXT_PUBLIC_ZOOM_SCHEDULER_URL` | API / frontend | Booking page (default `https://scheduler.zoom.us/sredeep`) |
| `MCP_SECRET_KEY` | Render (API) | Encrypts external MCP secrets |
| `MCP_ALLOW_PRIVATE_HOSTS`, `MCP_CLIENT_TIMEOUT_SECONDS`, `MCP_TOOL_TIMEOUT_SECONDS` | API | SSRF override and timeouts |
| `MCP_OAUTH_REDIRECT_URI` | API (optional) | OAuth callback; default `<FRONTEND_URL>/api/mcp/oauth/callback` |
| `TREG_API_TOKEN` | Cloudflare Worker **secret** | `npx wrangler secret put TREG_API_TOKEN` |
| `TREG_MAX_COST_USD` | Worker var | Price limit per sample (default 0.25) |

## 5. Deployment

* Nothing from this branch is deployed. Render auto-deploys a different branch. Cloudflare is deployed only when the owner approves.
* Before deploying: set the variables above; for Zoom, add the redirect URI in the Zoom app with scopes `meeting:write:meeting`, `meeting:read:list_meetings`, `user:read:user`.
* After the Treg token is set: run one real sample (about $0.098) and check the D1 row against treg's call id and cost.

## 6. Still open (in priority order)

1. Phase 6 leftovers: scenario analysis; by-eye check of the new panels.
2. Phase 1: check the new hero and prompt box by eye in a signed-in session.
6. Live checks: Zoom (needs the app credentials), Treg (needs the token), a Docker build, a browser end-to-end run.
