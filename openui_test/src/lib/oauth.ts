// OAuth sign-in for MCP clients (Claude, ChatGPT, Cursor, VS Code ...).
//
// When an MCP client asks the Better Auth service for access, the person lands
// on /login (if signed out) and then /oauth/consent with a signed query. Both
// pages send the signed part back as `oauth_query`; the service answers with
// `{ redirect: true, url }`, the next step of the flow. This mirrors what
// @better-auth/oauth-provider's official client plugin does.

/** The signed OAuth request in this page's query string, or null. */
export function signedOAuthQuery(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("sig")) return null;
  const names = new Set(params.getAll("ba_param"));
  if (!names.size) return null;
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  }
  return signed.toString();
}

/** Where the flow continues after a successful call, if the service said so. */
export async function oauthNext(response: Response): Promise<string | null> {
  const body = (await response.clone().json().catch(() => null)) as { redirect?: boolean; url?: string } | null;
  if (!body?.redirect || typeof body.url !== "string") return null;
  // Same-site paths (the consent page) or the client's registered redirect URI, both chosen by the service.
  return body.url;
}

/** What a scope lets the client see, in plain words. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "Your name",
  email: "Your email address",
  offline_access: "Stay connected until you remove it (renews its access on its own)",
};
