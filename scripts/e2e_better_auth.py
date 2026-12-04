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


def emailed_code(email):
    """The last sign-in code 'sent' to email. Without SMTP the auth service prints it."""

    import re

    log = (ROOT / "logs" / "e2e_auth.log").read_text(encoding="utf-8", errors="replace")
    found = re.findall(rf"sign-in code for {re.escape(email)}: (\d{{6}})", log)
    return found[-1] if found else ""


def finish_with_code(http, email):
    """Second step after a password or invite: request the emailed code and enter it."""

    sent = http.post("/api/auth/two-factor/send-otp", json={})
    if sent.status_code != 200:
        return sent
    time.sleep(0.5)
    return http.post("/api/auth/two-factor/verify-otp", json={"code": emailed_code(email)})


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
    check("sign-in codes are emailed (EMAIL_CODE_SIGNIN)", providers.json().get("email_code") is True, providers.text)
    check("no company login or passkeys unless configured",
          providers.json().get("providers") == [] and providers.json().get("passkeys") is False, providers.text)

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
    check("person sets their own email and password", accept.status_code == 200 and accept.json().get("twoFactorRedirect") is True,
          accept.text[:300])
    check("no session until the emailed code is entered", browser.get("/api/session").status_code == 401)
    verified = finish_with_code(browser, admin_email)
    check("the emailed code signs them in", verified.status_code == 200, verified.text[:200])
    check("session cookie is httpOnly", any("httponly" in c.lower() for c in verified.headers.get_list("set-cookie")))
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
    import pandas as pd

    sheet = io.BytesIO()
    pd.DataFrame({"company": ["Acme", "Globex", "Initech"], "industry": ["Retail", "Energy", "Software"],
                  "employees": [120, 5400, 860]}).to_excel(sheet, index=False)
    excel = browser.post("/api/catalog/upload", files={"file": (
        "CRM Datacard.xlsx", io.BytesIO(sheet.getvalue()), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
    check("Excel datacard upload accepted", excel.status_code == 201, excel.text[:300])
    if excel.status_code == 201:
        excel_rows = browser.get(f"/api/explorer/{excel.json()['name']}/rows").json()
        check("datacard rows are filled in with their columns",
              len(excel_rows.get("rows", [])) == 3
              and {"company", "industry", "employees"} <= {c["name"] for c in excel_rows.get("columns", [])},
              str(excel_rows)[:300])
    bad = browser.post("/api/catalog/upload", files={"file": ("evil.exe", io.BytesIO(b"MZ"), "application/octet-stream")})
    check("disallowed file type is refused", bad.status_code in (400, 415, 422), bad.status_code)

    print("\nSecond person (analyst) and data isolation")
    invite = browser.post("/api/admin/invites", json={"name": "Tom", "role": "analyst"})
    check("admin creates an invite link in the app", invite.status_code == 201, invite.text[:200])
    tom = client()
    accepted = tom.post("/api/auth/onboarding/accept",
                        json={"token": token_of(invite.json()["url"]), "email": TOM_EMAIL, "password": PASSWORD_TOM})
    tom_code = finish_with_code(tom, TOM_EMAIL) if accepted.status_code == 200 else accepted
    check("Tom accepts and is signed in with the emailed code", tom_code.status_code == 200, tom_code.text[:200])
    check("Tom is an analyst", tom.get("/api/session").json()["user"]["role"] == "analyst")
    tom_sets = [d.get("name") for d in tom.get("/api/explorer/datasets").json().get("datasets", [])]
    check("Tom cannot see the admin's private upload", name not in tom_sets, tom_sets)
    check("Tom cannot read its rows by name", tom.get(f"/api/explorer/{name}/rows").status_code in (403, 404))
    tom_suggestions = tom.get("/api/saved-questions/suggestions").json().get("groups", [])
    check("Tom's start screen is empty: no suggestions from the admin's datacards", tom_suggestions == [], tom_suggestions)
    own_suggestions = browser.get("/api/saved-questions/suggestions").json().get("groups", [])
    check("the uploader's start screen fills in from their own datacards", {g["dataset"] for g in own_suggestions} >= {name}, own_suggestions)
    check("Tom cannot open the admin console", tom.get("/api/admin/overview").status_code == 403)
    check("Tom cannot create invites", tom.post("/api/admin/invites", json={"name": "X", "role": "admin"}).status_code == 403)
    tom_map = tom.get("/api/admin/agents")
    check("Tom can use the agent map too (every feature is open)", tom_map.status_code == 200, tom_map.text[:200])
    check("...but it never lists the admin's datacards", name not in {d["name"] for d in tom_map.json().get("data", [])})
    check("Tom can open the data catalog, scoped to his own data",
          name not in {d["name"] for d in tom.get("/api/projects").json().get("unassigned", [])})
    tom_up = tom.post("/api/catalog/upload", files={"file": ("tom_pipeline.csv", io.BytesIO(b"deal,amount\nA,10\nB,20\n"), "text/csv")})
    check("Tom uploads his own datacard", tom_up.status_code == 201, tom_up.text[:200])
    tom_name = tom_up.json().get("name", "") if tom_up.status_code == 201 else ""
    admin_sees = {d.get("name") for d in browser.get("/api/explorer/datasets").json().get("datasets", [])}
    check("the admin (boss) does not see Tom's private datacard either", tom_name and tom_name not in admin_sees)
    check("nor in the admin's start-screen suggestions",
          tom_name not in {g["dataset"] for g in browser.get("/api/saved-questions/suggestions").json().get("groups", [])})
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
    login_done = finish_with_code(fresh, TOM_EMAIL) if login.status_code == 200 else login
    check("Tom signs in with the new password + emailed code", login_done.status_code == 200, login_done.text[:200])
    wrong = client().post("/api/auth/sign-in/email", json={"email": TOM_EMAIL, "password": "wrong-password-1"})
    check("wrong password is refused", wrong.status_code == 401, wrong.status_code)
    out_resp = fresh.post("/api/auth/sign-out", json={})
    check("sign-out succeeds", out_resp.status_code == 200)
    time.sleep(11)
    check("signed-out session is rejected by the backend", fresh.get("/api/session").status_code == 401)

    print("\nPasswordless: email -> code -> in (like other AI assistants)")
    quick = client()
    asked = quick.post("/api/auth/email-otp/send-verification-otp", json={"email": admin_email, "type": "sign-in"})
    check("asking for a sign-in code works", asked.status_code == 200, asked.text[:200])
    time.sleep(0.5)
    wrong_code = quick.post("/api/auth/sign-in/email-otp", json={"email": admin_email, "otp": "000000"})
    check("a wrong code is refused", wrong_code.status_code != 200)
    entered = quick.post("/api/auth/sign-in/email-otp", json={"email": admin_email, "otp": emailed_code(admin_email)})
    check("the right code signs in, no password", entered.status_code == 200 and quick.get("/api/session").status_code == 200,
          entered.text[:200])
    check("other code types are refused",
          client().post("/api/auth/email-otp/send-verification-otp", json={"email": admin_email, "type": "forget-password"}).status_code == 400)

    print("\nAnyone signs up and gets a fresh, private workspace")
    newbie = client()
    signup = newbie.post("/api/auth/sign-up/email", json={"name": "Nia", "email": NEW_EMAIL, "password": PASSWORD_NEW})
    check("a new person creates an account with their email", signup.status_code == 200, signup.text[:200])
    check("sign-up alone gives no session (email not proven yet)", newbie.get("/api/session").status_code == 401)
    first_in = newbie.post("/api/auth/sign-in/email", json={"email": NEW_EMAIL, "password": PASSWORD_NEW})
    joined = finish_with_code(newbie, NEW_EMAIL) if first_in.status_code == 200 else first_in
    check("they sign in with the code sent to their email", joined.status_code == 200, joined.text[:200])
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

    print("\nAuthenticator app as an alternative to emailed codes")
    enable = newbie.post("/api/auth/two-factor/enable", json={"password": PASSWORD_NEW})
    check("turning on MFA returns a QR link and 10 backup codes",
          enable.status_code == 200 and enable.json().get("totpURI", "").startswith("otpauth://") and len(enable.json().get("backupCodes", [])) == 10,
          enable.text[:200])
    uri = enable.json().get("totpURI", "") if enable.status_code == 200 else ""
    confirm = newbie.post("/api/auth/two-factor/verify-totp", json={"code": totp(uri)}) if uri else None
    check("first code from the app confirms it", confirm is not None and confirm.status_code == 200)
    step1 = client()
    first = step1.post("/api/auth/sign-in/email", json={"email": NEW_EMAIL, "password": PASSWORD_NEW})
    check("password alone asks for the second step, offering email or app",
          first.status_code == 200 and first.json().get("twoFactorRedirect") is True
          and {"otp", "totp"} <= set(first.json().get("twoFactorMethods", [])), first.text[:200])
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
    check("after the reset only the emailed code remains",
          plain.status_code == 200 and plain.json().get("twoFactorMethods") == ["otp"], plain.text[:200])
    check("people cannot switch the emailed code off",
          newbie.post("/api/auth/two-factor/disable", json={"password": PASSWORD_NEW}).status_code == 404)
    check("passkeys are off unless PASSKEYS=true", client().get("/api/auth/passkey/generate-authenticate-options").status_code == 404)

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
        "EMAIL_CODE_SIGNIN": "true",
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
