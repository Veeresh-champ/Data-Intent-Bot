# Better Auth design

Status: **implemented** (`auth-service/`, `backend/better_auth.py`, frontend sign-in, invite and reset pages).
Verified by `auth-service/test/*.test.js` (17 tests), `tests/test_better_auth_mode.py` and the live
end-to-end run `scripts/e2e_better_auth.py` (see TESTING_REPORT.md).


> **Sign-in today:** email -> 6-digit emailed code (`EMAIL_CODE_SIGNIN=true`, Better Auth `emailOTP`
> plugin); a password is optional and then followed by the emailed code (`twoFactor` OTP). A correct
> emailed code marks the address verified. Settings -> Security: set/change password, authenticator
> app, signed-in devices (sign out one or all others). Setup: `docs/SIGN_IN_SETUP_AND_USAGE.md`.

## Why a separate service

Better Auth is a TypeScript library; the backend is Python (FastAPI). Running Better Auth inside the
Cloudflare Worker that serves Next.js was not chosen because MongoDB drivers on Workers are not a
supported, proven combination for Better Auth's adapter. So Better Auth runs as a small Node 22 service
(`auth-service/`, ~1 file of routing on `node:http`, no framework, no build step).

```text
Browser ──(one origin)──► Next.js frontend
                             ├── /api/auth/*  ──rewrite──► auth-service (Better Auth, Node)  ──► MongoDB  <auth db>
                             └── /api/*       ──rewrite──► FastAPI backend                   ──► MongoDB  <app db>
FastAPI ──GET /internal/session (shared secret, cookie forwarded)──► auth-service
```

* The browser only ever talks to the frontend origin, so the session cookie is first-party,
  `httpOnly`, `SameSite=Lax`, and `Secure` on HTTPS (`__Secure-intentbot.session_token`).
* The backend never sees a password. It forwards the request's cookie to
  `GET /internal/session` (authenticated with `AUTH_INTERNAL_SECRET`, compared in constant time)
  and receives `{user: {id, email, name, role, banned}, session}`.
* A verified session is cached for `AUTH_SESSION_CACHE_SECONDS` (default 10 s). Ban, role change,
  sign-out and password reset therefore take effect within 10 seconds, and immediately for the
  cache entries the backend clears itself (admin actions call `forget_user`).
* If the auth service is down the backend answers **503 `auth_unavailable`**, never 500 and never
  "signed in".
* Users are mirrored into the backend's `app_users` (email as `username`, no password hash) so all
  existing per-user features (threads, artifacts, API keys, plans, project access) keep working.

## Account lifecycle (no email provider needed)

There is no public sign-up (`emailAndPassword.disableSignUp`, `/api/auth/sign-up/*` blocked with 404,
social providers have `disableSignUp: true`).

1. **First administrator.** On the server shell:
   `cd auth-service && node scripts/invite-admin.js --name "Full Name"` prints a one-time link.
2. **Invite.** An admin opens *Admin console → Users → Invite*, picks a name and role (analyst, manager,
   admin) and copies the link. They send it to the person by any channel (chat, in person).
3. **Accept.** The person opens `/invite#<token>`, types **their own email** and chooses a password
   (10–128 characters). The account is created with the invited role and they are signed in.
4. **Forgot password.** The person asks an admin; the admin clicks *Password link* on the user. The
   person opens `/reset-password#<token>` and sets a new password. All their sessions and API keys are
   revoked.

Link security:

| Property | Invite | Password link |
|---|---|---|
| Token | 32 random bytes, base64url | same |
| Stored | SHA-256 only | SHA-256 only |
| Lifetime | 72 h (`INVITE_HOURS`) | 24 h (`RESET_LINK_HOURS`) |
| Use | once (atomic `findOneAndUpdate`); released again if account creation fails | once; older links for the same person are invalidated |
| In URL | fragment (`#token`), so never sent to servers, proxies or logs; the page removes it from the address bar | same |
| Revocable | yes, *Invites → Revoke* | expires |

## Sign-in

* Email + password: `POST /api/auth/sign-in/email` (Better Auth). Wrapped with a per-account lockout:
  10 failures → locked 15 minutes (`qc_login_failures`), plus Better Auth's own rate limit
  (5 attempts / 60 s per IP on sign-in and change-password, stored in MongoDB so it survives restarts
  and works with several instances).
* Optional single sign-on: Google and Microsoft Entra ID buttons appear only when their client id and
  secret are configured. SSO **only signs in people who already have an account** (invite accepted),
  matched by verified email. Microsoft is trusted for account linking only when restricted to a real
  tenant id (`MICROSOFT_TENANT_ID`), not `common`/`organizations`.
* Sessions: 8 hours absolute (`SESSION_HOURS`), no sliding refresh, no cookie cache (every check hits the
  session store, so revocation is immediate at the auth service).
* Sign-out deletes the session server-side and clears local UI preferences (`qc-*` keys).

## Disabled Better Auth features (on purpose)

| Feature | Why |
|---|---|
| `/sign-up/*` | invite-only |
| `/admin/*` HTTP endpoints | admin actions go through the backend (`/api/admin/*`), which audits them and keeps API keys in step |
| `/request-password-reset`, `/reset-password` | need an email provider; replaced by admin-issued password links |
| `/delete-user`, `/change-email` | account identity is controlled by admins |
| impersonation | not granted to any role |

## Data stores

| Database | Collections | Owner |
|---|---|---|
| `MONGODB_AUTH_DB` (e.g. `intentbot_prod_auth`) | `user`, `session`, `account`, `verification`, `rateLimit` (Better Auth); `qc_invitations`, `qc_password_links`, `qc_login_failures`, `qc_auth_events` (90-day TTL) | auth-service |
| `MONGODB_DB` (e.g. `intentbot_prod_app`) | `app_users` mirror, everything else | backend |

The auth service refuses to start if both names are the same.

## Configuration

`auth-service/.env.example` lists every variable. Required: `BETTER_AUTH_SECRET` (32+ chars),
`AUTH_INTERNAL_SECRET` (32+ chars, same value on the backend), `MONGODB_URI`, `MONGODB_AUTH_DB`,
`FRONTEND_URL`. Backend: `AUTH_PROVIDER=better_auth`, `AUTH_SERVICE_URL`, `AUTH_INTERNAL_SECRET`.
Frontend build: `AUTH_URL` (adds the `/api/auth/*` rewrite).

The built-in `local` provider remains for development and the automated tests. With
`APP_ENV=production` the backend refuses to start unless `AUTH_PROVIDER=better_auth`.

## Added: open sign-up, MFA and passkeys

* **Open sign-up (`SELF_SIGNUP=true`)**: "Create account" on the sign-in page and SSO may create
  accounts. New accounts are always standard users (`analyst`; a role sent with sign-up is ignored),
  rate-limited to 5 sign-ups per IP per hour, and start with an empty, private workspace. Default
  `false` = invite-only as above. Without an email provider, an email typed at sign-up is not
  verified; SSO emails are verified by the provider.
* **Two-step verification (TOTP, Better Auth `twoFactor` plugin)**: turned on per person in
  *Settings → Security* (password confirmation, QR code, first code confirms). Sign-in with a password
  then returns `twoFactorRedirect` and no session until a valid 6-digit code or one of 10 encrypted,
  single-use backup codes is given (10-minute challenge, attempt-limited, 5/min per IP). The session is
  replaced when MFA settings change.
* **Passkeys (WebAuthn, `@better-auth/passkey`)**: registered in *Settings → Security*, bound to the
  frontend's host name (`rpID`) and origin, user verification required. Passkey sign-in skips the
  password and TOTP (a passkey is already two factors). SSO sign-in relies on the provider's MFA.
* **Admin "Reset MFA"** (`POST /api/admin/users/{email}/reset-mfa` → `/internal/users/reset-mfa`):
  removes authenticator, backup codes and passkeys, signs the person out everywhere, audited.

Setup and day-to-day use: SIGN_IN_SETUP_AND_USAGE.md.
