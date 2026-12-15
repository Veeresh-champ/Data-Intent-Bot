/**
 * Where full-screen overlays (file viewer, import workspace, previews, Meetings)
 * are rendered: inside `.qc-app`, so the app's colours and theme variables apply.
 * Rendering into document.body left them without a background, so the page
 * behind showed through and text overlapped.
 */
export function portalTarget(): Element {
  return document.querySelector(".qc-app") ?? document.body;
}
