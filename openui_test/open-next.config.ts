import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Every page in this app is prerendered at build time (no ISR, no revalidation).
// Serving those pages from Workers static assets, and answering them before the
// Next.js server is loaded (cache interception), keeps each request well under
// the Workers free plan's CPU limit. Without a cache, OpenNext renders each page
// on every request, which exceeded that limit ("Worker exceeded CPU time limit").
// https://opennext.js.org/cloudflare/caching
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
