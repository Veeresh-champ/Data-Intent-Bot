# User roles and permissions

Status: **implemented and tested**. Every rule below is enforced **on the server**. The FastAPI backend
checks a permission on each route (`backend/permissions.py` `require(...)`), and the Better Auth service
checks the role again on its own admin endpoints. The interface only hides what a role cannot use. Hiding
is a convenience, not the control.

## Roles

Roles are ranked: each role has every permission of the roles below it, plus its own.

| Rank | Role | Stored as | Intended for |
|---|---|---|---|
| 50 | **Super Admin** | `super_admin` | Everything, including administrators, roles and per-user permission overrides. |
| 40 | **Admin** | `admin` | Manages people below admin, every dataset, integrations and system status. |
| 30 | **Data Manager** | `data_manager` | Curates projects and shared datasets, and reads the admin console. |
| 20 | **Analyst** | `analyst` | Works with data: uploads their own data cards, exports, API keys and monitors. This is the default for new accounts. |
| 10 | **Viewer** | `viewer` | Read-only: asks questions and opens dashboards and shared datasets. |

The older role name `manager` is migrated to `data_manager` automatically, both in the app database and
in the Better Auth `user` collection. Any unknown role is treated as `viewer` (least access), never as
the default role.

## Rules that stop privilege escalation

* **Nobody changes their own account**: their own role, suspension, permission overrides or sessions
  from the admin console. The server returns 400.
* **Only a Super Admin** can grant or remove `admin` / `super_admin`, or change, suspend or reset an
  administrator's account. An Admin gets 403, and the console shows those rows locked.
* **The last active Super Admin** cannot be demoted or suspended.
* **`roles:manage`, `permissions:manage` and `system:manage` come only with the role.** They can never
  be granted to an individual through an override, so an override can never create a hidden Super Admin.
* **A role sent by the client is ignored.** Sign-up, invite acceptance and profile updates cannot choose
  a role. The role comes from the invite, which was created by someone allowed to give it, or from the
  default.
* **Invites can only give roles the inviter may assign.** Inviting someone as `admin` or `super_admin`
  requires a Super Admin.
* **Refused attempts are written to the audit log** (`permission.denied`, outcome `denied`).

## The first Super Admin

The first person to register does **not** become an administrator. A Super Admin is created only from the
server shell, which a website visitor cannot reach:

```bash
# A: send a one-time invite link (the person chooses their own password)
cd auth-service && node scripts/invite-admin.js --name "Your Name" --email you@company.com
# B: promote an account that already exists and has signed in once
cd auth-service && npm run bootstrap-super-admin -- --email you@company.com
```

`bootstrap-super-admin` refuses when an active Super Admin already exists (use `--force` to add a second
one deliberately), when the account is unknown, and when it is suspended. Each promotion is written to the
audit log with `actor: server-shell`.

## Per-user overrides

A Super Admin can **grant** or **deny** single permissions for one person, under *Admin console → People
→ details*. Denies win over grants and over the role. The role-only permissions above cannot be granted.

## Permission matrix

This table is generated from `backend/permissions.py`. The admin console shows the same matrix live under
*Admin console → Roles*.

| Permission | Viewer | Analyst | Data Manager | Admin | Super Admin |
|---|:-:|:-:|:-:|:-:|:-:|
| `chat:create` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `conversations:create` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `conversations:read` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `conversations:update` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `conversations:delete` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `artifacts:read` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `artifacts:update` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `artifacts:delete` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `datasets:read` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `datasets:create` | · | ✔ | ✔ | ✔ | ✔ |
| `datasets:update` | · | ✔ | ✔ | ✔ | ✔ |
| `datasets:delete` | · | ✔ | ✔ | ✔ | ✔ |
| `datasets:share` | · | ✔ | ✔ | ✔ | ✔ |
| `datasets:curate` | · | · | ✔ | ✔ | ✔ |
| `datasets:manage` | · | · | · | ✔ | ✔ |
| `projects:read` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `projects:create` | · | · | ✔ | ✔ | ✔ |
| `projects:update` | · | · | ✔ | ✔ | ✔ |
| `projects:delete` | · | · | ✔ | ✔ | ✔ |
| `projects:manage` | · | · | ✔ | ✔ | ✔ |
| `analytics:read` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `exports:create` | · | ✔ | ✔ | ✔ | ✔ |
| `api_keys:manage` | · | ✔ | ✔ | ✔ | ✔ |
| `monitors:manage` | · | ✔ | ✔ | ✔ | ✔ |
| `saved_questions:manage` | · | ✔ | ✔ | ✔ | ✔ |
| `feedback:create` | ✔ | ✔ | ✔ | ✔ | ✔ |
| `feedback:read` | · | · | ✔ | ✔ | ✔ |
| `users:read` | · | · | ✔ | ✔ | ✔ |
| `users:create` | · | · | · | ✔ | ✔ |
| `users:update` | · | · | · | ✔ | ✔ |
| `users:suspend` | · | · | · | ✔ | ✔ |
| `users:reset` | · | · | · | ✔ | ✔ |
| `invitations:read` | · | · | ✔ | ✔ | ✔ |
| `invitations:create` | · | · | · | ✔ | ✔ |
| `invitations:delete` | · | · | · | ✔ | ✔ |
| `sessions:manage` | · | · | · | ✔ | ✔ |
| `roles:read` | · | · | ✔ | ✔ | ✔ |
| `roles:manage` | · | · | · | · | ✔ |
| `permissions:manage` | · | · | · | · | ✔ |
| `admin_analytics:read` | · | · | ✔ | ✔ | ✔ |
| `admin_analytics:export` | · | · | · | ✔ | ✔ |
| `audit_logs:read` | · | · | ✔ | ✔ | ✔ |
| `audit_logs:export` | · | · | · | ✔ | ✔ |
| `integrations:read` | · | · | · | ✔ | ✔ |
| `integrations:manage` | · | · | · | ✔ | ✔ |
| `agents:read` | · | · | · | ✔ | ✔ |
| `system:read` | · | · | · | ✔ | ✔ |
| `system:manage` | · | · | · | · | ✔ |
| `usage:unlimited` | · | · | · | ✔ | ✔ |


## Where it is enforced

| Rule | Code |
|---|---|
| Permission catalogue, role ranks, overrides, escalation rules | `backend/permissions.py` (`require`, `has`, `check_role_change`, `assignable_roles`) |
| Signed in at all | `backend/auth.py` (Better Auth session cookie checked through the auth service, or an API key) |
| Admin console endpoints | `backend/admin.py`, `backend/admin_analytics.py`, `backend/audit.py` (each route has a permission) |
| Dataset scope | `backend/projects.py` `allowed_collections(user, project)` and `backend/data_catalog.py` `can_manage` |
| Better Auth side | `auth-service/src/config.js` (`ROLES`, `normalizeRole`: the same five roles) and `auth-service/src/server.js` (`requireAdminSession`, `requireSuperAdminFor`) |
| Interface guards (convenience only) | `openui_test/src/lib/api.ts` `can()`, `lib/session.tsx` `useCan()`, `components/admin-only.tsx` `Restricted`, `app-sidebar.tsx` `ROUTE_PERMISSIONS` |
| Audit trail | `backend/audit.py` (`audit_log` collection) and auth-service events (`qc_auth_events`, 90 days) |

## Evidence

* `tests/test_permissions.py`: role matrix over real routes, private uploads, escalation rules, the last
  Super Admin, forged roles, overrides, audited refusals.
* `auth-service/test/roles.test.js`: the same rules on the Better Auth side (invites, role changes,
  sessions, bootstrap script).
* `scripts/security_audit/authz_probe.py`: live authorization probes (AZ-01 … AZ-19).
* `scripts/e2e_better_auth.py`: the flow end to end through the real frontend proxy.
