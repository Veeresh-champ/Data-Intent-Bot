# Sign-in: how to set it up and how to use it

Queryable Chatbot signs people in the way AI assistants and SaaS products do. It runs on
**Better Auth**, a self-hosted service in `auth-service/`.

| Method | What the person does | On by default |
|---|---|---|
| **Email code** | types their email, gets a 6-digit code by email, types it, and is in. No password needed | yes (`EMAIL_CODE_SIGNIN=true`) |
| **Email + password** | password, then the emailed 6-digit code as the second step | yes |
| **Authenticator app (TOTP)** | an optional second step instead of the emailed code (Settings → Security) | can be added |
| **Backup codes** | one-time codes, saved when the authenticator app is added | with the app |
| **Google / Microsoft (OAuth 2.0 / OpenID Connect)** | "Continue with Google/Microsoft" | only once client ids are set |
| **Passkey (WebAuthn)** | fingerprint, face or device PIN | only with `PASSKEYS=true` |

Every person gets **their own private workspace**. Their uploads, conversations, saved questions and
results are visible only to them, both while others are using the app and later. Admins share
datasets deliberately, through project membership or "share with everyone".

---

## 1. Run it on your computer (fresh, empty workspace)

```powershell
cd C:\Users\veere\OneDrive\Desktop\queryable_chatbot
powershell -ExecutionPolicy Bypass -File start-fresh.ps1
```

* It uses new, empty databases `intentbot_app` and `intentbot_auth`. Your old development database
  (`queryable_chatbot`) is not touched.
* The first run creates `auth-service\.env` with new random secrets. Git ignores that file.
* The first run also prints an **admin invite link**. Open it, enter **your email**, choose a password
  (10+ characters), then type the 6-digit code. You are now the administrator.
* Everyone else opens http://localhost:3000, types their email and enters the code. A new address gets
  a new account, as a standard user with an empty workspace (`SELF_SIGNUP=true`).
* For invite-only access, set `SELF_SIGNUP=false` in `auth-service\.env` and run the script again.

### Where do the codes go?

* **Without email settings** (the default on your computer), each code is printed in the **auth**
  window: `[dev email] sign-in code for name@example.com: 123456`.
* **To email the codes for real**, fill these in `auth-service\.env` and run the script again:

  ```
  SMTP_HOST=smtp.gmail.com
  SMTP_PORT=587
  SMTP_USER=the.sender@gmail.com
  SMTP_PASS=<16-character App Password>
  MAIL_FROM=Queryable Chatbot <the.sender@gmail.com>
  ```

  To get a Gmail App Password:
  1. Go to Google Account → Security and turn on 2-Step Verification.
  2. Search for "App passwords" and create one named "Queryable Chatbot".
  3. Copy the 16 characters into `SMTP_PASS`. The spaces don't matter.

  A company mail server (Microsoft 365: `smtp.office365.com`, 587), SendGrid, Amazon SES or Mailgun
  work the same way. In production (`NODE_ENV=production`) the auth service refuses to start without
  them, so codes are never just printed.

## 2. How each person uses it

**Sign in (or create an account)**
1. Open the site and type your email, then press **Continue**.
2. Check your inbox for "123456 is your Queryable Chatbot sign-in code". It is valid for 10 minutes.
3. Type the code. You are in.

Notes:
* "Resend" works after 30 seconds.
* Each code works once and allows 5 tries.
* **Use a password instead** is the secondary option on the same screen. After the password, the
  emailed code is still asked for.

**Optional: an authenticator app instead of the emailed code**
1. Open *Settings → Security → Add authenticator app*.
2. Confirm your password.
3. Scan the QR code with Google Authenticator, Microsoft Authenticator, 1Password or Authy.
4. Enter the 6-digit code to confirm.
5. **Save the 10 backup codes.** Each one works once.

**Lost phone / no access to the authenticator**
* Choose the emailed code on the second step instead.
* Or ask an admin: *Admin console → Users → shield icon (Reset two-step verification)*. This removes the
  app and keeps the emailed code. Admins should confirm who is asking first.

**Forgot password**
* Sign in with the email code; the password is not needed.
* Or ask an admin: *Admin console → Users → key icon (password link)*. The link works once, for 24 hours,
  and signs the person out everywhere else.

## 3. For administrators

| Task | Where |
|---|---|
| Invite someone with a role (analyst, manager, admin) | Admin console → Users → Invite |
| Change a role, disable someone, sign them out everywhere | Admin console → Users (row actions) |
| Password link / reset two-step verification | Admin console → Users (key / shield icons) |
| Security events | Admin console → Audit, and the `qc_auth_events` collection |

What each role can do:
* **Admin** manages people and data.
* **Manager** can view the admin console, read-only.
* **Standard user** uses only their own data and data shared with them.

## 4. Turn on Google sign-in (optional)

1. Go to https://console.cloud.google.com and create (or pick) a project.
2. Open *APIs & Services → OAuth consent screen*:
   * user type **Internal** (only your Google Workspace) or **External**;
   * app name "Queryable Chatbot".
3. Open *Credentials → Create credentials → OAuth client ID → Web application*:
   * origin `http://localhost:3000`;
   * redirect URI `http://localhost:3000/api/auth/callback/google`;
   * later, add the same two for the real site.
4. In `auth-service\.env` set `GOOGLE_CLIENT_ID=...` and `GOOGLE_CLIENT_SECRET=...`, then run the script
   again.

## 5. Turn on Microsoft sign-in (optional; Microsoft 365 / Entra ID)

1. Go to https://entra.microsoft.com and open *App registrations → New registration*:
   * name "Queryable Chatbot";
   * supported accounts: **this organizational directory only**.
2. Add a Web redirect URI: `http://localhost:3000/api/auth/callback/microsoft`.
3. Copy the *Application (client) ID* and the *Directory (tenant) ID*.
4. Open *Certificates & secrets → New client secret* and copy the **Value**.
5. Set `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` and `MICROSOFT_TENANT_ID` in
   `auth-service\.env`, then run the script again.

## 6. Production (when you deploy)

Put these settings in the hosting provider's secret settings, never in committed files. `render.yaml`
already lists them.

| Service | Settings |
|---|---|
| Auth service | `MONGODB_URI`<br>`MONGODB_AUTH_DB`<br>`MONGODB_APP_DB`<br>`FRONTEND_URL` (https)<br>`BETTER_AUTH_SECRET`<br>`AUTH_INTERNAL_SECRET`<br>`SELF_SIGNUP`<br>`EMAIL_CODE_SIGNIN=true`<br>`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`<br>`MAIL_FROM`<br>optional `GOOGLE_*`, `MICROSOFT_*`, `PASSKEYS` |
| Backend | `APP_ENV=production`<br>`AUTH_PROVIDER=better_auth`<br>`AUTH_SERVICE_URL`<br>`AUTH_INTERNAL_SECRET`<br>`MONGODB_URI`<br>`MONGODB_DB`<br>`FRONTEND_URL`<br>`COOKIE_SECURE=true` |
| Frontend build | `BACKEND_URL`, `AUTH_URL` |

## Security notes

* Codes are stored hashed and allow 5 attempts each. Each code expires after 10 minutes.
* Code requests and code checks are rate limited per IP.
* Accounts lock after repeated wrong passwords.
* A correct emailed code marks the address as verified. Someone who registered an address they do not
  own loses that account's password and sessions as soon as the real owner signs in with a code.
* Code requests are limited to sign-in codes. Email-change and code-based password reset routes are
  closed.
* SAML / Okta and SCIM provisioning are not included; they can be added later if a client requires them.
