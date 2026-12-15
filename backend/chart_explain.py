"""Explanations for every chart, and charts chosen from confirmed column meanings.

Two jobs, both deterministic (no LLM):

1. ``apply_mapping`` adjusts the column roles that ``auto_insights.profile_columns``
   guessed from values, using the dataset's **confirmed** semantic mapping
   (``backend.semantic_mapping``). A column a person confirmed as revenue is
   a measure; one confirmed as an identifier or e-mail is never charted; a
   confirmed technology or country column is a group-by column. ``metric_of``
   picks the main measure from the confirmed meanings first.

2. ``explain`` adds one uniform explanation to a chart or insight card. It
   always has the same twelve parts, so every chart in Insights and the
   Analytics lab can be read the same way:

       question, chart, how_to_read, finding, numbers, columns (with meanings),
       records (used / left out), scope, method, caveats, why_it_matters,
       action, next_question

   plus ``studio``: the Insights Studio four steps (observation, evidence,
   implication, next question).

Every count here is made on the records the chart was computed from.
"""

from backend.guardrails import is_pii_field

# Semantic meanings that are never charted (identifiers and contact details).
NEVER_CHART = {"record_id", "email", "phone", "person_name", "website", "address", "postal_code"}
PERSONAL = {"email", "phone", "person_name"}
GROUP_BY = {"country", "city", "state", "region", "industry", "category", "technology", "deployment_type",
            "dimension", "job_title"}
MEASURES = {"employee_count", "size_count", "revenue", "spend", "assets", "profit", "financial_amount",
            "growth_rate", "percentage", "rating", "review_count", "measure"}
# Main measure, most business-relevant first.
METRIC_ORDER = ("revenue", "spend", "profit", "financial_amount", "assets", "employee_count", "size_count",
                "review_count", "rating", "growth_rate", "percentage", "measure")
MAX_GROUPS = 200

CHART_NAMES = {
    "donut": "Donut chart", "gauge": "Gauge", "bars": "Bar chart", "columns": "Column chart",
    "box": "Box plot", "ranges": "Range chart", "trend": "Line chart over time", "heatmap": "Heatmap",
    "pareto": "Pareto chart", "scatter": "Scatter plot",
}
HOW_TO_READ = {
    "donut": "Each slice is one group; its share of the ring is its share of the total.",
    "gauge": "The arc shows one ratio from 0% to 100%; the bars under it show the same ratio per column.",
    "bars": "Each bar is one group; longer bars mean a larger value. Groups are sorted from largest down.",
    "columns": "Each column is one range or group; taller columns hold more records.",
    "box": "The box spans the middle half of the values, the line inside is the median, and the whiskers "
           "reach the lowest and highest typical values.",
    "ranges": "Each line runs from a measure's lowest to its highest value; the mark is the median.",
    "trend": "Time runs left to right; the line shows the value in each period.",
    "heatmap": "Rows and columns are two groupings; darker cells hold more records.",
    "pareto": "Bars are groups from largest to smallest; the line is the running share of the total, "
              "so you can see how few groups make up most of it.",
    "scatter": "Each dot is one record placed by two measures; dots along a rising line mean the two "
               "rise together.",
}


def _label_of(semantic):
    from backend.semantic_mapping import label_of

    return label_of(semantic)


def mapping_columns(mapping):
    """{field: {"semantic", "meaning", "status"}} from a stored mapping document (or {})."""

    out = {}
    for column in (mapping or {}).get("columns") or []:
        field = column.get("field")
        semantic = column.get("semantic")
        if not field or not semantic:
            continue
        out[field] = {"semantic": semantic, "meaning": _label_of(semantic),
                      "status": column.get("status") or (mapping or {}).get("status")}
    return out


def apply_mapping(columns, mapping):
    """Column roles corrected by the confirmed meanings. Returns a new dict; ``columns`` is unchanged.

    Only a ``confirmed`` mapping changes roles; a suggestion that nobody
    checked is shown as a meaning but never overrides what the values say.
    """

    if not mapping or mapping.get("status") != "confirmed":
        return columns
    meanings = mapping_columns(mapping)
    out = {}
    for name, info in columns.items():
        info = dict(info)
        semantic = (meanings.get(name) or {}).get("semantic")
        role = info.get("role")
        if role == "pii" or is_pii_field(name):
            out[name] = info
            continue
        if semantic in PERSONAL:
            info["role"] = "pii"
        elif semantic in NEVER_CHART:
            info["role"] = "id"
        elif semantic in MEASURES and role in ("numeric", "flag", "id"):
            # A confirmed measure (employee counts 1..n can look like an id).
            info["role"] = "numeric" if info.get("distinct", 0) > 2 else role
        elif semantic in GROUP_BY and role in ("text", "category", "id") and 2 <= info.get("distinct", 0) <= MAX_GROUPS:
            info["role"] = "category"
        elif semantic == "flag" and info.get("distinct", 0) <= 2:
            info["role"] = "flag"
        if semantic:
            info["semantic"] = semantic
        out[name] = info
    return out


def metric_of(columns, mapping, fallback=None):
    """The main measure: the first confirmed business measure, else ``fallback``."""

    if mapping and mapping.get("status") == "confirmed":
        meanings = mapping_columns(mapping)
        numeric = [c for c, info in columns.items() if info.get("role") == "numeric"]
        for semantic in METRIC_ORDER:
            for col in numeric:
                if (meanings.get(col) or {}).get("semantic") == semantic:
                    return col
    return fallback


def _records(docs, cols):
    """(used, left out): records with a value in every charted column."""

    cols = [c for c in cols if c and c != "all columns"]
    if not docs or not cols:
        return len(docs), 0
    used = sum(1 for d in docs if all(d.get(c) not in (None, "") for c in cols))
    return used, len(docs) - used


def _field_names(columns, docs):
    """Stored field names for a card's columns (some cards list display names such as "Deal value")."""

    from backend.auto_insights import _pretty

    keys = {k for d in docs[:200] for k in d}
    pretty = {_pretty(k): k for k in keys}
    out = []
    for col in columns:
        col = str(col)
        field = col if col in keys else pretty.get(col, col)
        if not is_pii_field(field) and field not in out:
            out.append(field)
    return out


def explain(card, docs, mapping=None, total=None, sampled=False, version=None, dataset=None):
    """The twelve-part explanation and the four Insights Studio steps for one card.

    ``card`` is a data_views view or an auto_insights insight; both carry a
    title, finding, numbers, method and columns (insights keep the last two in
    ``evidence``).
    """

    evidence = card.get("evidence") or {}
    columns = _field_names(card.get("columns") or evidence.get("columns") or [], docs)
    method = card.get("method") or evidence.get("method") or ""
    why = card.get("why") or card.get("why_it_matters") or ""
    chart = card.get("chart") or {}
    chart_type = chart.get("type")
    meanings = mapping_columns(mapping)
    used, left_out = _records(docs, columns)
    n = len(docs)
    total = n if total is None else total
    scope = (f"A random sample of {n:,} of {total:,} records; no filters." if sampled
             else f"All {n:,} records; no filters.")
    records = {"analysed": n, "used": used, "left_out": left_out, "total": total, "sampled": bool(sampled),
               "note": (f"{left_out:,} record(s) have no value in a charted column and are left out."
                        if left_out else "Every analysed record has a value in the charted columns.")}
    column_rows = []
    for col in columns[:8]:
        meaning = meanings.get(col)
        column_rows.append({
            "column": col,
            "meaning": meaning["meaning"] if meaning else None,
            "status": (meaning or {}).get("status") or "not mapped",
        })
    next_question = card.get("ask") or None
    caveats = [card.get("limitations") or ""]
    unconfirmed = [r["column"] for r in column_rows if r["status"] not in ("confirmed",)]
    if column_rows and unconfirmed:
        caveats.append(f"Column meaning not confirmed by a person: {', '.join(unconfirmed[:4])}.")
    explanation = {
        "question": card.get("title") or "",
        "chart": CHART_NAMES.get(chart_type) if chart_type else None,
        "how_to_read": HOW_TO_READ.get(chart_type) if chart_type else None,
        "finding": card.get("finding") or "",
        "numbers": card.get("numbers") or [],
        "columns": column_rows,
        "records": records,
        "scope": scope,
        "method": method,
        "caveats": [c.strip() for c in caveats if c and c.strip()],
        "why_it_matters": why,
        "action": card.get("recommendation") or "",
        "next_question": next_question,
        "source": {"dataset": dataset, "version": version,
                   "mapping": ({"version": mapping.get("mapping_version"), "status": mapping.get("status")}
                               if mapping else None)},
    }
    studio = {
        "observation": explanation["finding"],
        "evidence": {"numbers": explanation["numbers"], "records": used, "method": method},
        "implication": why,
        "next_question": next_question or explanation["action"],
    }
    return {**card, "explanation": explanation, "studio": studio}


def mapping_for(collection):
    """The newest mapping of a dataset (confirmed first), or None. Never raises."""

    try:
        from backend import semantic_mapping

        return semantic_mapping.confirmed(collection) or semantic_mapping.latest(collection)
    except Exception:  # noqa: BLE001 - explanations still work without the mapping store
        return None


def dataset_version(collection):
    try:
        from backend.db import db

        doc = db["app_datasets"].find_one({"name": collection}, {"version": 1})
        return (doc or {}).get("version")
    except Exception:  # noqa: BLE001
        return None


SOURCE_SAMPLE = 20


def chart_source(collection, columns):
    """Real records behind a chart: how many have every charted column, and the first few with their file rows.

    Only the charted columns are returned; personal-data columns are never
    read. For uploaded datasets each record carries its original file row.
    """

    from backend import data_catalog
    from backend.config import settings
    from backend.db import db, read_db
    from backend.guardrails import redact_pii

    keys = [c for c in dict.fromkeys(str(c) for c in columns or []) if c and c != "all columns"
            and not is_pii_field(c) and not c.startswith("$")][:8]
    filters = {"$and": [{c: {"$nin": [None, ""]}} for c in keys]} if keys else {}
    coll = read_db[collection]
    total = coll.estimated_document_count()
    matching = coll.count_documents(filters, maxTimeMS=settings.mongo_max_time_ms) if keys else total
    projection = {c: 1 for c in keys} if keys else None
    docs = list(coll.find(filters, projection, limit=SOURCE_SAMPLE, max_time_ms=settings.mongo_max_time_ms))
    meta = db["app_datasets"].find_one({"name": collection}, {"filename": 1, "sheet": 1, "row_kind": 1}) or {}
    refs = data_catalog.source_row_refs(collection, [d["_id"] for d in docs]) if meta else {}
    rows = []
    for doc in redact_pii([dict(d) for d in docs]):
        ref = refs.get(doc.get("_id")) or {}
        values = {k: v for k, v in doc.items() if k != "_id" and not is_pii_field(k)}
        rows.append({"file_row": ref.get("row"), "sheet": ref.get("sheet"), "values": values})
    return {
        "dataset": collection, "columns": keys, "total_records": total, "matching_records": matching,
        "left_out": max(0, total - matching), "shown": len(rows), "rows": rows,
        "filename": meta.get("filename"), "row_kind": meta.get("row_kind") or "row",
        "note": ("Records with a value in every charted column, as stored. File row numbers point at the "
                 "uploaded file." if meta else "Built-in collection: there is no source file, so no file rows."),
    }
