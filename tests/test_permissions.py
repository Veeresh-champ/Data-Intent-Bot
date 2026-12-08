"""Role-based access control: the five roles, escalation attempts, overrides."""

import io
import re
from pathlib import Path

import pytest

from backend import admin, permissions
from backend.auth import users
from tests.authkit import create_user, sessions

ROOT = Path(__file__).resolve().parent.parent
PASSWORD = "correct-horse-battery"
PEOPLE = {
    "rbac_root": "super_admin",
    "rbac_root2": "super_admin",
    "rbac_admin": "admin",
    "rbac_admin2": "admin",
    "rbac_dm": "data_manager",
    "rbac_analyst": "analyst",
    "rbac_viewer": "viewer",
}


@pytest.fixture()
def as_role(app_client, mongo):
    users.delete_many({"username": {"$in": list(PEOPLE)}})
    for name, role in PEOPLE.items():
        create_user(name, PASSWORD, name, role=role)

    def switch(name):
        app_client.cookies.clear()
        if name:
            app_client.cookies.set("intentbot.session_token", sessions.create(name))
        return app_client

    yield switch
    app_client.cookies.clear()
    from backend import data_catalog
    from backend.db import db
    from backend.schema_discovery import clear_schema_cache

    for doc in data_catalog.datasets.find({"uploaded_by": {"$in": list(PEOPLE)}}, {"name": 1}):
        data_catalog._remove_dataset(doc["name"])
    db["app_projects"].delete_many({"created_by": {"$in": list(PEOPLE)}})
    users.delete_many({"username": {"$in": list(PEOPLE)}})
    mongo["app_api_keys"].delete_many({"username": {"$in": list(PEOPLE)}})
    admin.audit_log.delete_many({})
    clear_schema_cache()


def _csv(name="rbac_card.csv"):
    return {"file": (name, io.BytesIO(b"region,amount\nNorth,10\nSouth,20\nEast,30\n"), "text/csv")}


# ---------------------------------------------------------------- the model itself

def test_roles_are_cumulative_and_known():
    assert permissions.ROLES == ("viewer", "analyst", "data_manager", "admin", "super_admin")
    previous = frozenset()
    for role in permissions.ROLES:
        current = permissions.ROLE_PERMISSIONS[role]
        assert previous < current, role
        assert current <= permissions.ALL_PERMISSIONS
        previous = current
    assert permissions.ROLE_PERMISSIONS["super_admin"] == permissions.ALL_PERMISSIONS


def test_unknown_role_gets_least_access_not_default():
    assert permissions.normalize_role("owner") == "viewer"
    assert permissions.normalize_role(None) == "viewer"
    assert permissions.normalize_role("manager") == "data_manager"
    assert not permissions.has({"role": "owner"}, "datasets:create")


def test_unknown_permission_is_a_programming_error():
    with pytest.raises(ValueError):
        permissions.has({"role": "admin"}, "datasets:destroy")
    with pytest.raises(ValueError):
        permissions.require("nope:nope")


def test_overrides_cannot_escalate_to_super_admin():
    granted = permissions.effective("analyst", grants=["roles:manage", "permissions:manage", "users:read"])
    assert "users:read" in granted
    assert not granted & permissions.ROLE_ONLY
    assert "chat:create" not in permissions.effective("analyst", denies=["chat:create"])
    # A deny wins over a grant.
    assert "users:read" not in permissions.effective("analyst", grants=["users:read"], denies=["users:read"])


def test_auth_service_knows_the_same_roles():
    """The auth service stores the role; the backend decides what it allows. The names must match."""

    source = (ROOT / "auth-service" / "src" / "config.js").read_text(encoding="utf-8")
    declared = re.search(r"export const ROLES = \[([^\]]*)\]", source).group(1)
    assert tuple(re.findall(r'"([a-z_]+)"', declared)) == permissions.ROLES
    auth_js = (ROOT / "auth-service" / "src" / "auth.js").read_text(encoding="utf-8")
    for role in permissions.ROLES:
        assert re.search(rf"\b{role}: ac\.newRole\(", auth_js), role


# ---------------------------------------------------------------- what each role may do

MATRIX = [
    # (method, path, body, roles that are allowed)
    ("get", "/api/threads/get", None, {"viewer", "analyst", "data_manager", "admin", "super_admin"}),
    ("get", "/api/catalog", None, {"viewer", "analyst", "data_manager", "admin", "super_admin"}),
    ("get", "/api/projects", None, {"viewer", "analyst", "data_manager", "admin", "super_admin"}),
    ("post", "/api/saved-questions", {"question": "How many rows?"}, {"analyst", "data_manager", "admin", "super_admin"}),
    ("post", "/api/account/keys", {"name": "k"}, {"analyst", "data_manager", "admin", "super_admin"}),
    ("post", "/api/projects", {"name": "Rbac project"}, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/users", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/overview", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/analytics", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/audit", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/roles", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/feedback/summary", None, {"data_manager", "admin", "super_admin"}),
    ("get", "/api/admin/audit/export", None, {"admin", "super_admin"}),
    ("get", "/api/admin/analytics/export", None, {"admin", "super_admin"}),
    ("get", "/api/admin/agents", None, {"admin", "super_admin"}),
    ("get", "/api/admin/integrations", None, {"admin", "super_admin"}),
    ("get", "/api/health/details", None, {"admin", "super_admin"}),
    ("get", "/api/metrics", None, {"admin", "super_admin"}),
    ("post", "/api/admin/invites", {"name": "New", "role": "viewer"}, {"admin", "super_admin"}),
    ("post", "/api/admin/invites", {"name": "New", "role": "admin"}, {"super_admin"}),
    ("put", "/api/admin/users/rbac_viewer/permissions", {"grants": [], "denies": []}, {"super_admin"}),
]
ACCOUNT_OF = {"viewer": "rbac_viewer", "analyst": "rbac_analyst", "data_manager": "rbac_dm",
              "admin": "rbac_admin", "super_admin": "rbac_root"}


@pytest.mark.parametrize("method,path,body,allowed", MATRIX,
                         ids=[f"{m.upper()} {p} {'' if b is None else sorted(b.items())[-1][1]}" for m, p, b, _ in MATRIX])
def test_role_matrix(as_role, method, path, body, allowed):
    for role, account in ACCOUNT_OF.items():
        client = as_role(account)
        if role == "viewer" and path.endswith("/permissions"):
            continue  # nobody edits their own overrides; covered below
        call = getattr(client, method)
        status = (call(path, json=body) if body is not None else call(path)).status_code
        if role in allowed:
            assert status < 400, f"{role} should be allowed {method.upper()} {path}, got {status}"
        else:
            assert status == 403, f"{role} should be refused {method.upper()} {path}, got {status}"


def test_viewer_reads_but_cannot_add_change_or_export(as_role):
    analyst = as_role("rbac_analyst")
    uploaded = analyst.post("/api/catalog/upload", files=_csv(), data={"visibility": "everyone"})
    assert uploaded.status_code == 201, uploaded.text
    name = uploaded.json()["name"]

    viewer = as_role("rbac_viewer")
    assert name in {d["name"] for d in viewer.get("/api/explorer/datasets").json()["datasets"]}
    assert viewer.get(f"/api/explorer/{name}/rows").status_code == 200
    assert viewer.post("/api/catalog/preview", files=_csv("v.csv")).status_code == 403
    assert viewer.post("/api/catalog/upload", files=_csv("v.csv")).status_code == 403
    assert viewer.patch(f"/api/catalog/{name}", json={"label": "Mine now"}).status_code == 403
    assert viewer.delete(f"/api/catalog/{name}").status_code == 403
    assert viewer.get(f"/api/explorer/{name}/export").status_code == 403
    assert viewer.post("/api/monitors", json={"name": "m", "collection": name, "op": "count",
                                              "comparator": ">", "threshold": 1}).status_code == 403
    assert analyst.cookies.clear() is None
    assert as_role("rbac_analyst").get(f"/api/explorer/{name}/export").status_code == 200


def test_private_upload_stays_private_from_every_role(as_role):
    analyst = as_role("rbac_analyst")
    name = analyst.post("/api/catalog/upload", files=_csv("rbac_private.csv")).json()["name"]
    for account in ("rbac_viewer", "rbac_dm", "rbac_admin", "rbac_root"):
        client = as_role(account)
        assert name not in {d["name"] for d in client.get("/api/explorer/datasets").json()["datasets"]}, account
        assert client.get(f"/api/explorer/{name}/rows").status_code == 404, account
    # A data manager can neither take it over nor place it in a project.
    manager = as_role("rbac_dm")
    assert manager.patch(f"/api/catalog/{name}", json={"label": "Taken"}).status_code == 404
    assert manager.delete(f"/api/catalog/{name}").status_code == 404
    project = manager.post("/api/projects", json={"name": "Rbac shared"}).json()
    assert manager.post(f"/api/projects/{project['id']}/datasets/{name}").status_code == 400


def test_data_manager_curates_shared_datasets_only(as_role):
    analyst = as_role("rbac_analyst")
    name = analyst.post("/api/catalog/upload", files=_csv("rbac_shared.csv"), data={"visibility": "everyone"}).json()["name"]
    manager = as_role("rbac_dm")
    project = manager.post("/api/projects", json={"name": "Rbac curated"}).json()
    assert manager.post(f"/api/projects/{project['id']}/datasets/{name}").status_code == 200
    assert manager.patch(f"/api/catalog/{name}", json={"label": "Curated"}).status_code == 200
    # Another analyst may read it but not change it.
    viewer = as_role("rbac_viewer")
    assert viewer.patch(f"/api/catalog/{name}", json={"label": "No"}).status_code == 403
    assert as_role("rbac_dm").delete(f"/api/projects/{project['id']}").status_code == 200


# ---------------------------------------------------------------- privilege escalation

def test_admin_cannot_create_or_touch_administrators(as_role, mongo):
    admin_client = as_role("rbac_admin")
    # Promote someone to admin / super admin: refused, and recorded as refused.
    for role in ("admin", "super_admin"):
        assert admin_client.patch("/api/admin/users/rbac_analyst", json={"role": role}).status_code == 403
    assert users.find_one({"username": "rbac_analyst"})["role"] == "analyst"
    assert mongo["audit_log"].find_one({"action": "user.role_change", "outcome": "denied", "actor": "rbac_admin"})
    # Change, suspend, reset or sign out another administrator or a super admin: refused.
    for target in ("rbac_admin2", "rbac_root"):
        assert admin_client.patch(f"/api/admin/users/{target}", json={"role": "viewer"}).status_code == 403
        assert admin_client.patch(f"/api/admin/users/{target}", json={"disabled": True}).status_code == 403
        assert admin_client.post(f"/api/admin/users/{target}/reset-link").status_code == 403
        assert admin_client.post(f"/api/admin/users/{target}/sessions/revoke").status_code == 403
        assert admin_client.get(f"/api/admin/users/{target}/sessions").status_code == 403
        assert admin_client.patch(f"/api/admin/users/{target}", json={"plan": "team"}).status_code == 403
    assert users.find_one({"username": "rbac_root"})["role"] == "super_admin"
    listed = {u["username"]: u for u in admin_client.get("/api/admin/users").json()["users"]}
    assert listed["rbac_analyst"]["manageable"] and not listed["rbac_root"]["manageable"]
    assert not listed["rbac_admin"]["manageable"]  # themselves


def test_nobody_changes_their_own_role_or_overrides(as_role):
    root = as_role("rbac_root")
    assert root.patch("/api/admin/users/rbac_root", json={"role": "admin"}).json()["detail"]["code"] == "self_change"
    assert root.put("/api/admin/users/rbac_root/permissions", json={"grants": [], "denies": []}).status_code == 400
    assert root.patch("/api/admin/users/rbac_root", json={"disabled": True}).status_code == 400


def test_super_admin_manages_administrators(as_role, mongo):
    root = as_role("rbac_root")
    assert root.patch("/api/admin/users/rbac_analyst", json={"role": "admin"}).status_code == 200
    assert root.patch("/api/admin/users/rbac_analyst", json={"role": "analyst"}).status_code == 200
    assert root.patch("/api/admin/users/rbac_admin2", json={"disabled": True}).status_code == 200
    assert root.patch("/api/admin/users/rbac_admin2", json={"disabled": False}).status_code == 200
    assert root.get("/api/admin/users").json()["assignable_roles"] == list(permissions.ROLES)


def test_last_super_admin_cannot_be_removed(as_role):
    root = as_role("rbac_root")
    assert root.patch("/api/admin/users/rbac_root2", json={"role": "admin"}).status_code == 200
    root2 = as_role("rbac_admin")  # an admin cannot touch the remaining super admin anyway
    assert root2.patch("/api/admin/users/rbac_root", json={"disabled": True}).status_code == 403
    # Promote back, then the other super admin tries to remove the first while they are the only two.
    root = as_role("rbac_root")
    assert root.patch("/api/admin/users/rbac_root2", json={"role": "super_admin"}).status_code == 200
    other = as_role("rbac_root2")
    assert other.patch("/api/admin/users/rbac_root", json={"role": "admin"}).status_code == 200
    # Now rbac_root2 is the last super admin: nobody is left who could demote them, and they cannot do it themselves.
    assert other.patch("/api/admin/users/rbac_root2", json={"role": "admin"}).status_code == 400


def test_forged_role_in_request_is_ignored(as_role):
    viewer = as_role("rbac_viewer")
    headers = {"X-Role": "super_admin", "X-User-Role": "super_admin"}
    assert viewer.get("/api/admin/users", headers=headers).status_code == 403
    assert viewer.get("/api/admin/users", params={"role": "super_admin"}).status_code == 403
    viewer.cookies.set("role", "super_admin")
    assert viewer.get("/api/admin/users").status_code == 403
    assert viewer.patch("/api/account/profile", json={"display_name": "V", "role": "super_admin"}).status_code == 200
    assert users.find_one({"username": "rbac_viewer"})["role"] == "viewer"


# ---------------------------------------------------------------- per-person overrides

def test_permission_overrides(as_role, mongo):
    viewer = as_role("rbac_viewer")
    assert viewer.get("/api/session").status_code == 200  # first sign-in creates the mirror record
    assert viewer.get("/api/admin/audit").status_code == 403

    root = as_role("rbac_root")
    refused = root.put("/api/admin/users/rbac_viewer/permissions", json={"grants": ["roles:manage"], "denies": []})
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "role_only"
    assert root.put("/api/admin/users/rbac_viewer/permissions",
                    json={"grants": ["made:up"], "denies": []}).status_code == 400
    done = root.put("/api/admin/users/rbac_viewer/permissions",
                    json={"grants": ["audit_logs:read"], "denies": ["chat:create"]})
    assert done.status_code == 200
    assert "audit_logs:read" in done.json()["permissions"] and "chat:create" not in done.json()["permissions"]
    event = mongo["audit_log"].find_one({"action": "permission.override", "target": "rbac_viewer"})
    assert event["actor"] == "rbac_root" and event["details"]["grants"] == ["audit_logs:read"]

    viewer = as_role("rbac_viewer")
    assert viewer.get("/api/admin/audit").status_code == 200
    assert viewer.post("/ask", json={"question": "How many companies?"}).status_code == 403
    assert viewer.get("/api/admin/users").status_code == 403  # only what was granted

    root = as_role("rbac_root")
    assert root.put("/api/admin/users/rbac_viewer/permissions", json={"grants": [], "denies": []}).status_code == 200
    assert as_role("rbac_viewer").get("/api/admin/audit").status_code == 403


def test_refused_actions_are_audited(as_role, mongo):
    as_role("rbac_viewer").get("/api/admin/users")
    event = mongo["audit_log"].find_one({"action": "access.denied", "actor": "rbac_viewer"})
    assert event["outcome"] == "denied" and event["target"] == "users:read" and event["category"] == "security"


def test_roles_matrix_endpoint(as_role):
    body = as_role("rbac_dm").get("/api/admin/roles").json()
    assert [r["id"] for r in body["roles"]] == list(permissions.ROLES)
    assert body["assignable_roles"] == [] and body["can_override"] is False
    listed = {a["permission"] for r in body["resources"] for a in r["actions"]}
    assert listed == permissions.ALL_PERMISSIONS
