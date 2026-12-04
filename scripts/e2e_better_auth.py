"""Live end-to-end check of the fresh deployment flow, through the real frontend.

Starts the Better Auth service, the FastAPI backend and the Next.js frontend
on spare ports with two throwaway databases (intentbot_e2e_app,
intentbot_e2e_auth), walks the whole flow through the frontend's proxy the way
a browser does, then stops everything and drops both databases.

    python -m scripts.e2e_better_auth --admin-email you@company.com
    python -m scripts.e2e_better_auth --admin-email you@company.com --with-llm   # also asks one real question

Needs: MongoDB on localhost:27017, `npm install` in auth-service/ and openui_test/.
--with-llm makes one OpenRouter call (OPENROUTER_API_KEY from .env).
"""

import argparse
import base64
import hashlib
import hmac
import io
import json
import os
import secrets
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
from pymongo import MongoClient

ROOT = Path(__file__).resolve().parent.parent
APP_DB, AUTH_DB = "intentbot_e2e_app", "intentbot_e2e_auth"
PORTS = {"auth": 4110, "backend": 8110, "frontend": 3110}
FRONTEND = f"http://localhost:{PORTS['frontend']}"
PASSWORD_ADMIN = "e2e-" + secrets.token_urlsafe(12)
PASSWORD_TOM = "e2e-" + secrets.token_urlsafe(12)
TOM_EMAIL = "tom.e2e@example.test"  # reserved test domain, not a real mailbox
NEW_EMAIL = "nia.e2e@example.test"
PASSWORD_NEW = "e2e-" + secrets.token_urlsafe(12)


def totp(uri):
    """The 6-digit code an authenticator app shows for an otpauth:// URI (RFC 6238)."""

    from urllib.parse import parse_qs

    secret = parse_qs(urlparse(uri).query)["secret"][0]
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, int(time.time() // 30).to_bytes(8, "big"), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    return f"{(int.from_bytes(digest[offset:offset + 4], 'big') & 0x7FFFFFFF) % 1_000_000:06d}"

results = []


def check(name, condition, detail=""):
    results.append((name, bool(condition), detail))
    print(f"  {'PASS' if condition else 'FAIL'}  {name}{'  - ' + str(detail) if detail and not condition else ''}", flush=True)
    return bool(condition)


def start(name, args, cwd, env):
    log = open(ROOT / "logs" / f"e2e_{name}.log", "w", encoding="utf-8")
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    return subprocess.Popen(args, cwd=cwd, env={**os.environ, **env}, stdout=log, stderr=subprocess.STDOUT,
                            creationflags=flags, start_new_session=os.name != "nt"), log


def stop(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
    else:
        os.killpg(process.pid, signal.SIGTERM)


def wait_for(url, seconds, expect=(200,)):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            if httpx.get(url, timeout=10, follow_redirects=False).status_code in expect:
                return True
        except httpx.HTTPError:
            pass
        time.sleep(1.5)
    return False


def client():
    # Browsers send Origin on POST; the auth service and backend check it.
    return httpx.Client(base_url=FRONTEND, timeout=180, headers={"origin": FRONTEND}, follow_redirects=False)


def token_of(url):
    return urlparse(url).fragment


def run_flow(admin_email, with_llm):
    browser = client()

    print("\nFresh start")
    check("sign-in page renders", browser.get("/login").status_code == 200)
    root = browser.get("/")
    check("signed-out visitor is sent to /login", root.status_code in (302, 307) and "/login" in root.headers.get("location", ""))
    check("invite page is public", browser.get("/invite").status_code == 200)
    config = browser.get("/api/session/config").json()
    check("backend reports Better Auth, no public sign-up", config == {"provider": "better_auth", "signup_enabled": False}, config)
    providers = browser.get("/api/auth/onboarding/providers")
    check("sign-in page is told sign-up is open (SELF_SIGNUP)", providers.json().get("self_signup") is True, providers.text)
    check("SSO providers endpoint answers", providers.status_code == 200, providers.text)

    print("\nFirst administrator (invite link from the server shell)")
    env = {**os.environ, **auth_env()}
    out = subprocess.run(["node", "scripts/invite-admin.js", "--name", "E2E Admin"], cwd=ROOT / "auth-service",
                         env=env, capture_output=True, text=True, timeout=60)
    link = out.stdout.strip().splitlines()[-1] if out.returncode == 0 else ""
    check("invite-admin script prints a one-time link", link.startswith(f"{FRONTEND}/invite#"), out.stderr[-300:])
    inspect = browser.post("/api/auth/onboarding/invite", json={"token": token_of(link)})
    check("invite link is valid and carries the admin role", inspect.status_code == 200 and inspect.json().get("role") == "admin", inspect.text)
    accept = browser.post("/api/auth/onboarding/accept",
                          json={"token": token_of(link), "email": admin_email, "password": PASSWORD_ADMIN})
    check("person sets their own email and password, and is signed in", accept.status_code == 200, accept.text[:300])
    check("session cookie is httpOnly", any("httponly" in c.lower() for c in accept.headers.get_list("set-cookie")))
    reuse = browser.post("/api/auth/onboarding/accept",
                         json={"token": token_of(link), "email": "other@example.test", "password": PASSWORD_ADMIN})
    check("the same invite link cannot be used twice", reuse.status_code == 404)

    me = browser.get("/api/session").json().get("user", {})
    check("backend sees the admin by email", me.get("username") == admin_email.lower() and me.get("role") == "admin", me)
    check("app home opens when signed in", browser.get("/").status_code == 200)

    print("\nEmpty workspace (no old data)")
    check("no datasets", browser.get("/api/explorer/datasets").json().get("datasets") == [])
    check("no conversations", browser.get("/api/threads/get").json().get("threads") == [])
    check("no artifacts", browser.get("/api/artifacts").json().get("artifacts", []) == [])
    groups = browser.get("/api/saved-questions/suggestions").json()
    check("no starter questions built from old data", not groups.get("groups"), groups)
    check("no sample projects", browser.get("/api/projects").json().get("projects", []) == [])
    check("legacy SPAN/IBM dashboards list nothing", browser.get("/api/datasets").json() in ([], {"datasets": []}))

    print("\nUpload a new dataset")
    csv = b"region,product,revenue,units\nNorth,Widget,1200,10\nSouth,Widget,800,7\nNorth,Gadget,1500,5\nEast,Gadget,600,4\n"
    upload = browser.post("/api/catalog/upload", files={"file": ("Quarterly Sales.csv", io.BytesIO(csv), "text/csv")})
    check("CSV upload accepted", upload.status_code == 201, upload.text[:300])
    name = upload.json().get("name") if upload.status_code == 201 else None
    listed = [d.get("name") for d in browser.get("/api/explorer/datasets").json().get("datasets", [])]
    check("dataset appears in the library", name in listed, listed)
    rows = browser.get(f"/api/explorer/{name}/rows").json() if name else {}
    check("rows are readable", rows.get("total") == 4 or len(rows.get("rows", [])) == 4, str(rows)[:200])
    bad = browser.post("/api/catalog/upload", files={"file": ("evil.exe", io.BytesIO(b"MZ"), "application/octet-stream")})
    check("disallowed file type is refused", bad.status_code in (400, 415, 422), bad.status_code)

    print("\nSecond person (analyst) and data isolation")
    invite = browser.post("/api/admin/invites", json={"name": "Tom", "role": "analyst"})
    check("admin creates an invite link in the app", invite.status_code == 201, invite.text[:200])
    tom = client()
    accepted = tom.post("/api/auth/onboarding/accept",
                        json={"token": token_of(invite.json()["url"]), "email": TOM_EMAIL, "password": PASSWORD_TOM})
    check("Tom accepts and is signed in", accepted.status_code == 200, accepted.text[:200])
    check("Tom is an analyst", tom.get("/api/session").json()["user"]["role"] == "analyst")
    tom_sets = [d.get("name") for d in tom.get("/api/explorer/datasets").json().get("datasets", [])]
    check("Tom cannot see the admin's private upload", name not in tom_sets, tom_sets)
    check("Tom cannot read its rows by name", tom.get(f"/api/explorer/{name}/rows").status_code in (403, 404))
    check("Tom cannot open the admin console", tom.get("/api/admin/overview").status_code == 403)
    check("Tom cannot create invites", tom.post("/api/admin/invites", json={"name": "X", "role": "admin"}).status_code == 403)
    check("Tom cannot see the agent map", tom.get("/api/admin/agents").status_code == 403)
    thread = browser.post("/api/threads/create", json={"messages": []}).json()["id"]
    check("Tom cannot open the admin's conversation", tom.get(f"/api/threads/get/{thread}").status_code == 404)

    print("\nRoles, password links, sign-out")
    promote = browser.patch(f"/api/admin/users/{TOM_EMAIL}", json={"role": "manager"})
    check("admin makes Tom a manager", promote.status_code == 200, promote.text[:200])
    time.sleep(11)  # backend trusts a verified session for 10 s
    check("manager can read the admin console", tom.get("/api/admin/overview").status_code == 200)
    check("manager still cannot change users",
          tom.patch(f"/api/admin/users/{admin_email}", json={"role": "analyst"}).status_code == 403)
    reset = browser.post(f"/api/admin/users/{TOM_EMAIL}/reset-link")
    check("admin creates a password link", reset.status_code == 201, reset.text[:200])
    done = client().post("/api/auth/onboarding/reset", json={"token": token_of(reset.json()["url"]), "password": PASSWORD_TOM + "-new"})
    check("Tom sets a new password with it", done.status_code == 200, done.text[:200])
    time.sleep(11)
    check("Tom's old session no longer works", tom.get("/api/session").status_code == 401)
    fresh = client()
    login = fresh.post("/api/auth/sign-in/email", json={"email": TOM_EMAIL, "password": PASSWORD_TOM + "-new"})
    check("Tom signs in with the new password", login.status_code == 200, login.text[:200])
    wrong = client().post("/api/auth/sign-in/email", json={"email": TOM_EMAIL, "password": "wrong-password-1"})
    check("wrong password is refused", wrong.status_code == 401, wrong.status_code)
    out_resp = fresh.post("/api/auth/sign-out", json={})
    check("sign-out succeeds", out_resp.status_code == 200)
    time.sleep(11)
    check("signed-out session is rejected by the backend", fresh.get("/api/session").status_code == 401)

    print("\nAnyone signs up and gets a fresh, private workspace")
    newbie = client()
    signup = newbie.post("/api/auth/sign-up/email", json={"name": "Nia", "email": NEW_EMAIL, "password": PASSWORD_NEW})
    check("a new person creates an account with their email", signup.status_code == 200, signup.text[:200])
    me_new = newbie.get("/api/session").json().get("user", {})
    check("new accounts are standard users", me_new.get("role") == "analyst", me_new)
    check("their workspace starts empty (no one else's data)",
          newbie.get("/api/explorer/datasets").json().get("datasets") == [], newbie.get("/api/explorer/datasets").text[:200])
    check("no one else's conversations", newbie.get("/api/threads/get").json().get("threads") == [])
    check("they cannot open the admin console", newbie.get("/api/admin/overview").status_code == 403)
    check("sign-up cannot choose its own role",
          client().post("/api/auth/sign-up/email", json={"name": "E", "email": "eve.e2e@example.test", "password": PASSWORD_NEW,
                                                          "role": "admin"}).status_code in (200, 400)
          and newbie.get("/api/session").json()["user"]["role"] == "analyst")

    print("\nTwo-step verification (authenticator app) and passkeys")
    enable = newbie.post("/api/auth/two-factor/enable", json={"password": PASSWORD_NEW})
    check("turning on MFA returns a QR link and 10 backup codes",
          enable.status_code == 200 and enable.json().get("totpURI", "").startswith("otpauth://") and len(enable.json().get("backupCodes", [])) == 10,
          enable.text[:200])
    uri = enable.json().get("totpURI", "") if enable.status_code == 200 else ""
    confirm = newbie.post("/api/auth/two-factor/verify-totp", json={"code": totp(uri)}) if uri else None
    check("first code from the app confirms it", confirm is not None and confirm.status_code == 200)
    step1 = client()
    first = step1.post("/api/auth/sign-in/email", json={"email": NEW_EMAIL, "password": PASSWORD_NEW})
    check("password alone now asks for the second step", first.status_code == 200 and first.json().get("twoFactorRedirect") is True, first.text[:200])
    check("no session before the code", step1.get("/api/session").status_code == 401)
    check("a wrong code is refused", step1.post("/api/auth/two-factor/verify-totp", json={"code": "000000" if totp(uri) != "000000" else "111111"}).status_code == 401)
    second = step1.post("/api/auth/two-factor/verify-totp", json={"code": totp(uri)})
    check("the right code signs in", second.status_code == 200 and step1.get("/api/session").status_code == 200)
    users_list = browser.get("/api/admin/users").json().get("users", [])
    nia = next((u for u in users_list if u["username"] == NEW_EMAIL), {})
    check("admin sees MFA is on for that person", nia.get("two_factor") is True, nia)
    reset = browser.post(f"/api/admin/users/{NEW_EMAIL}/reset-mfa")
    check("admin can reset MFA (lost phone)", reset.status_code == 200, reset.text[:200])
    plain = client().post("/api/auth/sign-in/email", json={"email": NEW_EMAIL, "password": PASSWORD_NEW})
    check("after the reset the password signs in again", plain.status_code == 200 and not plain.json().get("twoFactorRedirect"))
    options = client().get("/api/auth/passkey/generate-authenticate-options")
    check("passkey sign-in options are served for this site",
          options.status_code == 200 and options.json().get("rpId") == "localhost", options.text[:200])

    if with_llm:
        print("\nChat about the new dataset (one real model call)")
        message = {"id": "u1", "role": "user", "content": "What is the total revenue by region?"}
        body = {"runId": "e2e", "messages": [message], "tools": [], "context": [], "threadId": thread}
        events = []
        with browser.stream("POST", "/api/chat", json=body) as response:
            check("chat streams", response.status_code == 200, response.status_code)
            for line in response.iter_lines():
                if line.startswith("data:"):
                    try:
                        events.append(json.loads(line[5:].strip()))
                    except ValueError:
                        pass
        results_by_tool = {}
        names = {e.get("toolCallId"): e.get("toolCallName") for e in events if e.get("type") == "TOOL_CALL_START"}
        for e in events:
            if e.get("type") == "TOOL_CALL_RESULT":
                try:
                    results_by_tool[names.get(e["toolCallId"])] = json.loads(e["content"])
                except (KeyError, ValueError):
                    pass
        query = results_by_tool.get("query_mongodb", {})
        check("question was answered from the uploaded dataset", query.get("ok") is True, str(query)[:300])
        preview = {str(r.get("_id") or r.get("region")): r for r in query.get("preview", [])}
        north = preview.get("North", {})
        value = next((v for k, v in north.items() if k not in ("_id", "region") and isinstance(v, (int, float))), None)
        check("figures are correct (North = 2700)", value == 2700, north)
        check("run finished cleanly", events and events[-1].get("type") == "RUN_FINISHED")


def auth_env():
    return {
        "PORT": str(PORTS["auth"]),
        "MONGODB_URI": "mongodb://127.0.0.1:27017",
        "MONGODB_AUTH_DB": AUTH_DB,
        "MONGODB_APP_DB": APP_DB,
        "FRONTEND_URL": FRONTEND,
        "BETTER_AUTH_SECRET": SECRET,
        "AUTH_INTERNAL_SECRET": INTERNAL,
        "COOKIE_SECURE": "false",
        "SELF_SIGNUP": "true",
    }


SECRET = secrets.token_urlsafe(32)
INTERNAL = secrets.token_urlsafe(32)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--admin-email", required=True)
    parser.add_argument("--with-llm", action="store_true")
    parser.add_argument("--keep", action="store_true", help="keep the two e2e databases afterwards")
    parser.add_argument("--skip-build", action="store_true", help="reuse the last frontend build")
    args = parser.parse_args()

    (ROOT / "logs").mkdir(exist_ok=True)
    mongo = MongoClient("mongodb://127.0.0.1:27017", serverSelectionTimeoutMS=3000)
    for name in (APP_DB, AUTH_DB):
        mongo.drop_database(name)

    processes = []
    try:
        processes.append(start("auth", ["node", "src/server.js"], ROOT / "auth-service", auth_env()))
        processes.append(start("backend", [sys.executable, "-m", "uvicorn", "backend.main:app", "--port", str(PORTS["backend"])],
                               ROOT, {
                                   # Explicit, so a cloud MONGODB_URI in .env is never touched.
                                   "MONGODB_URI": "mongodb://127.0.0.1:27017",
                                   "MONGODB_READONLY_URI": "mongodb://127.0.0.1:27017",
                                   "MONGODB_DB": APP_DB, "AUTH_PROVIDER": "better_auth",
                                   "AUTH_SERVICE_URL": f"http://127.0.0.1:{PORTS['auth']}",
                                   "AUTH_INTERNAL_SECRET": INTERNAL, "FRONTEND_URL": FRONTEND, "COOKIE_SECURE": "false",
                                   "APP_ENV": "production", "QUERYABLE_LOG_DIR": str(ROOT / "logs" / "e2e"),
                               }))
        # A production build (rewrites are fixed at build time), served with
        # `next start`, so a developer's own `next dev` can keep running.
        npx = "npx.cmd" if os.name == "nt" else "npx"
        front_env = {
            "BACKEND_URL": f"http://127.0.0.1:{PORTS['backend']}",
            "AUTH_URL": f"http://127.0.0.1:{PORTS['auth']}",
            "NEXT_TELEMETRY_DISABLED": "1",
        }
        if not args.skip_build:
            print("Building the frontend (next build)...", flush=True)
            build = subprocess.run([npx, "next", "build"], cwd=ROOT / "openui_test", env={**os.environ, **front_env},
                                   capture_output=True, text=True, encoding="utf-8", errors="replace")
            (ROOT / "logs" / "e2e_build.log").write_text(build.stdout + build.stderr, encoding="utf-8")
            if not check("frontend production build succeeds", build.returncode == 0, "see logs/e2e_build.log"):
                return 1
        processes.append(start("frontend", [npx, "next", "start", "--port", str(PORTS["frontend"])],
                               ROOT / "openui_test", front_env))
        ready = (wait_for(f"http://127.0.0.1:{PORTS['auth']}/healthz", 60)
                 and wait_for(f"http://127.0.0.1:{PORTS['backend']}/api/livez", 90)
                 and wait_for(f"{FRONTEND}/login", 120))
        if not check("all three services started", ready, "see logs/e2e_*.log"):
            return 1
        run_flow(args.admin_email.strip().lower(), args.with_llm)
    finally:
        for process, log in processes:
            stop(process)
            log.close()
        if not args.keep:
            for name in (APP_DB, AUTH_DB):
                mongo.drop_database(name)

    failed = [name for name, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("Failed: " + "; ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
