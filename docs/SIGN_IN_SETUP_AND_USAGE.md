# Sign-in: how to set it up and how to use it

Intent Bot signs people in the way large companies and SaaS products do:

| Method | What the person does | Why companies use it |
|---|---|---|
| **Google / Microsoft (SSO, OAuth 2.0 / OpenID Connect)** | clicks "Continue with Google/Microsoft" and uses their work account | one company login for every app; the company's own MFA and offboarding apply |
| **Passkey (WebAuthn / FIDO2)** | fingerprint, face or device PIN, no password | cannot be phished or reused; the most secure option |
| **Email + password + two-step verification (TOTP)** | password, then a 6-digit code from an authenticator app | the standard fallback; a stolen password alone is not enough |
| **Backup codes** | one-time codes saved when MFA is turned on | for a lost phone |

Every person gets **their own private workspace**: their uploads, conversations, saved questions and
results are visible only to them (and to nobody else, at the same time or later). Admins share datasets
deliberately (project membership or "share with everyone").

---

## 1. Run it on your computer (fresh, empty workspace)

```powershell
cd C:\Users\veere\OneDrive\Desktop\queryable_chatbot
powershell -ExecutionPolicy Bypass -File start-fresh.ps1
```

* Uses new empty databases `intentbot_app` and `intentbot_auth`. Your old development database
  (`queryable_chatbot`) is not touched; `start.ps1` still opens the old setup.
* First run prints an **admin invite link**. Open it, type **your email** and choose a password
  (10+ characters). You are the administrator.
* Anyone else opens http://localhost:3000 and clicks **Create account** (because
  `SELF_SIGNUP=true` in `auth-service\.env`). They start with an empty workspace as a standard user.
* Want invite-only instead? Set `SELF_SIGNUP=false` in `auth-service\.env` and run the script again;
  then people join only through invite links from *Admin console → Users → Invite*.

Sample datasets are no longer inside the project. They are in `Desktop\queryable_datasets`. Users upload
their own CSV/Excel files in the app and ask questions about them in the chat.

## 2. Turn on Google sign-in (optional)

1. Go to https://console.cloud.google.com → create (or pick) a project.
2. *APIs & Services → OAuth consent screen*: User type **Internal** (only your Google Workspace) or
   **External**; app name "Intent Bot"; add your support email.
3. *Credentials → Create credentials → OAuth client ID → Web application*.
   * Authorized JavaScript origin: `http://localhost:3000` (and later your real site, e.g. `https://intentbot.yourcompany.com`)
   * Authorized redirect URI: `http://localhost:3000/api/auth/callback/google` (and `https://<your site>/api/auth/callback/google`)
4. Put the two values in `auth-service\.env`:
   ```
   GOOGLE_CLIENT_ID=...apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=...
   ```
5. Run `start-fresh.ps1` again. The **Continue with Google** button appears.

## 3. Turn on Microsoft sign-in (optional; Microsoft 365 / Entra ID)

1. Go to https://entra.microsoft.com → *Identity → Applications → App registrations → New registration*.
2. Name "Intent Bot". Supported account types: **Accounts in this organizational directory only**
   (recommended, your company only).
3. Redirect URI (platform **Web**): `http://localhost:3000/api/auth/callback/microsoft`
   (and `https://<your site>/api/auth/callback/microsoft`).
4. Copy *Application (client) ID* and *Directory (tenant) ID*.
5. *Certificates & secrets → New client secret* → copy the **Value**.
6. In `auth-service\.env`:
   ```
   MICROSOFT_CLIENT_ID=<application id>
   MICROSOFT_CLIENT_SECRET=<secret value>
   MICROSOFT_TENANT_ID=<directory (tenant) id>
   ```
7. Run `start-fresh.ps1` again. The **Continue with Microsoft** button appears.

With a specific tenant id only your company's accounts can sign in. The client secret expires (Microsoft
shows the date); create a new one before then.

## 4. How each person uses it

**Create account / sign in**
* *Create account* (when open sign-up is on): email, password (10+), optional name.
* *Sign in*: Google, Microsoft, passkey, or email + password.

**Turn on two-step verification (recommended for everyone, required practice for admins)**
1. *Settings → Security → Two-step verification → Turn on*.
2. Confirm the password.
3. Scan the QR code with Google Authenticator, Microsoft Authenticator, 1Password or Authy
   (or type the key shown).
4. Enter the 6-digit code to confirm.
5. **Save the 10 backup codes** (Copy or Download). Each works once.

From then on: email + password → 6-digit code. "Use a backup code" is on the same screen.

**Add a passkey**
1. *Settings → Security → Passkeys → Add passkey*.
2. Confirm with fingerprint, face or the device PIN (Windows Hello, Touch ID, Android, iPhone, or a
   security key).
3. Next time click **Sign in with a passkey** on the sign-in page; no password needed.

**Lost phone**
* Sign in with a backup code, then turn MFA off and on again to set up the new phone; or
* ask an admin: *Admin console → Users → shield icon (Reset two-step verification)*. The person is
  signed out, signs in with the password and sets MFA up again. Admins should confirm who is asking first.

**Forgot password**
* Ask an admin: *Admin console → Users → key icon (password link)*. Share the link privately; it works
  once, for 24 hours, and signs the person out of every other device.

## 5. For administrators

| Task | Where |
|---|---|
| Invite someone with a role (analyst, manager, admin) | Admin console → Users → Invite |
| See who has MFA / passkeys | Admin console → Users (MFA badge) |
| Change role, disable, sign out everywhere | Admin console → Users (row actions) |
| Password link / reset MFA | Admin console → Users (key / shield icons) |
| Security events | `qc_auth_events` collection (sign-ins, MFA, lockouts, resets) and *Admin console → Audit* |

Roles: **Admin** manages people and data; **Manager** can view the admin console, read-only;
**Standard user** uses only their own and shared data.

## 6. Production (when you deploy)

Same settings, in the hosting provider's secret settings (never in files you commit):

| Service | Settings |
|---|---|
| Auth service | `MONGODB_URI`, `MONGODB_AUTH_DB`, `MONGODB_APP_DB`, `FRONTEND_URL` (https), `BETTER_AUTH_SECRET`, `AUTH_INTERNAL_SECRET`, `SELF_SIGNUP`, optional `GOOGLE_*`, `MICROSOFT_*` |
| Backend | `APP_ENV=production`, `AUTH_PROVIDER=better_auth`, `AUTH_SERVICE_URL`, `AUTH_INTERNAL_SECRET`, `MONGODB_URI`, `MONGODB_DB`, `FRONTEND_URL`, `COOKIE_SECURE=true` |
| Frontend build | `BACKEND_URL`, `AUTH_URL` |

Register the production redirect URIs (`https://<your site>/api/auth/callback/google|microsoft`).
Passkeys are bound to the site's domain: passkeys created on `localhost` do not work on the real site
and vice versa (people add one again after go-live).

## What is intentionally not included

* **Email delivery** (verification emails, "forgot password" emails): there is no email provider.
  Admins share invite and password links. Note: with open sign-up, an email address is not proven to
  belong to the person who typed it; Google/Microsoft sign-in does prove it. For a company deployment,
  prefer SSO or invite-only.
* **SAML / Okta and SCIM provisioning**: possible later if a client requires them.
