import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Built-in login cookie, and the Better Auth session cookie (the __Secure-
// prefixed name is used over HTTPS).
const SESSION_COOKIES = [
  process.env.SESSION_COOKIE_NAME ?? "qc_session",
  "intentbot.session_token",
  "__Secure-intentbot.session_token",
];

// Pages a signed-out visitor may open: sign-in, and the one-time links an
// administrator shares (accept an invite, choose a new password).
const PUBLIC_PAGES = ["/login", "/signup", "/invite", "/reset-password"];

/**
 * Optimistic check only: send visitors without a session cookie to /login.
 * The backend validates the session on every API call and is the real authority.
 */
export function proxy(request: NextRequest) {
  const hasSession = SESSION_COOKIES.some((name) => Boolean(request.cookies.get(name)?.value));
  const isPublic = PUBLIC_PAGES.includes(request.nextUrl.pathname);

  if (!hasSession && !isPublic) {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  return NextResponse.next();
}

export const config = {
  // Pages only: API calls (and the A2A endpoint/agent card) are proxied to
  // the backend or the auth service, which answer 401 themselves.
  matcher: ["/((?!api/|_next/|\.well-known/|a2a$|favicon|icon|logos/|.*\.svg$).*)"],
};
