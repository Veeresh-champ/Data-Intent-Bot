"use client";

import { useEffect, useRef, useState } from "react";
import { ImageDown } from "lucide-react";

import { downloadPng, downloadSvg, findChartSvg } from "@/lib/chart-export";

/**
 * "Download image" menu for any chart card: PNG (2x, for slides and docs) or
 * SVG (vector, for print). It finds the chart's SVG inside the nearest card,
 * so it works for every chart type without changes to the chart itself.
 */
export function ChartImageExport({
  title,
  containerSelector = "article, section, .lab-card, .qc-tile",
  className = "qc-icon-button",
  size = 14,
}: {
  title: string;
  containerSelector?: string;
  className?: string;
  size?: number;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!button.current?.parentElement?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const run = async (format: "png" | "svg") => {
    setOpen(false);
    setError("");
    const svg = findChartSvg(button.current?.closest(containerSelector) ?? null);
    if (!svg) {
      setError("This view has no chart image to export.");
      return;
    }
    try {
      if (format === "svg") downloadSvg(svg, title);
      else await downloadPng(svg, title);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Export failed.");
    }
  };

  return (
    <span className="qc-export">
      <button
        ref={button}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        title={error || "Download chart image"}
        aria-label="Download chart image"
        onClick={() => setOpen((v) => !v)}
      >
        <ImageDown size={size} />
      </button>
      {open && (
        <span className="qc-export__menu" role="menu">
          <button type="button" role="menuitem" onClick={() => void run("png")}>PNG image <small>slides & docs</small></button>
          <button type="button" role="menuitem" onClick={() => void run("svg")}>SVG vector <small>print, editable</small></button>
        </span>
      )}
      {error && <span className="qc-export__error" role="alert">{error}</span>}
    </span>
  );
}
