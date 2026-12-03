"""Source traceability for internal data answers.

For every executed query this records which approved datasets were read
(name, label, version, file, worksheet, who imported it and when), the
columns and filters used, and a plain statement of the calculation. The
result is attached to the ``query_mongodb`` tool result so the query
inspector can show it, and each part is labelled with its trust level:

* ``verified``  - read from approved internal data by a validated query
* ``external``  - published web information (web research lane)
* ``ai``        - wording written by the language model
"""

from backend.db import db

TRUST_LABELS = {
    "verified": "Verified internal data",
    "external": "External published information",
    "ai": "AI-written explanation",
}

_OPS = {
    "$sum": "sum", "$avg": "average", "$min": "minimum", "$max": "maximum", "$count": "count",
    "$first": "first value", "$last": "last value", "$addToSet": "distinct values", "$push": "list",
    "$stdDevPop": "standard deviation", "$stdDevSamp": "standard deviation", "$median": "median",
}


def datasets_in(query):
    """Every collection a validated query reads, main collection first."""

    if not isinstance(query, dict):
        return []
    names = []
    if isinstance(query.get("collection"), str):
        names.append(query["collection"])
    for stage in query.get("pipeline") or []:
        if not isinstance(stage, dict):
            continue
        lookup = stage.get("$lookup")
        if isinstance(lookup, dict) and isinstance(lookup.get("from"), str):
            names.append(lookup["from"])
        union = stage.get("$unionWith")
        if isinstance(union, str):
            names.append(union)
        elif isinstance(union, dict) and isinstance(union.get("coll"), str):
            names.append(union["coll"])
    seen = []
    for name in names:
        if name not in seen:
            seen.append(name)
    return seen


def _fields_in(value, out):
    if isinstance(value, str) and value.startswith("$") and not value.startswith("$$"):
        out.add(value[1:].split(".")[0])
    elif isinstance(value, dict):
        for key, inner in value.items():
            if not key.startswith("$"):
                out.add(key.split(".")[0])
            _fields_in(inner, out)
    elif isinstance(value, list):
        for inner in value:
            _fields_in(inner, out)


def columns_used(query):
    out = set()
    if not isinstance(query, dict):
        return []
    for key in ("filters", "filter", "query"):
        _fields_in(query.get(key), out)
    for key in ("field", "fields", "sort", "projection"):
        value = query.get(key)
        if isinstance(value, str):
            out.add(value.split(".")[0])
        elif isinstance(value, list):
            out.update(str(v).split(".")[0] for v in value)
        elif isinstance(value, dict):
            out.update(str(k).split(".")[0] for k in value)
    for stage in query.get("pipeline") or []:
        if isinstance(stage, dict):
            for op, body in stage.items():
                if op in {"$lookup", "$unionWith", "$limit", "$skip", "$count"}:
                    continue
                if op == "$group" and isinstance(body, dict):
                    _fields_in(body.get("_id"), out)
                    for name, acc in body.items():
                        if name != "_id":
                            _fields_in(acc, out)
                else:
                    _fields_in(body, out)
    # Names the pipeline itself creates ($group outputs, $addFields, $project
    # expressions, $lookup "as") are results, not source columns.
    created = set()
    for stage in query.get("pipeline") or []:
        if not isinstance(stage, dict):
            continue
        if isinstance(stage.get("$group"), dict):
            created.update(k for k in stage["$group"] if k != "_id")
        for op in ("$addFields", "$set"):
            if isinstance(stage.get(op), dict):
                created.update(stage[op])
        if isinstance(stage.get("$project"), dict):
            created.update(k for k, v in stage["$project"].items() if not isinstance(v, (bool, int)))
        if isinstance(stage.get("$lookup"), dict) and stage["$lookup"].get("as"):
            created.add(stage["$lookup"]["as"])
        if isinstance(stage.get("$count"), str):
            created.add(stage["$count"])
    out -= created
    out.discard("_id")
    return sorted(c for c in out if c)


def filters_applied(query):
    if not isinstance(query, dict):
        return []
    found = []
    for key in ("filters", "filter", "query"):
        if isinstance(query.get(key), dict) and query[key]:
            found.append(query[key])
    for stage in query.get("pipeline") or []:
        if isinstance(stage, dict) and isinstance(stage.get("$match"), dict) and stage["$match"]:
            found.append(stage["$match"])
    return found


def calculation(query):
    """One plain sentence describing the computation (for the inspector)."""

    if not isinstance(query, dict):
        return ""
    op = query.get("operation") or "find"
    coll = query.get("collection") or "the dataset"
    if op == "count":
        return f"Counted the matching records in {coll}."
    if op == "distinct":
        return f"Listed the distinct values of {query.get('field')} in {coll}."
    parts = []
    for stage in query.get("pipeline") or []:
        if not isinstance(stage, dict):
            continue
        if "$match" in stage:
            parts.append("filtered the records")
        if isinstance(stage.get("$group"), dict):
            group = stage["$group"]
            key = group.get("_id")
            by = (key[1:] if isinstance(key, str) and key.startswith("$")
                  else ", ".join(v[1:] for v in key.values() if isinstance(v, str) and v.startswith("$"))
                  if isinstance(key, dict) else "all records")
            aggs = []
            for name, acc in group.items():
                if name == "_id" or not isinstance(acc, dict):
                    continue
                for fn, arg in acc.items():
                    label = _OPS.get(fn, fn.strip("$"))
                    if fn == "$sum" and arg == 1:
                        aggs.append(f"count ({name})")
                    else:
                        aggs.append(f"{label} of {arg[1:] if isinstance(arg, str) and arg.startswith('$') else arg} ({name})")
            parts.append(f"grouped by {by or 'all records'} computing {', '.join(aggs) or 'groups'}")
        if "$sort" in stage:
            parts.append("sorted the result")
        if "$limit" in stage:
            parts.append(f"kept the first {stage['$limit']}")
        if "$lookup" in stage:
            parts.append(f"joined {stage['$lookup'].get('from')}")
        if "$unionWith" in stage:
            parts.append("combined another dataset")
    if not parts:
        return f"Read records from {coll}."
    sentence = f"From {coll}: " + "; ".join(parts) + "."
    return sentence[0].upper() + sentence[1:]


def dataset_record(name):
    """Identity of one dataset: catalog metadata plus live row count."""

    meta = db["app_datasets"].find_one({"name": name}, {"_id": 0, "columns": 0, "quality": 0}) or {}
    try:
        rows = db[name].estimated_document_count()
    except Exception:  # noqa: BLE001
        rows = None
    uploaded = meta.get("uploaded_at")
    return {
        "name": name,
        "label": meta.get("label") or name.replace("_", " ").title(),
        "version": meta.get("version") or (1 if meta else None),
        "source": "upload" if meta else "seeded collection",
        "filename": meta.get("filename"),
        "sheet": meta.get("sheet"),
        "imported_by": meta.get("uploaded_by"),
        "imported_at": uploaded.isoformat() if hasattr(uploaded, "isoformat") else uploaded,
        "content_sha256": (meta.get("content_sha256") or "")[:16] or None,
        "rows": rows,
    }


def build(query, rows_returned=None, truncated=False):
    """Provenance for one executed, validated query."""

    return {
        "trust": "verified",
        "trust_label": TRUST_LABELS["verified"],
        "datasets": [dataset_record(name) for name in datasets_in(query)],
        "columns": columns_used(query),
        "filters": filters_applied(query),
        "calculation": calculation(query),
        "rows_returned": rows_returned,
        "truncated": truncated,
        "note": ("Numbers come from this query's result. The explanation around them is AI-written; "
                 "check that the columns and filters match what you meant."),
    }
