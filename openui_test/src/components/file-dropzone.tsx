"use client";

import { useRef, useState } from "react";
import { FileJson, FileSpreadsheet, FileText, UploadCloud, X } from "lucide-react";

import { formatBytes } from "@/lib/upload";

/**
 * File Upload Drag and Drop: drop a file or click to browse, checked here for
 * type, size and emptiness before anything is sent; then a file card with a
 * progress bar while it uploads. After the 21st.dev file-upload dropzones
 * (Emirhan Albayrak "File Upload Dropzone", MIT), rebuilt in this app's CSS.
 * The server checks the file again (backend/data_catalog.py).
 */

export const DATASET_EXTENSIONS = ["csv", "tsv", "txt", "xlsx", "xlsm", "json", "jsonl", "ndjson"];
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

export function fileProblem(file: File, maxBytes = MAX_UPLOAD_BYTES): string | null {
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (!DATASET_EXTENSIONS.includes(extension)) return "Upload a CSV, TSV, TXT, Excel (.xlsx, .xlsm) or JSON file.";
  if (file.size === 0) return "This file is empty.";
  if (file.size > maxBytes) return `This file is ${formatBytes(file.size)}. Files up to ${formatBytes(maxBytes)} are supported.`;
  return null;
}

function FileIcon({ name }: { name: string }) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (extension.startsWith("xls")) return <FileSpreadsheet size={20} aria-hidden="true" />;
  if (extension.startsWith("json") || extension === "ndjson") return <FileJson size={20} aria-hidden="true" />;
  return <FileText size={20} aria-hidden="true" />;
}

/** The chosen file with its size and, while sending, a progress bar. */
export function FileCard({
  file,
  progress,
  label,
  onRemove,
}: {
  file: File;
  /** 0..1 while uploading; null when idle. */
  progress: number | null;
  label?: string;
  onRemove?: () => void;
}) {
  const percent = progress === null ? null : Math.round(progress * 100);
  return (
    <div className="qu-file">
      <span className="qu-file__icon"><FileIcon name={file.name} /></span>
      <span className="qu-file__text">
        <strong title={file.name}>{file.name}</strong>
        <span>
          {formatBytes(file.size)}
          {label ? ` · ${label}` : ""}
          {percent !== null ? ` · ${percent}%` : ""}
        </span>
        {percent !== null && (
          <span className="qu-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={label ?? "Upload progress"}>
            <span style={{ width: `${percent}%` }} />
          </span>
        )}
      </span>
      {onRemove && (
        <button type="button" className="qu-file__remove" onClick={onRemove} aria-label="Choose another file" title="Choose another file">
          <X size={15} />
        </button>
      )}
    </div>
  );
}

export function FileDropzone({
  accept,
  onFile,
  busyText,
  disabled,
}: {
  accept: string;
  onFile: (file: File) => void;
  /** Shown instead of the prompt while a chosen file is being read. */
  busyText?: string;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [problem, setProblem] = useState("");

  const take = (file: File | undefined | null) => {
    if (!file || disabled) return;
    const issue = fileProblem(file);
    setProblem(issue ?? "");
    if (!issue) onFile(file);
  };

  return (
    <div className="qu-drop-wrap">
      <div
        className="qu-drop"
        data-dragging={dragging || undefined}
        data-busy={Boolean(busyText) || undefined}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled || undefined}
        aria-label="Choose an Excel, CSV or JSON file, or drop it here"
        onClick={() => !disabled && input.current?.click()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!disabled) input.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (event.dataTransfer.files.length > 1) setProblem("Drop one file at a time.");
          else take(event.dataTransfer.files?.[0]);
        }}
      >
        <span className="qu-drop__icon"><UploadCloud size={26} aria-hidden="true" /></span>
        <strong>{busyText ?? (dragging ? "Release to upload" : "Drop an Excel or CSV file here")}</strong>
        <span>or click to browse · CSV, TSV, TXT, Excel (.xlsx, .xlsm) or JSON · up to {formatBytes(MAX_UPLOAD_BYTES)}</span>
        <input
          ref={input}
          type="file"
          accept={accept}
          hidden
          onChange={(event) => {
            take(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
      {problem && <p className="qu-drop__error" role="alert">{problem}</p>}
    </div>
  );
}
