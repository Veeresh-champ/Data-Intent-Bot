"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Minimal MCP UI host: renders a `ui://` resource (mimeType text/html) the
 * way MCP UI hosts do, and handles its UI actions.
 *
 * Security:
 *  - The HTML runs in an iframe with sandbox="allow-scripts" only. Without
 *    allow-same-origin it gets an opaque origin: it cannot read this app's
 *    cookies or storage, call our API as the user, navigate the page, open
 *    pop-ups or submit forms.
 *  - Messages are accepted only from that iframe's own window, and only the
 *    action types below; anything else is ignored.
 *
 * Supported MCP UI actions (postMessage from the view):
 *   { type: "prompt", payload: { prompt } }          -> onPrompt(prompt)
 *   { type: "ui-size-change", payload: { height } }  -> resize the frame
 *   { type: "notify", payload: { message } }         -> ignored (no-op)
 */

export type UiResource = { uri: string; mimeType: string; text: string };

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 720;

export function McpUiFrame({ resource, onPrompt, title = "Interactive result" }: {
  resource: UiResource;
  onPrompt?: (prompt: string) => void;
  title?: string;
}) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(360);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: unknown; payload?: Record<string, unknown> } | null;
      if (!data || typeof data.type !== "string") return;
      if (data.type === "prompt" && typeof data.payload?.prompt === "string" && onPrompt) {
        const prompt = data.payload.prompt.trim().slice(0, 500);
        if (prompt) onPrompt(prompt);
      } else if (data.type === "ui-size-change" && typeof data.payload?.height === "number") {
        setHeight(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(data.payload.height))));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onPrompt]);

  if (resource.mimeType !== "text/html" || !resource.uri.startsWith("ui://")) return null;

  return (
    <figure className="mcp-ui-frame">
      <figcaption className="mcp-ui-frame__caption">
        <span>MCP UI</span>
        <code>{resource.uri}</code>
      </figcaption>
      <iframe
        ref={frame}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={resource.text}
        style={{ height }}
        className="mcp-ui-frame__view"
      />
    </figure>
  );
}
