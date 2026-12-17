"use client";

import { useMemo, useState } from "react";
import { useThread } from "@openuidev/react-ui";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Download,
  Filter,
  Layers,
  ListPlus,
  Search,
  Sigma,
  Sparkles,
  Table2,
  Trophy,
  Users,
} from "lucide-react";

import { applyColumnFilters } from "@/lib/column-filter";
import { csvCell } from "@/lib/csv";

/**
 * The result workspace under a database answer: KPI stat cards, follow-up
 * suggestions and a sortable, searchable results table. Everything shown here
 * comes from the verified query result (backend/result_summary.py): no
 * number or field name is made up in the browser.
 *
 * Styled after the 21st.dev "KPI Stat Card", "Suggestions" and Origin UI
 * "Table" components, rebuilt in this app's own CSS (app/results.css).
 */

export type KpiCard = { id: string; label: string; value: number | string; note?: string | null };
export type FollowUp = { kind: "ask"; label: string; question: string } | { kind: "export"; label: string };
type Row = Record<string, unknown>;

const PAGE_SIZES = [10, 25, 50];

function formatValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "number") {
    return Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function compactNumber(value: number | string): string {
  if (typeof value !== "number") return String(value);
  if (Math.abs(value) >= 1_000_000) {
    return value.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 });
  }
  return formatValue(value);
}

function kpiIcon(id: string) {
  if (id.startsWith("distinct:")) return <Layers size={15} aria-hidden="true" />;
  if (id.startsWith("sum:")) return <Users size={15} aria-hidden="true" />;
  if (id.startsWith("avg:")) return <Sigma size={15} aria-hidden="true" />;
  if (id.startsWith("top:")) return <Trophy size={15} aria-hidden="true" />;
  if (id === "dataset") return <Table2 size={15} aria-hidden="true" />;
  return <BarChart3 size={15} aria-hidden="true" />;
}

/** KPI stat cards: label, the real value (full value in the tooltip), and its context. */
export function KpiStatCards({ cards }: { cards: KpiCard[] }) {
  if (!cards.length) return null;
  return (
    <ul className="qr-kpis" aria-label="Key figures from this result">
      {cards.map((card) => (
        <li key={card.id} className="qr-kpi">
          <span className="qr-kpi__label">
            {kpiIcon(card.id)}
            {card.label}
          </span>
          <strong className="qr-kpi__value" title={formatValue(card.value)}>{compactNumber(card.value)}</strong>
          {card.note && <span className="qr-kpi__note">{card.note}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Follow-up chips. Questions go through the chat's own send (same thread, same /api/chat). */
export function FollowUpSuggestions({ items, onExport, exportNote }: {
  items: FollowUp[];
  onExport?: () => void;
  /** Set when the chat holds only part of the result: says which rows the download has. */
  exportNote?: string;
}) {
  const processMessage = useThread((s) => s.processMessage);
  const isRunning = useThread((s) => s.isRunning);
  const visible = items.filter((item) => item.kind === "ask" || onExport);
  if (!visible.length) return null;
  return (
    <div className="qr-suggestions" role="group" aria-label="Suggested next steps">
      <span className="qr-suggestions__title"><Sparkles size={13} aria-hidden="true" /> Next</span>
      {visible.map((item) => (
        <button
          key={item.label}
          type="button"
          className="qr-suggestion"
          disabled={item.kind === "ask" && isRunning}
          title={item.kind === "ask" ? item.question : exportNote ?? "Download these rows as CSV"}
          onClick={() => {
            if (item.kind === "export") onExport?.();
            else void processMessage({ role: "user", content: item.question });
          }}
        >
          {item.kind === "export" ? <Download size={13} aria-hidden="true" /> : <ListPlus size={13} aria-hidden="true" />}
          {item.kind === "export" && exportNote ? `${item.label} (shown rows)` : item.label}
        </button>
      ))}
    </div>
  );
}

export function columnsOf(rows: Row[]): string[] {
  const seen: string[] = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!seen.includes(key)) seen.push(key);
  return seen;
}

/** CSV of the given rows (formula-safe cells, lib/csv.ts) as a download. */
export function downloadRowsCsv(rows: Row[], filename: string) {
  const columns = columnsOf(rows);
  const lines = [columns.map(csvCell).join(","), ...rows.map((row) => columns.map((c) => {
    const value = row[c];
    return csvCell(typeof value === "object" && value !== null ? JSON.stringify(value) : (value as string | number | null));
  }).join(","))];
  const blob = new Blob([`﻿${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.replace(/[^\w.-]+/g, "_") || "results.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Sort = { column: string; direction: "asc" | "desc" } | null;

function compare(a: unknown, b: unknown): number {
  if (a == null || a === "") return b == null || b === "" ? 0 : 1;
  if (b == null || b === "") return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return formatValue(a).localeCompare(formatValue(b), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Results table: click a header to sort (ascending, descending, off), search
 * across every cell, page through the rows; wide results scroll sideways with
 * the first column kept in view.
 */
export function ResultsTable({
  rows,
  totalRows,
  truncated,
  filename,
}: {
  rows: Row[];
  totalRows?: number;
  truncated?: boolean;
  filename: string;
}) {
  const columns = useMemo(() => columnsOf(rows), [rows]);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>(null);
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(PAGE_SIZES[0]);
  // Per-column filters: "contains" for text, >100 / <=5 / 10-20 / =42 for numbers.
  const [showFilters, setShowFilters] = useState(false);
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  const activeFilters = Object.values(columnFilters).filter((value) => value.trim()).length;

  const numeric = useMemo(
    () => new Set(columns.filter((c) => rows.some((r) => typeof r[c] === "number") && rows.every((r) => r[c] == null || typeof r[c] === "number"))),
    [columns, rows],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const byColumn = applyColumnFilters(rows, columnFilters, numeric, formatValue);
    const matched = needle
      ? byColumn.filter((row) => columns.some((column) => formatValue(row[column]).toLowerCase().includes(needle)))
      : byColumn;
    if (!sort) return matched;
    const sorted = [...matched].sort((a, b) => compare(a[sort.column], b[sort.column]));
    return sort.direction === "desc" ? sorted.reverse() : sorted;
  }, [rows, columns, query, sort, columnFilters, numeric]);

  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, pages - 1);
  const shown = filtered.slice(current * size, current * size + size);

  if (!rows.length) {
    return <p className="qr-table__empty" role="status">This query returned no rows.</p>;
  }

  const toggleSort = (column: string) => {
    setPage(0);
    setSort((prev) => {
      if (!prev || prev.column !== column) return { column, direction: "asc" };
      if (prev.direction === "asc") return { column, direction: "desc" };
      return null;
    });
  };

  return (
    <div className="qr-table">
      <div className="qr-table__toolbar">
        <label className="qr-table__search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder="Search these rows"
            aria-label="Search the results"
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(0);
            }}
          />
        </label>
        <span className="qr-table__count" role="status">
          {filtered.length === rows.length
            ? `${rows.length.toLocaleString()} row${rows.length === 1 ? "" : "s"}`
            : `${filtered.length.toLocaleString()} of ${rows.length.toLocaleString()} rows`}
          {totalRows !== undefined && totalRows > rows.length ? ` (first ${rows.length} of ${totalRows.toLocaleString()})` : ""}
          {truncated ? " · result limit reached" : ""}
        </span>
        <button
          type="button"
          className="qr-table__export qr-table__filters-toggle"
          aria-pressed={showFilters}
          onClick={() => {
            if (showFilters) setColumnFilters({});
            setShowFilters(!showFilters);
            setPage(0);
          }}
          title={showFilters ? "Hide and clear the column filters" : "Filter each column: text contains, or >100, <=5, 10-20 for numbers"}
        >
          <Filter size={14} aria-hidden="true" /> {activeFilters ? `Filters (${activeFilters})` : "Filter columns"}
        </button>
        <button type="button" className="qr-table__export" onClick={() => downloadRowsCsv(filtered, filename)}>
          <Download size={14} aria-hidden="true" /> CSV
        </button>
      </div>

      <div className="qr-table__scroll" tabIndex={0} aria-label="Results table, scrolls sideways">
        <table>
          <thead>
            <tr>
              {columns.map((column) => {
                const active = sort?.column === column;
                return (
                  <th
                    key={column}
                    scope="col"
                    aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
                    data-numeric={numeric.has(column) || undefined}
                  >
                    <button type="button" onClick={() => toggleSort(column)}>
                      {column}
                      {active ? (sort.direction === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />) : <ArrowUpDown size={12} className="qr-table__sort-idle" />}
                    </button>
                    {showFilters && (
                      <input
                        className="qr-table__column-filter"
                        type="text"
                        value={columnFilters[column] ?? ""}
                        placeholder={numeric.has(column) ? ">100, 10-20" : "contains"}
                        aria-label={`Filter ${column}`}
                        onChange={(event) => {
                          setColumnFilters((prev) => ({ ...prev, [column]: event.target.value }));
                          setPage(0);
                        }}
                      />
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="qr-table__nomatch">
                  {query.trim() ? <>No rows match &ldquo;{query}&rdquo;{activeFilters ? " and the column filters" : ""}.</> : "No rows match the column filters."}
                </td>
              </tr>
            ) : (
              shown.map((row, index) => (
                <tr key={current * size + index}>
                  {columns.map((column) => (
                    <td key={column} data-numeric={numeric.has(column) || undefined} title={formatValue(row[column])}>
                      {formatValue(row[column])}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="qr-table__pager">
        <label>
          Rows per page
          <select
            value={size}
            onChange={(event) => {
              setSize(Number(event.target.value));
              setPage(0);
            }}
          >
            {PAGE_SIZES.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <span>Page {current + 1} of {pages}</span>
        <button type="button" onClick={() => setPage(current - 1)} disabled={current === 0} aria-label="Previous page">
          <ChevronLeft size={15} />
        </button>
        <button type="button" onClick={() => setPage(current + 1)} disabled={current >= pages - 1} aria-label="Next page">
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
