"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { CalendarClock, CalendarPlus, Copy, ExternalLink, Link2, Link2Off, Loader2, Video, X } from "lucide-react";

import { authFetch, errorMessage } from "@/lib/api";
import { zoomSchedulerUrl } from "@/lib/scheduler";
import { useSessionUser } from "@/lib/session";

/**
 * Meetings: book through the Zoom Scheduler page, or create a Zoom meeting
 * from here with the person's own Zoom account (backend/zoom_meetings.py).
 * The browser never sees Zoom tokens; a meeting is shown as created only
 * when the server confirms Zoom answered "created".
 */

type Status = {
  configured: boolean; connected: boolean; connected_at: string | null; scheduler_url: string | null; message: string | null;
  zoom_user?: { name: string; email: string } | null;
};
type Meeting = { id: number; topic: string; start_time?: string; timezone?: string; duration?: number; join_url?: string; agenda?: string };

const ZONE = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" : "UTC";

function defaultStart() {
  const next = new Date(Date.now() + 60 * 60 * 1000);
  next.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T${pad(next.getHours())}:00`;
}

function when(meeting: Meeting) {
  if (!meeting.start_time) return "";
  try {
    return new Date(meeting.start_time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return meeting.start_time;
  }
}

const RESULT_TEXT: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Zoom is connected. You can create meetings now." },
  cancelled: { ok: false, text: "Zoom sign-in was cancelled. Click Connect Zoom to try again." },
  invalid_state: { ok: false, text: "The Zoom sign-in expired or was started in another tab. Click Connect Zoom again in this tab." },
  error: { ok: false, text: "Zoom did not accept the sign-in. Check the app's Client ID and Secret, then try again." },
};

export function ZoomMeetingsDialog({ onClose, result }: { onClose: () => void; result?: string | null }) {
  const outcome = result ? RESULT_TEXT[result] ?? null : null;
  const me = useSessionUser();
  const [status, setStatus] = useState<Status | null>(null);
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [created, setCreated] = useState<Meeting | null>(null);
  const [copied, setCopied] = useState(false);
  const [form, setForm] = useState({ topic: "", agenda: "", start_time: defaultStart(), duration: 30, invitees: "", waiting_room: true });

  const load = useCallback(async () => {
    setError("");
    try {
      const response = await authFetch("/api/integrations/zoom/status");
      if (!response.ok) throw new Error(await errorMessage(response, "The meeting settings could not be loaded."));
      const next = (await response.json()) as Status;
      setStatus(next);
      if (next.configured && next.connected) {
        const list = await authFetch("/api/integrations/zoom/meetings");
        if (list.ok) setMeetings(((await list.json()) as { meetings: Meeting[] }).meetings);
        else setError(await errorMessage(list, "Your upcoming meetings could not be loaded."));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The meeting settings could not be loaded.");
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => void load());
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [load, onClose]);

  const scheduler = status?.scheduler_url ?? zoomSchedulerUrl();

  const connect = async () => {
    setBusy("connect");
    setError("");
    const response = await authFetch("/api/integrations/zoom/connect");
    if (!response.ok) {
      setError(await errorMessage(response, "Zoom could not be opened."));
      setBusy("");
      return;
    }
    window.location.assign(((await response.json()) as { url: string }).url);
  };

  const disconnect = async () => {
    setBusy("disconnect");
    await authFetch("/api/integrations/zoom/connection", { method: "DELETE" });
    setMeetings(null);
    setBusy("");
    void load();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy("create");
    setError("");
    setCreated(null);
    try {
      const response = await authFetch("/api/integrations/zoom/meetings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: form.topic, agenda: form.agenda, start_time: form.start_time, timezone: ZONE, duration: Number(form.duration),
          invitees: form.invitees.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean), waiting_room: form.waiting_room,
        }),
      });
      if (!response.ok) throw new Error(await errorMessage(response, "The meeting was not created."));
      const body = (await response.json()) as { created: boolean; meeting: Meeting };
      if (!body.created || !body.meeting.join_url) throw new Error("Zoom did not confirm the meeting.");
      setCreated(body.meeting);
      setForm((current) => ({ ...current, topic: "", agenda: "", invitees: "" }));
      void load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The meeting was not created.");
    } finally {
      setBusy("");
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Copy failed. Select the link and copy it by hand.");
    }
  };

  return createPortal(
    <div className="zm-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="zm" role="dialog" aria-modal="true" aria-label="Meetings">
        <header className="zm__head">
          <h2><Video size={18} aria-hidden="true" /> {me?.display_name ? `${me.display_name}'s meetings` : "Meetings"}</h2>
          <button type="button" className="iw-icon" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </header>

        {scheduler && (
          <section className="zm__card">
            <h3><CalendarClock size={15} aria-hidden="true" /> Book a meeting</h3>
            <p className="iw-muted">Pick a free slot on the Zoom Scheduler booking page.</p>
            <a className="qc-primary-button zm__link" href={scheduler} target="_blank" rel="noopener noreferrer">
              Open Zoom Scheduler <ExternalLink size={14} aria-hidden="true" />
            </a>
          </section>
        )}

        {outcome && (
          <p className={outcome.ok ? "zm__result zm__result--ok" : "zm__result zm__result--bad"} role="status">{outcome.text}</p>
        )}
        <section className="zm__card">
          <h3><CalendarPlus size={15} aria-hidden="true" /> Create a Zoom meeting</h3>
          {!status ? (
            <p className="iw-muted"><Loader2 size={14} className="zm-spin" aria-hidden="true" /> Checking the Zoom connection…</p>
          ) : !status.configured ? (
            <p className="zm__setup" role="status">{status.message}</p>
          ) : !status.connected ? (
            <>
              <p className="iw-muted">Connect your own Zoom account once. Meetings are created in your account; this app never sees your Zoom password.</p>
              <button type="button" className="qc-primary-button" disabled={busy !== ""} onClick={() => void connect()}>
                <Link2 size={15} /> Connect Zoom
              </button>
            </>
          ) : (
            <>
              <p className="iw-muted" role="status">
                Connected to Zoom{status.zoom_user?.name ? ` as ${status.zoom_user.name}` : ""}{status.zoom_user?.email ? ` (${status.zoom_user.email})` : ""}. Meetings are created in this account.
              </p>
              <form className="zm__form" onSubmit={(event) => void submit(event)}>
                <label>Title<input required maxLength={200} value={form.topic} onChange={(e) => setForm({ ...form, topic: e.target.value })} /></label>
                <label>Date and time ({ZONE})
                  <input type="datetime-local" required value={form.start_time} onChange={(e) => setForm({ ...form, start_time: e.target.value })} />
                </label>
                <label>Duration (minutes)
                  <input type="number" min={5} max={1440} step={5} value={form.duration} onChange={(e) => setForm({ ...form, duration: Number(e.target.value) })} />
                </label>
                <label className="zm__wide">Participants (e-mail addresses, optional)
                  <input value={form.invitees} placeholder="name@company.com, other@company.com" onChange={(e) => setForm({ ...form, invitees: e.target.value })} />
                </label>
                <label className="zm__wide">Description
                  <textarea rows={2} maxLength={2000} value={form.agenda} onChange={(e) => setForm({ ...form, agenda: e.target.value })} />
                </label>
                <label className="zm__check">
                  <input type="checkbox" checked={form.waiting_room} onChange={(e) => setForm({ ...form, waiting_room: e.target.checked })} /> Waiting room
                </label>
                <div className="zm__actions">
                  <button type="button" className="qc-ghost-button" disabled={busy !== ""} onClick={() => void disconnect()}>
                    <Link2Off size={14} /> Disconnect Zoom
                  </button>
                  <button type="submit" className="qc-primary-button" disabled={busy !== ""}>
                    {busy === "create" ? <Loader2 size={15} className="zm-spin" /> : <CalendarPlus size={15} />} Create meeting
                  </button>
                </div>
              </form>
              {created?.join_url && (
                <div className="zm__created" role="status">
                  <strong>Meeting created in Zoom: {created.topic}</strong>
                  <span>{when(created)}</span>
                  <div className="zm__actions">
                    <code>{created.join_url}</code>
                    <button type="button" className="qc-ghost-button" onClick={() => void copy(created.join_url ?? "")}>
                      <Copy size={14} /> {copied ? "Copied" : "Copy link"}
                    </button>
                    <a className="qc-ghost-button" href={created.join_url} target="_blank" rel="noopener noreferrer">
                      <ExternalLink size={14} /> Open
                    </a>
                  </div>
                </div>
              )}
              <h4>Upcoming meetings</h4>
              {meetings === null ? <p className="iw-muted">Loading…</p> : meetings.length === 0 ? (
                <p className="iw-muted">No upcoming meetings.</p>
              ) : (
                <ul className="zm__list">
                  {meetings.map((m) => (
                    <li key={m.id}>
                      <div><strong>{m.topic}</strong><span>{when(m)}{m.duration ? ` · ${m.duration} min` : ""}</span></div>
                      {m.join_url && <a href={m.join_url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${m.topic} in Zoom`}><ExternalLink size={14} /></a>}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
        {error && <p className="qc-upload__error" role="alert">{error}</p>}
      </div>
    </div>,
    // Inside .qc-app, so the app's colours and theme apply to the page.
    document.querySelector(".qc-app") ?? document.body,
  );
}
