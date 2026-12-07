# User roles and permissions

Status: **implemented**. Every rule below is enforced **on the server** (FastAPI dependencies and query
filters). The sidebar only hides what a role cannot use; hiding is a convenience, not the control.

## The short version (current rule)

* **Standard users get the workspace**: chat, the Tools (data explorer, analytics lab, insights,
  automated insights, monitors, opportunities, geo), Artifacts, and My workspace (their own datasets
  and the prompt library), plus their own Settings.
* **Administrators get everything**: the workspace plus the Admin section (Admin console, Agent
  connections, Agent map, Integrations). Managers see the Admin console read-only and nothing else
  from the Admin section.
* **Nobody's work overlaps with anyone else's**, the admin included: conversations, uploads (datacards),
  start-screen suggestions, agent-call history and results belong to the person who made them. A
  private datacard is readable only by its uploader; it is shared only when the uploader picks
  "share with everyone". Many people can use the app at the same moment without mixing answers.
* **Only managing people stays with the admin** (invite, change roles, disable, reset sign-in), and
  company-wide projects. Managers can view the Admin console read-only. With open sign-up, giving
  everyone these would let any new account take over the workspace.

## Roles

| Role | Intended for | Better Auth role |
|---|---|---|
| **Admin** | runs the deployment, manages people and data | `admin` |
| **Manager** | oversees usage and quality, read-only on administration | `manager` |
| **Standard user** (analyst) | asks questions about the data they were given | `analyst` (default for invites) |

## What each role can do

| Capability | Standard user | Manager | Admin |
|---|:-:|:-:|:-:|
| Chat, own conversations, own artifacts, saved questions, monitors | ✔ | ✔ | ✔ |
| See / query datasets: own uploads + datasets of projects they are a member of | ✔ | ✔ | all |
| Upload a dataset (private by default; the owner may share it with everyone) | ✔ | ✔ | ✔ |
| Edit rows of a dataset | own uploads | own uploads | all uploads |
| Own profile, password, sessions, API keys | ✔ | ✔ | ✔ |
| Admin console: overview, users list, audit log, invites list, feedback summary | ✗ 403 | ✔ read | ✔ |
| Agent map, integrations, agent connections playground | ✗ 403 | ✗ 403 | ✔ |
| Invite people, change roles, disable/enable, password links, revoke sessions | ✗ 403 | ✗ 403 | ✔ |
| Projects: create, assign datasets and members | ✗ 403 | ✗ 403 | ✔ |
| Data catalog administration (projects, moving datasets) | ✗ 403 | ✗ 403 | ✔ |
| Another user's conversations, artifacts, API keys, private uploads | ✗ 404 | ✗ 404 | ✗ (not exposed) |

Safety rules for admins: an admin cannot change their own role or disable themselves, and the last
active admin cannot be demoted or disabled (`last_admin`).

## Where it is enforced

| Rule | Code |
|---|---|
| Signed in at all | `backend/auth.py` `require_user` / `require_session_user` (cookie via Better Auth, or API key) |
| Admin only | `backend/admin.py` `require_admin` |
| Admin or manager, read-only | `backend/admin.py` `require_manager` (overview, users, audit, invites list), `backend/feedback.py` summary |
| Agent pages (admin only) | `backend/agents.py` (agent map, integrations), `backend/agent_playground.py` (agent connections) use `require_admin` |
| Sidebar and page guards | `openui_test/src/components/app-sidebar.tsx` (`RESTRICTED_ROUTES`, `canSee`), `admin-only.tsx` (`AdminOnly`) |
| Dataset scope | `backend/projects.py` `allowed_collections(user, project)`, used by chat, explorer, insights, analytics, geo, catalog, MCP/A2A tools |
| Per-owner data | every query on threads, artifacts, saved questions, monitors, API keys filters on `username` |
| Uploads private by default | `backend/data_catalog.py` (`visibility` is `private` unless the owner or an admin sets `everyone`, or an admin adds it to a project) |
| Better Auth side | `auth-service/src/auth.js` access-control statements: admin full user/session control, manager `user:list,get` + `session:list`, analyst none; admin endpoints additionally require an admin **session** |

## Evidence

* `tests/test_better_auth_mode.py::test_roles_on_admin_endpoints` – analyst 403, manager reads but
  cannot invite / change role / issue password links.
* `tests/test_better_auth_mode.py::test_conversations_are_private_between_users`.
* `tests/test_multi_user_datasets.py`, `tests/test_hardening.py` – dataset isolation between users.
* `scripts/e2e_better_auth.py` – the same checks live, through the real frontend proxy, including
  "Tom cannot see the admin's private upload" and role change taking effect.
