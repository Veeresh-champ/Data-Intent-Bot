// Cloudflare Worker entry: the OpenNext site unchanged, plus a cron job that
// keeps the Render backend awake. Render's free plan sleeps after ~15 minutes
// without traffic and then takes 30-60 s to start, which shows as
// "Waking up the server..." in the UI. The cron in wrangler.jsonc calls this
// every 10 minutes so the first visitor never waits.
import handler from "./.open-next/worker.js";

export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";

const DEFAULT_BACKEND_URL = "https://intentbot-api.onrender.com";
const DEFAULT_AUTH_URL = "https://intentbot-auth.onrender.com";

// The backend blocks browser writes whose Origin is not its FRONTEND_URL
// (CSRF protection). This site can be reached on more than one address
// (workers.dev names, custom domains), so a same-origin request from this
// Worker's own pages has its Origin removed before it is proxied: the backend
// lets requests without an Origin through. A request from any other site keeps
// its foreign Origin and is still refused by the backend.
// Sign-in requests (/api/auth/*) keep their Origin: Better Auth checks it
// against FRONTEND_URL itself.
const PROXIED = /^\/(api\/(?!auth\/)|a2a$|ask(\/|$))/;

function dropOwnOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return request;
  const url = new URL(request.url);
  if (origin !== url.origin || !PROXIED.test(url.pathname)) return request;
  const headers = new Headers(request.headers);
  headers.delete("origin");
  return new Request(request, { headers });
}

const worker = {
  fetch(request, env, ctx) {
    return handler.fetch(dropOwnOrigin(request), env, ctx);
  },

  async scheduled(_controller, env, ctx) {
    const clean = (value, fallback) => (String(value ?? "").trim() || fallback).replace(/\/+$/, "");
    const targets = [
      `${clean(env.BACKEND_URL, DEFAULT_BACKEND_URL)}/api/livez`,
      `${clean(env.AUTH_URL, DEFAULT_AUTH_URL)}/healthz`,
    ];
    for (const target of targets) {
      ctx.waitUntil(
        fetch(target, {
          headers: { "user-agent": "queryable-chatbot-keep-warm" },
          signal: AbortSignal.timeout(90_000),
        })
          .then((res) => console.log(`keep-warm ${target} ${res.status}`))
          .catch((err) => console.log(`keep-warm ${target} failed: ${err}`)),
      );
    }
  },
};

export default worker;
