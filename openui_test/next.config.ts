import type { NextConfig } from "next";

// The browser only ever talks to this Next.js origin. Every /api/* call is
// forwarded to the FastAPI backend (routing, MongoDB access, all API keys) or,
// for /api/auth/*, to the Better Auth service.
// Values pasted into a dashboard (Cloudflare, Render) often carry a stray space,
// quotes or a trailing slash; Next.js rejects a rewrite whose destination does
// not start with http(s)://, so the whole build fails. Clean them first.
function serviceUrl(name: string, fallback?: string): string | undefined {
  const raw = process.env[name]?.trim().replace(/^["']|["']$/g, "").trim();
  const value = (raw || fallback)?.replace(/\/+$/, "");
  if (value && !/^https?:\/\//.test(value)) {
    throw new Error(`${name} must start with http:// or https:// (got "${process.env[name]}").`);
  }
  return value;
}

const BACKEND_URL = serviceUrl("BACKEND_URL", "http://127.0.0.1:8000");
// Better Auth service (auth-service/). /api/auth/* (sign-in, sign-out, email
// verification, password reset, Google sign-in, invite links) goes there, on
// the same origin so its session cookie is first-party.
const AUTH_URL = serviceUrl("AUTH_URL", "http://127.0.0.1:4000");
const isDev = process.env.NODE_ENV !== "production";

// Content-Security-Policy. Everything is served from this origin (API calls
// go through the /api rewrite), so scripts, fonts and fetches are 'self'.
// 'unsafe-inline' scripts are needed by Next.js without per-request nonces;
// the policy still blocks plugins, foreign scripts and fetches, <base>
// hijacking, framing and cross-site form posts. Dev adds eval + HMR sockets.
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  // No remote images: model-generated image URLs cannot be used to send
  // answer data to another site. Maps and charts are bundled or inline SVG.
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "worker-src 'self' blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1", "*.trycloudflare.com"],
  // Next 16.3 + Vercel's adapter skips next-server.js.nft.json when standalone
  // is on; Vercel ignores standalone anyway. Keep it for Docker / self-host.
  ...(process.env.VERCEL ? {} : { output: "standalone" as const }),
  // Keep streamed (SSE) chat responses unbuffered through the rewrite.
  compress: false,
  turbopack: {
    root: process.cwd(),
  },
  experimental: {
    turbopackMinify: false,
    // Chat answers can take longer than the 30 s default proxy timeout.
    proxyTimeout: 180_000,
    // Marks this app as upgraded by the Next.js security upgrade (16.4.2 -> 16.4.6).
    agentUpgrade: "security",
  },
  async rewrites() {
    return [
      // Must come before the catch-all /api rule: the first match wins.
      { source: "/api/auth/:path*", destination: `${AUTH_URL}/api/auth/:path*` },
      { source: "/api/:path*", destination: `${BACKEND_URL}/api/:path*` },
      // A2A discovery and endpoint, so outside agents can use the public web address.
      { source: "/.well-known/agent-card.json", destination: `${BACKEND_URL}/.well-known/agent-card.json` },
      { source: "/.well-known/agent.json", destination: `${BACKEND_URL}/.well-known/agent.json` },
      { source: "/a2a", destination: `${BACKEND_URL}/a2a` },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: CSP },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "microphone=(self), camera=(), geolocation=()" },
          // Browsers ignore HSTS on plain HTTP, so this is safe on localhost.
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        ],
      },
    ];
  },
};

export default nextConfig;
