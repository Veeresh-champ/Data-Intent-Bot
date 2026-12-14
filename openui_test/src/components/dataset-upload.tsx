"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Info, Maximize2, MessageSquarePlus, Save, ShieldCheck } from "lucide-react";

import { FileCard, FileDropzone, fileProblem } from "@/components/file-dropzone";
import { FileViewer } from "@/components/file-viewer";
import { ImportPatchbay } from "@/components/import-patchbay";
import { authFetch, errorMessage } from "@/lib/api";
import { track } from "@/lib/analytics";
import { checkMapping, initialMapping, type Mapping, type TargetField } from "@/lib/column-mapping";
import { notifyProjectsChanged, type QualityReport } from "@/lib/project";
import { postWithProgress } from "@/lib/upload";

/**
 * Excel / CSV -> dataset, in four steps: pick or drop a file (checked for
 * type and size first), check the detected columns and first rows
 * (POST /api/catalog/preview), map and confirm the columns (Import
 * Patchbay), then import it (POST /api/catalog/upload, with upload
 * progress). Used by the Data catalog page and by the
 * drag-and-drop overlay on the chat. Any signed-in user; uploads are private
 * to the uploader unless "Everyone" is chosen (the API enforces ownership).
 */

type Column = { name: string; original: string; type: string; filled: number; derived_from?: string };
type Preview = {
  filename: string;
  suggested_name: string;
  exists: boolean;
  rows: number;
  columns: Column[];
  sheets: string[];
  sheet: string | null;
  suggested_tags?: string[];
  quality?: QualityReport;
  preview: Record<string, unknown>[];
};
export type UploadResult = {
  name: string;
  label: string;
  rows_imported: number;
  rows_total: number;
  mode: string;
  project?: string | null;
  quality?: QualityReport;
  temporary?: boolean;
  expires_hours?: number | null;
  visibility?: "private" | "everyone";
};

/** The data-quality report shown before (and after) an import. Nothing in it changes the data. */
export function QualityPanel({ quality }: { quality: QualityReport }) {
  const level = quality.score >= 80 ? "good" : quality.score >= 60 ? "warning" : "critical";
  return (
    <section className="qc-tile" aria-label="Data quality">
      <header className="qc-tile__head">
        <h3 className="qc-tile__title"><ShieldCheck size={15} /> Data quality</h3>
        <span className="qc-quality" data-level={level}>
          {level === "good" ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
          {quality.score}/100 · {Math.round(quality.completeness * 100)}% filled
        </span>
      </header>
      {quality.issues.length === 0 ? (
        <p className="qc-muted">No issues found.</p>
      ) : (
        <ul className="qc-quality-list">
          {quality.issues.map((issue, i) => (
            <li key={i} data-level={issue.level}>
              {issue.level === "warning" ? <AlertTriangle size={14} aria-label="Warning" /> : <Info size={14} aria-label="Note" />}
              <span>{issue.message}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export const ACCEPT = ".csv,.tsv,.txt,.xlsx,.xlsm,.json,.jsonl,.ndjson";

export function isDatasetFile(file: File) {
  return /\.(csv|tsv|txt|xlsx|xlsm|json|jsonl|ndjson)$/i.test(file.name);
}

/** Fields of an existing dataset, for mapping an append or replace onto it (null when unknown). */
async function datasetFields(name: string): Promise<TargetField[] | null> {
  try {
    const response = await authFetch(`/api/explorer/${encodeURIComponent(name)}/profile`);
    if (!response.ok) return null;
    const body = (await response.json()) as { columns?: { name: string; type?: string; derived?: boolean }[] };
    const fields = (body.columns ?? []).filter((c) => c.name && c.name !== "_id" && !c.derived);
    return fields.length ? fields.map((c) => ({ name: c.name, type: c.type })) : null;
  } catch {
    return null;
  }
}

function form(file: File, fields: Record<string, string | undefined>) {
  const body = new FormData();
  body.append("file", file);
  for (const [key, value] of Object.entries(fields)) if (value) body.append(key, value);
  return body;
}

function cell(value: unknown) {
  if (value == null) return "";
  if (typeof value === "number") return value.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

export function DatasetUpload({
  initialFile,
  onDone,
  onAsk,
  onCancel,
  project: initialProject = "",
  projects = [],
  defaultVisibility,
}: {
  initialFile?: File | null;
  onDone?: (result: UploadResult) => void;
  onAsk?: (result: UploadResult) => void;
  onCancel?: () => void;
  /** Project the dataset goes into ("" = unassigned). */
  project?: string;
  projects?: { id: string; name: string }[];
  /** Who sees the new dataset. Always private unless the uploader chooses to share: every person starts with an empty workspace. */
  defaultVisibility?: "private" | "everyone";
}) {
  const [project, setProject] = useState(initialProject);
  const [visibility, setVisibility] = useState<"private" | "everyone">(defaultVisibility ?? "private");
  const [tags, setTags] = useState("");
  const [file, setFile] = useState<File | null>(initialFile ?? null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState("");
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [sheet, setSheet] = useState("");
  const [mode, setMode] = useState<"create" | "replace" | "append">("create");
  const [busy, setBusy] = useState<"" | "preview" | "upload">("");
  const [error, setError] = useState("");
  // Set when the server says this exact file is already loaded (409 duplicate_import).
  const [duplicate, setDuplicate] = useState<{ temporary: boolean } | null>(null);
  const [done, setDone] = useState<UploadResult | null>(null);
  const [viewing, setViewing] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  // Column mapping (Import Patchbay): detected column -> field, confirmed before import.
  const [mapping, setMapping] = useState<Mapping>({});
  const [targets, setTargets] = useState<TargetField[] | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const loadPreview = useCallback(async (next: File, nextSheet?: string) => {
    setBusy("preview");
    setError("");
    setProgress(0);
    try {
      const response = await postWithProgress("/api/catalog/preview", form(next, { sheet: nextSheet }), setProgress);
      if (!response.ok) throw new Error(await errorMessage(response, "The file could not be read."));
      const data = (await response.json()) as Preview;
      setPreview(data);
      setMapping(initialMapping(data.columns, null));
      setTargets(null);
      setConfirmed(false);
      setSheet(data.sheet ?? "");
      setName(data.suggested_name);
      setTags((data.suggested_tags ?? []).join(", "));
      setMode(data.exists ? "replace" : "create");
    } catch (failure) {
      setPreview(null);
      setError(failure instanceof Error ? failure.message : "The file could not be read.");
    } finally {
      setBusy("");
      setProgress(null);
    }
  }, []);

  // Appending to or replacing an existing dataset: map the columns onto its fields.
  const mapsOntoExisting = Boolean(preview?.exists) && mode !== "create";
  useEffect(() => {
    if (!preview) return;
    let cancelled = false;
    const columns = preview.columns;
    const load = async () => {
      const fields = mapsOntoExisting ? await datasetFields(name) : null;
      if (cancelled) return;
      setTargets(fields);
      setMapping(initialMapping(columns, fields));
      setConfirmed(false);
    };
    void load();
    return () => {
      cancelled = true;
    };
    // Only when the file, the target dataset or the mode changes, not on every keystroke elsewhere.
  }, [preview, mapsOntoExisting, name]);

  const mappingCheck = preview ? checkMapping(preview.columns, mapping, targets) : null;
  const mappingReady = Boolean(mappingCheck && mappingCheck.errors.length === 0 && confirmed);

  useEffect(() => {
    // Start the preview after the effect, so its state updates are not synchronous.
    if (initialFile) queueMicrotask(() => void loadPreview(initialFile));
  }, [initialFile, loadPreview]);

  const choose = (next: File | undefined | null) => {
    if (!next) return;
    const problem = fileProblem(next);
    if (problem) {
      setError(problem);
      return;
    }
    setFile(next);
    setDone(null);
    void loadPreview(next);
  };

  /** temporary = "Use without saving": queryable now, deleted automatically after 24 hours. */
  const upload = async (temporary: boolean, allowDuplicate = false) => {
    if (!file || !mappingReady || !mappingCheck) return;
    setBusy("upload");
    setError("");
    setDuplicate(null);
    setProgress(0);
    const columnMap = Object.keys(mappingCheck.columnMap).length ? JSON.stringify(mappingCheck.columnMap) : undefined;
    const format = (file.name.split(".").pop() ?? "").toLowerCase().slice(0, 8);
    const started = performance.now();
    track("file_upload_started", { format, size_kb: Math.round(file.size / 1024), mode, temporary });
    try {
      const response = await postWithProgress("/api/catalog/upload", form(file, {
        name, label, description, sheet, mode, project, tags, visibility: project ? undefined : visibility,
        temporary: temporary ? "true" : undefined, allow_duplicate: allowDuplicate ? "true" : undefined,
        column_map: columnMap,
      }), setProgress);
      if (response.status === 409) {
        const body = await response.clone().json().catch(() => null);
        if (body?.detail?.code === "duplicate_import") setDuplicate({ temporary });
      }
      if (!response.ok) {
        track("file_upload_failed", { format, status: response.status, duration_ms: Math.round(performance.now() - started) });
        throw new Error(await errorMessage(response, "The import failed."));
      }
      const result = (await response.json()) as UploadResult;
      track("file_upload_success", {
        format, rows: result.rows_imported, mode: result.mode, temporary: Boolean(result.temporary),
        duration_ms: Math.round(performance.now() - started),
      });
      setDone(result);
      notifyProjectsChanged();
      onDone?.(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The import failed.");
    } finally {
      setBusy("");
      setProgress(null);
    }
  };

  const reset = () => {
    setFile(null);
    setPreview(null);
    setDone(null);
    setError("");
    setMapping({});
    setTargets(null);
    setConfirmed(false);
    setLabel("");
    setDescription("");
  };

  if (done) {
    return (
      <div className="qc-upload qc-upload--done" role="status">
        <CheckCircle2 size={28} className="qc-upload__ok" />
        <div>
          <h3>{done.label} is ready</h3>
          <p>
            {done.rows_imported.toLocaleString()} rows {done.mode === "append" ? "appended to" : "imported into"}{" "}
            <code>{done.name}</code>
            {done.project ? ` in project ${projects.find((p) => p.id === done.project)?.name ?? done.project}` : ""}. The chatbot can
            answer questions about it now.
            {done.visibility === "private" && " Only you (and admins) can see it."}
            {done.temporary && ` Not saved: it is deleted automatically after ${done.expires_hours ?? 24} hours unless you press Keep in the Data explorer.`}
          </p>
        </div>
        <div className="qc-upload__actions">
          <button type="button" className="qc-ghost-button" onClick={() => setViewing(true)}>
            <Maximize2 size={15} /> Open file
          </button>
          {onAsk && (
            <button type="button" className="qc-primary-button" onClick={() => onAsk(done)}>
              <MessageSquarePlus size={15} /> Ask about it
            </button>
          )}
          <button type="button" className="qc-ghost-button" onClick={onCancel ?? reset}>
            {onCancel ? "Close" : "Add another"}
          </button>
        </div>
        {viewing && <FileViewer name={done.name} label={done.label} onClose={() => setViewing(false)} />}
      </div>
    );
  }

  return (
    <div className="qc-upload">
      {!preview && (busy === "preview" && file ? (
        <FileCard file={file} progress={progress} label="Reading the file" />
      ) : (
        <FileDropzone accept={ACCEPT} onFile={choose} disabled={busy !== ""} />
      ))}

      {error && (
        <p className="qc-upload__error" role="alert">
          {error}
          {duplicate && (
            <>
              {" "}
              <button type="button" className="qc-ghost-button" disabled={busy !== ""}
                      onClick={() => void upload(duplicate.temporary, true)}>
                Import anyway
              </button>
            </>
          )}
        </p>
      )}

      {preview && file && (
        <>
          <FileCard
            file={file}
            progress={busy === "upload" ? progress : null}
            label={`${preview.rows.toLocaleString()} rows · ${preview.columns.length} columns${preview.sheet ? ` · sheet "${preview.sheet}"` : ""}${busy === "upload" ? " · uploading" : ""}`}
            onRemove={busy === "" ? reset : undefined}
          />

          <div className="qc-upload__grid">
            <label className="qc-upload__field">
              Collection name
              <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} pattern="[a-z][a-z0-9_]{1,47}" required />
            </label>
            <label className="qc-upload__field">
              Display name
              <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={name.replace(/_/g, " ")} maxLength={80} />
            </label>
            {preview.sheets.length > 1 && (
              <label className="qc-upload__field">
                Sheet
                <select
                  value={sheet}
                  onChange={(e) => {
                    setSheet(e.target.value);
                    void loadPreview(file, e.target.value);
                  }}
                >
                  {preview.sheets.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
            )}
            {preview.exists && (
              <label className="qc-upload__field">
                Already exists
                <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                  <option value="replace">Replace its rows</option>
                  <option value="append">Append rows</option>
                </select>
              </label>
            )}
            {projects.length > 0 && (
              <label className="qc-upload__field">
                Project
                <select value={project} onChange={(e) => setProject(e.target.value)}>
                  <option value="">Unassigned</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>
            )}
            {!project && (
              <label className="qc-upload__field">
                Who can see it
                <select value={visibility} onChange={(e) => setVisibility(e.target.value as typeof visibility)}>
                  <option value="private">Only me (and admins)</option>
                  <option value="everyone">Everyone (read-only)</option>
                </select>
              </label>
            )}
            <label className="qc-upload__field">
              Tags <span className="qc-muted">(comma separated)</span>
              <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="e.g. finance, 2024, customers" maxLength={200} />
            </label>
            <label className="qc-upload__field qc-upload__field--wide">
              Description <span className="qc-muted">(helps the chatbot and other admins)</span>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={2}
                maxLength={500}
                placeholder="What is in this data, and where does it come from?"
              />
            </label>
          </div>

          <ImportPatchbay
            columns={preview.columns}
            rows={preview.preview}
            targets={mapsOntoExisting ? targets : null}
            mapping={mapping}
            onChange={setMapping}
            confirmed={confirmed}
            onConfirm={setConfirmed}
          />

          {preview.quality && <QualityPanel quality={preview.quality} />}

          <div className="qc-upload__table">
            <table>
              <thead>
                <tr>
                  {preview.columns.map((c) => (
                    <th key={c.name} scope="col">{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.preview.map((row, i) => (
                  <tr key={i}>
                    {preview.columns.map((c) => (
                      <td key={c.name}>{cell(row[c.name])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="qc-upload__actions">
            {onCancel && (
              <button type="button" className="qc-ghost-button" onClick={onCancel}>
                Cancel
              </button>
            )}
            <button type="button" className="qc-ghost-button" disabled={busy !== "" || !name || mode === "append" || !mappingReady} onClick={() => void upload(true)}
                    title="Ask questions about it now; it is deleted automatically after 24 hours">
              <Clock size={15} /> Use without saving
            </button>
            <button type="button" className="qc-primary-button" disabled={busy !== "" || !name || !mappingReady} onClick={() => void upload(false)}
                    title={mappingReady ? undefined : "Check the column mapping and tick \"The mapping is correct\" first"}>
              <Save size={15} />
              {busy === "upload"
                ? "Importing…"
                : `${mode === "append" ? "Append" : mode === "replace" ? "Save, replacing" : "Save"} ${preview.rows.toLocaleString()} rows`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
