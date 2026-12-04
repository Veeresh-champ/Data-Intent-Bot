# Testing report

Date: 2026-12-04 · Branch: `feature/production-readiness` · Machine: Windows 11, Python 3.10 venv,
Node 22, MongoDB 7 (local standalone).

## Results

| Suite | Command | Result |
|---|---|---|
| Backend (FastAPI) | `.venv/Scripts/python -m pytest -p no:cacheprovider` | **415 passed**, 0 failed |
| Auth service (Better Auth) | `cd auth-service && npm test` | **40 passed**, 0 failed (incl. emailed codes, passwordless, set/change password, devices) |
| Frontend types | `cd openui_test && npm run typecheck` | **0 errors** |
| Frontend lint | `npm run lint` | **0 errors**, 10 warnings (pre-existing unused types) |
| Frontend production build | `next build` (inside the e2e run) | **succeeded** |
| Live end-to-end | `python -m scripts.e2e_better_auth --admin-email <test email>` | **80 / 80 checks passed** (emailed-code sign-in, passwordless, Excel datacard upload, no overlap between any two people incl. the admin, every feature open to everyone) |
| Live end-to-end + real chat | same with `--with-llm --skip-build` (earlier run, before MFA was added) | **47 / 47 checks passed** |
| Dependency audit | `cd auth-service && npm audit` | 0 vulnerabilities |

Live tests marked `live` (real OpenRouter calls) are excluded from the default pytest run. The optional
`--with-llm` e2e step asks one real question ("total revenue by region") about the freshly uploaded CSV:
the answer came from that dataset and the figure was correct (North = 2,700).

## What the live end-to-end run proves

Real auth service + real backend (`APP_ENV=production`, `AUTH_PROVIDER=better_auth`) + production
frontend build, two throwaway databases dropped afterwards, all requests through the frontend's proxy:

* **Fresh start:** sign-in page renders; signed-out `/` redirects to `/login`; backend reports Better Auth
  with sign-up off; `/api/auth/sign-up/email` blocked; SSO providers endpoint answers.
* **First admin:** `invite-admin.js` prints a one-time link; the person enters **their own email**
  (the owner's test address) and password and is signed in with an httpOnly cookie; the link cannot be
  reused; the backend sees the admin by email.
* **Empty workspace:** no datasets, conversations, artifacts, starter questions, projects or legacy
  dashboards.
* **Upload:** CSV accepted, listed, rows readable; an `.exe` refused.
* **Isolation:** an invited analyst cannot see or read the admin's private upload, cannot open the admin
  console, create invites, see the agent map, or open the admin's conversation.
* **Roles:** admin promotes the analyst to manager; the manager can read the admin console but cannot
  change users.
* **Password link:** sets a new password, kills the old session, new password works, wrong one refused.
* **Sign-out:** succeeds and the session is rejected by the backend afterwards.

## New automated tests in this work

| File | Covers |
|---|---|
| `auth-service/test/auth.test.js` (12) | invite create/accept/reuse/expiry/revoke, no sign-up, lockout, reset links, internal secret, admin-only internal endpoints, role changes, ban |
| `auth-service/test/sso.test.js` (5) | providers listed only when configured, unknown provider refused, SSO cannot create accounts, foreign callback refused |
| `tests/test_better_auth_mode.py` (13) | session resolve and mirror, 401/503, local login off, caching, conversation isolation, manager read-only, invites, role guards, ban revokes keys, reset link audit, API keys |
| `tests/test_hardening.py` (43) | agent map scope, A2A task ownership, CSRF on /ask and /a2a, remote images and injection in generated UI, PII on secondary reads, internal/staging collections, private uploads, neutral name collision, explorer PII filters, cleanup on delete, opportunity intent |
| `tests/test_production_config.py` (3) | production guard for unsafe settings |
| `tests/test_concurrent_users.py` (2) | three people in parallel, interleaved requests: each sees only their own datasets, rows and conversations; per-request dataset scope under threads |
| `auth-service/test/mfa.test.js` (7) | MFA enable/confirm, no session without code, wrong/right code, backup code once, admin reset MFA, passkey options bound to the site |
| `auth-service/test/signup.test.js` (4) | open sign-up: standard role only, no role injection, duplicate/weak/cross-site refused, admin endpoints still blocked |
| `tests/test_agent_api.py` (+2) | MCP UI escaping / no external loads, MCP HTTP bearer token |

## Not tested

* Google / Microsoft SSO against the real providers (needs client ids; the code paths are covered with
  the providers configured as test values).
* Cloudflare Workers and Render deployments (deferred).
* Browser-level UI automation (clicking through pages in a real browser). The e2e run covers
  the same flows at the HTTP level through the real frontend server.
