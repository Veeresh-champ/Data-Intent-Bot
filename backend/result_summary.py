"""KPI cards and follow-up suggestions for a database answer.

Both are computed from the verified MongoDB rows of the answer, with no model
call, so every number on a card is a real value from the result and every
suggestion names a field that exists in it. The chat sends them with the
``query_mongodb`` tool result (backend/chat_service.py), and the result card
(openui_test/src/components/query-results.tsx) renders them.
"""

from __future__ import annotations

import re

from backend.agent_api import _NOT_METRIC, _label, _measure_rank

# Rows sent with the answer for the results table (sorting, search, pages).
# The full result can be larger; the card says so and links to the Data explorer.
TABLE_ROWS = 100
MAX_KPIS = 4
MAX_FOLLOW_UPS = 6

_COMPANY = re.compile(r"(^|_)(company|company_name|companyname|organization|organisation|employer|account_name|firm)($|_)",
                      re.I)
_EMPLOYEES = re.compile(r"employee|headcount|staff_count|workforce", re.I)
_CATEGORY = re.compile(r"country|industry|category|type|department|segment|region|state|city|sector|seniority|status",
                       re.I)
# A column that already holds a mean or a ratio: adding it up would be wrong.
_NOT_ADDITIVE = re.compile(r"(^|_)(avg|average|mean|median|rate|ratio|pct|percent|percentage|share|score)($|_)", re.I)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _columns(rows):
    seen = {}
    for row in rows[:200]:
        if not isinstance(row, dict):
            continue
        for key, value in row.items():
            if key not in seen and value not in (None, ""):
                seen[key] = value
    return seen


def _numeric_columns(rows):
    """Columns whose filled values are all numbers, best business measure first."""

    out = []
    for key in _columns(rows):
        values = [row.get(key) for row in rows if isinstance(row, dict) and row.get(key) not in (None, "")]
        if values and all(_is_number(v) for v in values) and not _NOT_METRIC.search(key) and key != "_id":
            out.append(key)
    out.sort(key=_measure_rank)
    return out


def _text_columns(rows):
    out = []
    for key, sample in _columns(rows).items():
        if isinstance(sample, str) and key != "_id":
            out.append(key)
    return out


def _grouped(query):
    if not isinstance(query, dict) or query.get("operation") != "aggregate":
        return False
    return any(isinstance(stage, dict) and "$group" in stage for stage in query.get("pipeline") or [])


def _round(value):
    if isinstance(value, float):
        return round(value, 2)
    return value


def _dataset_rows(source):
    total = 0
    for dataset in (source or {}).get("datasets") or []:
        rows = dataset.get("rows") if isinstance(dataset, dict) else None
        if not _is_number(rows):
            return None
        total += rows
    return total or None


def _summary_meta(query):
    """The stored metadata of the summary (pre-aggregated) dataset this query reads, or None."""

    try:
        from backend import provenance
        from backend.db import db

        names = provenance.datasets_in(query) if isinstance(query, dict) else []
        if len(names) != 1:
            return None
        meta = db["app_datasets"].find_one({"name": names[0]}, {"name": 1, "label": 1, "shape": 1, "tables": 1,
                                                                 "columns": 1})
    except Exception:  # noqa: BLE001 - without metadata the generic cards and suggestions apply
        return None
    return meta if meta and (meta.get("shape") or {}).get("kind") == "summary" else None


def _label_of(row, shape):
    for key in ("name", shape.get("dimension"), "_id"):
        if key and isinstance(row.get(key), (str, int, float)) and row.get(key) != "":
            return row[key]
    return None


def kpis(query, rows, truncated=False, source=None):
    """Up to four cards: real values from the answer's rows (and its dataset size)."""

    rows = [row for row in (rows or []) if isinstance(row, dict)]
    operation = (query or {}).get("operation") if isinstance(query, dict) else None
    partial = f"in the first {len(rows):,} rows" if truncated else None
    cards = []

    if operation == "count" and len(rows) == 1 and _is_number(rows[0].get("count")):
        cards.append({"id": "count", "label": "Matching records", "value": rows[0]["count"]})
    elif _grouped(query):
        cards.append({"id": "groups", "label": "Groups", "value": len(rows),
                      "note": "limit reached" if truncated else None})
    else:
        cards.append({"id": "rows", "label": "Matching records", "value": len(rows),
                      "note": "limit reached" if truncated else None})

    total = _dataset_rows(source)
    if total is not None:
        cards.append({"id": "dataset", "label": "Records in dataset", "value": total})

    if operation == "count":
        return cards[:MAX_KPIS]

    numbers = _numeric_columns(rows)
    if _grouped(query):
        # One row per group: show the largest group for the main measure.
        if numbers:
            metric = numbers[0]
            best = max(rows, key=lambda row: row.get(metric) if _is_number(row.get(metric)) else float("-inf"))
            name = best.get("_id")
            cards.append({"id": f"top:{metric}", "label": f"Highest {_label(metric)}", "value": _round(best.get(metric)),
                          "note": f"for {name}" if isinstance(name, (str, int, float)) and name != "" else None})
        return [card for card in cards if card.get("value") is not None][:MAX_KPIS]

    company = next((key for key in _text_columns(rows) if _COMPANY.search(key)), None)
    if company:
        distinct = {str(row[company]).strip().lower() for row in rows if row.get(company) not in (None, "")}
        cards.append({"id": f"distinct:{company}", "label": "Companies", "value": len(distinct), "note": partial})

    employees = next((key for key in numbers if _EMPLOYEES.search(key) and not _NOT_ADDITIVE.search(key)), None)
    if employees:
        cards.append({"id": f"sum:{employees}", "label": "Employees",
                      "value": sum(row[employees] for row in rows if _is_number(row.get(employees))),
                      "note": partial})

    measure = next((key for key in numbers if key != employees), None)
    summary = _summary_meta(query) if measure else None
    if summary:
        # Rows of a summary table are counts that can overlap (one company uses several products):
        # an average or a sum of them is not a number of companies. Show the largest row instead.
        best = max(rows, key=lambda row: row.get(measure) if _is_number(row.get(measure)) else float("-inf"))
        label = _label_of(best, summary.get("shape") or {})
        cards[0]["label"] = "Matching summary rows"
        cards.append({"id": f"top:{measure}", "label": f"Highest {_label(measure)}", "value": _round(best.get(measure)),
                      "note": f"for {label}" if label is not None else None})
        return cards[:MAX_KPIS]
    if measure:
        values = [row[measure] for row in rows if _is_number(row.get(measure))]
        cards.append({"id": f"avg:{measure}", "label": f"Average {_label(measure)}",
                      "value": round(sum(values) / len(values), 2), "note": partial or f"over {len(values):,} rows"})
    return cards[:MAX_KPIS]


def follow_ups(query, rows, truncated=False):
    """Next questions about the same data, built only from fields in the rows."""

    rows = [row for row in (rows or []) if isinstance(row, dict)]
    if not rows or not isinstance(query, dict):
        return []
    summary = _summary_meta(query)
    if summary and (summary.get("shape") or {}).get("partition") == "type":
        return _summary_follow_ups(summary, rows)
    collection = query.get("collection")
    counts_only = bool(summary)  # summary rows are counts: an average of them is not a meaningful question
    where = f" in {collection}" if isinstance(collection, str) and collection else ""
    grouped = _grouped(query)
    numbers = _numeric_columns(rows)
    category = None if grouped else next((key for key in _text_columns(rows) if _CATEGORY.search(key)), None)
    metric = numbers[0] if numbers else None
    out = []

    if truncated or (query.get("operation") == "find" and len(rows) >= 10):
        out.append({"kind": "ask", "label": "Show more records",
                    "question": f"Show more records with the same filters{where}."})
    if category:
        out.append({"kind": "ask", "label": f"Group by {_label(category)}",
                    "question": f"How many of these records{where} are there per {_label(category)}?"})
    if metric and not grouped:
        out.append({"kind": "ask", "label": f"Top five by {_label(metric)}",
                    "question": f"Which 5 records{where} with the same filters have the highest {_label(metric)}?"})
        if not counts_only:
            out.append({"kind": "ask", "label": f"Average {_label(metric)}",
                        "question": (f"What is the average {_label(metric)} per {_label(category)} for these "
                                     f"records{where}?" if category else
                                     f"What is the average {_label(metric)} for these records{where}?")})
    if category:
        measure = _label(metric) if metric else "the number of records"
        out.append({"kind": "ask", "label": "Generate a chart",
                    "question": f"Show a chart of {measure} by {_label(category)} for these records{where}."})
    out.append({"kind": "export", "label": "Export results"})
    return out[:MAX_FOLLOW_UPS]


def _summary_follow_ups(meta, rows):
    """Next questions for a file of separate count tables (Type | Name | counts).

    Only questions the file can answer: rankings within one table, the
    file's other tables on their own, and a comparison of named rows. No
    'average per type' or cross-table questions (they would combine tables).
    """

    shape = meta.get("shape") or {}
    originals = {c.get("name"): c.get("original") or c.get("name") for c in meta.get("columns") or []}
    measures = [m for m in shape.get("measures") or [] if m not in ("type", "name")]
    measure = str(originals.get(measures[0], measures[0])).lower() if measures else "count"
    label = meta.get("label") or meta.get("name")
    kinds = [r.get("type") for r in rows if isinstance(r.get("type"), str)]
    kind = max(set(kinds), key=kinds.count) if kinds else None
    names = [r.get("name") for r in rows if isinstance(r.get("name"), str) and (not kind or r.get("type") == kind)]
    out = []
    if kind:
        out.append({"kind": "ask", "label": f"Top 10 {kind}",
                    "question": f"Which 10 {kind} values have the most {measure} in {label}?"})
    if len(names) == 1 and kind:
        out.append({"kind": "ask", "label": f"Compare {names[0]}",
                    "question": f"Compare {names[0]} with the 5 largest {kind} values by {measure} in {label}."})
    elif len(names) > 1:
        out.append({"kind": "ask", "label": "Chart these rows",
                    "question": f"Show a bar chart of {measure} for {', '.join(names[:6])} in {label}."})
    for other in [t.get("type") for t in meta.get("tables") or [] if t.get("type") and t.get("type") != kind][:2]:
        out.append({"kind": "ask", "label": f"{other} breakdown",
                    "question": f"Show the {other} breakdown of {measure} in {label}."})
    out.append({"kind": "export", "label": "Export results"})
    return out[:MAX_FOLLOW_UPS]
