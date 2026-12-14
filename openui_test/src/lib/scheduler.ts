/**
 * Zoom Scheduler booking page, shown in the sidebar's Meetings panel.
 *
 * Defaults to the booking page supplied for this project. Override it with
 * NEXT_PUBLIC_ZOOM_SCHEDULER_URL at build time, or set it to "off" to hide
 * it. Anything that is not an https zoom.us address is ignored. The page
 * opens in a new tab, so the site's Content-Security-Policy needs no change.
 */
export const DEFAULT_ZOOM_SCHEDULER_URL = "https://scheduler.zoom.us/sredeep";

export function zoomSchedulerUrl(raw = process.env.NEXT_PUBLIC_ZOOM_SCHEDULER_URL || DEFAULT_ZOOM_SCHEDULER_URL): string | null {
  const value = raw.trim();
  if (value.toLowerCase() === "off") return null;
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || !(host === "zoom.us" || host.endsWith(".zoom.us"))) return null;
    return url.toString();
  } catch {
    return null;
  }
}
