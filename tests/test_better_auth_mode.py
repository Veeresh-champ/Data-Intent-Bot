"""Backend behaviour with AUTH_PROVIDER=better_auth.

The auth service is replaced by a fake that answers /internal/* the way
auth-service/src/server.js does (its own tests cover the real service; the
live end-to-end check is scripts/e2e_better_auth.py).
"""

import pytest

from backend import better_auth

COOKIE = "intentbot.session_token"

ACCOUNTS = {
    "tok-admin": {"id": "u1", "email": "admin@example.com", "name": "Admin", "role": "admin", "banned": False},
    "tok-manager": {"id": "u2", "email": "manager@example.com", "name": "Manager", "role": "manager", "banned": False},
    "tok-alice": {"id": "u3", "email": "alice@example.com", "name": "Alice", "role": "analyst", "banned": False},
    "tok-bob": {"id": "u4", "email": "bob@example.com", "name": "Bob", "role": "analyst", "banned": False},
    "tok-banned": {"id": "u5", "email": "banned@example.com", "name": "Gone", "role": "analyst", "banned": True},
}


class FakeAuthService:
    def __init__(self):
        self.calls = []
        self.down = False

    def account(self, request):
        token = request.cookies.get(COOKIE) if request is not None else None
        return ACCOUNTS.get(token)

    def call(self, method, path, request=None, json=None):
        self.calls.append((method, path, json))
        if self.down:
            raise better_auth._unavailable()
        me = self.account(request)
        if path == "/internal/session":
            if not me:
                return 401, {"error": {"code": "unauthenticated"}}
            return 200, {"user": me, "session": {"id": "s", "expires_at": "2099-01-01T00:00:00+00:00"}}
        if not me:
            return 401, {"error": {"code": "unauthenticated", "message": "Sign in again."}}
        if path == "/internal/users" and method == "GET":
            if me["role"] not in ("admin", "manager"):
                return 403, {"error": {"code": "forbidden", "message": "Administrators only."}}
            return 200, {"users": [dict(a, created_at=None) for a in ACCOUNTS.values()]}
        if path == "/internal/invites" and method == "GET":
            return 200, {"invites": []}
        if me["role"] != "admin":
            return 403, {"error": {"code": "forbidden", "message": "Administrators only."}}
        if path == "/internal/invites" and method == "POST":
            return 201, {"id": "a" * 24, "name": json["name"], "role": json["role"],
                         "expires_at": "2099-01-01T00:00:00+00:00", "url": "http://localhost:3000/invite#tok"}
        if path == "/internal/users/role":
            for account in ACCOUNTS.values():
                if account["email"] == json["email"]:
                    account["role"] = json["role"]
            return 200, {"ok": True}
        if path in ("/internal/users/ban", "/internal/users/unban", "/internal/users/revoke-sessions",
                    "/internal/users/reset-mfa"):
            return 200, {"ok": True}
        if path == "/internal/users/reset-link":
            return 201, {"email": json["email"], "expires_at": "2099-01-01T00:00:00+00:00",
                         "url": "http://localhost:3000/reset-password#tok"}
        return 404, {"error": {"code": "not_found"}}


@pytest.fixture()
def fake_service(monkeypatch, mongo):
    service = FakeAuthService()
    monkeypatch.setattr(better_auth, "enabled", lambda: True)
    monkeypatch.setattr(better_auth, "call", service.call)
    better_auth.clear_cache()
    original_roles = {k: v["role"] for k, v in ACCOUNTS.items()}
    yield service
    better_auth.clear_cache()
    for key, role in original_roles.items():
        ACCOUNTS[key]["role"] = role


@pytest.fixture()
def as_user(app_client, fake_service):
    def switch(token):
        app_client.cookies.clear()
        if token:
            app_client.cookies.set(COOKIE, token)
        return app_client
    yield switch
    app_client.cookies.clear()


def test_config_reports_better_auth_and_no_signup(as_user):
    body = as_user(None).get("/api/session/config").json()
    assert body == {"provider": "better_auth", "signup_enabled": False}


def test_session_resolves_and_mirrors_user(as_user, mongo):
    body = as_user("tok-alice").get("/api/session").json()
    assert body["user"]["username"] == "alice@example.com"
    assert body["user"]["role"] == "analyst"
    mirror = mongo["app_users"].find_one({"username": "alice@example.com"})
    assert mirror["auth_provider"] == "better_auth" and "password_hash" not in mirror


def test_no_cookie_unknown_cookie_and_banned_are_refused(as_user):
    assert as_user(None).get("/api/session").status_code == 401
    assert as_user("tok-nobody").get("/api/session").status_code == 401
    assert as_user("tok-banned").get("/api/session").status_code == 401


def test_auth_service_down_is_503_not_500(as_user, fake_service):
    fake_service.down = True
    response = as_user("tok-alice").get("/api/session")
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "auth_unavailable"


def test_built_in_login_is_switched_off(as_user):
    client = as_user(None)
    assert client.post("/api/auth/login", json={"username": "x", "password": "y"}).status_code == 404
    assert client.post("/api/auth/signup", json={"username": "xyz", "password": "12345678"}).status_code == 404


def test_session_lookups_are_cached(as_user, fake_service):
    client = as_user("tok-alice")
    client.get("/api/session")
    client.get("/api/session")
    lookups = [c for c in fake_service.calls if c[1] == "/internal/session"]
    assert len(lookups) == 1


def test_conversations_are_private_between_users(as_user):
    alice = as_user("tok-alice")
    thread = alice.post("/api/threads/create", json={"title": "Alice only"}).json()
    assert alice.get(f"/api/threads/get/{thread['id']}").status_code == 200
    bob = as_user("tok-bob")
    assert bob.get(f"/api/threads/get/{thread['id']}").status_code == 404
    assert all(t["id"] != thread["id"] for t in bob.get("/api/threads/get").json()["threads"])


def test_roles_on_admin_endpoints(as_user):
    assert as_user("tok-alice").get("/api/admin/overview").status_code == 403
    assert as_user("tok-alice").get("/api/admin/users").status_code == 403
    manager = as_user("tok-manager")
    assert manager.get("/api/admin/overview").status_code == 200
    assert manager.get("/api/admin/users").status_code == 200
    assert manager.get("/api/admin/audit").status_code == 200
    assert manager.get("/api/feedback/summary").status_code == 200
    # Managers read; they never change anything.
    assert manager.post("/api/admin/invites", json={"name": "X", "role": "analyst"}).status_code == 403
    assert manager.patch("/api/admin/users/alice@example.com", json={"role": "admin"}).status_code == 403
    assert manager.post("/api/admin/users/alice@example.com/reset-link").status_code == 403


def test_admin_invites_and_users_list(as_user, mongo):
    admin = as_user("tok-admin")
    created = admin.post("/api/admin/invites", json={"name": "Tom", "role": "analyst"})
    assert created.status_code == 201 and created.json()["url"].startswith("http://localhost:3000/invite#")
    assert admin.post("/api/admin/invites", json={"name": "X", "role": "owner"}).status_code == 400
    users = admin.get("/api/admin/users").json()
    assert {u["username"] for u in users["users"]} >= {"alice@example.com", "manager@example.com"}
    assert users["auth_provider"] == "better_auth" and users["can_manage"] is True
    assert mongo["audit_log"].find_one({"action": "invite.create", "target": "Tom"})
    # Creating users with a password is replaced by invite links.
    assert admin.post("/api/admin/users", json={"username": "abc", "password": "12345678"}).status_code == 409


def test_admin_changes_role_and_guards(as_user, fake_service, mongo):
    admin = as_user("tok-admin")
    response = admin.patch("/api/admin/users/alice@example.com", json={"role": "manager"})
    assert response.status_code == 200 and response.json()["role"] == "manager"
    assert ("POST", "/internal/users/role", {"email": "alice@example.com", "role": "manager"}) in fake_service.calls
    assert admin.patch("/api/admin/users/admin@example.com", json={"role": "analyst"}).json()["detail"]["code"] == "self_change"
    assert admin.patch("/api/admin/users/alice@example.com", json={"display_name": "Other"}).status_code == 400
    assert admin.patch("/api/admin/users/nobody@example.com", json={"role": "analyst"}).status_code == 404


def test_disable_bans_and_revokes_api_keys(as_user, fake_service, mongo):
    alice = as_user("tok-alice")
    key = alice.post("/api/account/keys", json={"name": "script"})
    assert key.status_code == 201
    admin = as_user("tok-admin")
    assert admin.patch("/api/admin/users/alice@example.com", json={"disabled": True}).status_code == 200
    assert ("POST", "/internal/users/ban", {"email": "alice@example.com"}) in fake_service.calls
    assert mongo["app_api_keys"].count_documents({"username": "alice@example.com", "revoked_at": None}) == 0
    assert admin.patch("/api/admin/users/alice@example.com", json={"disabled": False}).status_code == 200


def test_reset_link_revokes_api_keys_and_is_audited(as_user, mongo):
    as_user("tok-bob").post("/api/account/keys", json={"name": "k"})
    admin = as_user("tok-admin")
    response = admin.post("/api/admin/users/bob@example.com/reset-link")
    assert response.status_code == 201 and "/reset-password#" in response.json()["url"]
    assert mongo["app_api_keys"].count_documents({"username": "bob@example.com", "revoked_at": None}) == 0
    assert mongo["audit_log"].find_one({"action": "user.password_link", "target": "bob@example.com"})


def test_api_key_of_better_auth_user_works_without_cookie(as_user):
    alice = as_user("tok-alice")
    secret = alice.post("/api/account/keys", json={"name": "cli"}).json()["key"]
    client = as_user(None)
    assert client.get("/api/threads/get", headers={"Authorization": f"Bearer {secret}"}).status_code == 200


def test_reset_mfa_is_admin_only_and_audited(as_user, fake_service, mongo):
    assert as_user("tok-manager").post("/api/admin/users/alice@example.com/reset-mfa").status_code == 403
    admin = as_user("tok-admin")
    assert admin.post("/api/admin/users/alice@example.com/reset-mfa").status_code == 200
    assert ("POST", "/internal/users/reset-mfa", {"email": "alice@example.com"}) in fake_service.calls
    assert mongo["audit_log"].find_one({"action": "user.mfa_reset", "target": "alice@example.com"})
    assert admin.post("/api/admin/users/nobody@example.com/reset-mfa").status_code == 404
