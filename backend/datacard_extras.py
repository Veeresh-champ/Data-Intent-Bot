"""Datacard extras (Phase 4): KPIs, relationships and related datasets for one card.

    GET /api/catalog/{name}/card -> {kpis, relationships, related}

* **KPIs** are counted from the records: records, completeness, the main
  measure's total and average (picked from the column meanings), distinct
  companies and countries when those meanings exist.
* **Relationships** are the mapping's own hints (candidate keys, repeated
  companies); no join is assumed.
* **Related datasets** are other datasets *this user may read* that share a
  meaning with this one. For linking meanings (company, website, record id)
  the overlap of actual values is counted, so "related" is backed by data;
  shared dimensions (country, industry, technology) are listed as weaker links.
  Each key link also says how much of each side matches (coverage) and its
  cardinality (one-to-one, one-to-many, many-to-many), counted from the values.
  Nothing is joined automatically: a link is a fact to check, and combining two
  datasets on a many-to-many key would multiply rows.

Loaded lazily when a card's "Related & KPIs" panel is opened, with
``max_time_ms`` on every query.
"""

from fastapi import APIRouter, Depends

from backend import permissions
from backend.db import read_db

router = APIRouter(prefix="/api/catalog", tags=["catalog"])

LINK_KEYS = ("company_name", "website", "record_id")
SHARED_DIMENSIONS = ("country", "industry", "technology", "region", "category")
MEASURE_ORDER = ("revenue", "spend", "profit", "financial_amount", "assets", "employee_count", "size_count")
SAMPLE = 5000
MAX_MS = 3000
MAX_RELATED = 8


def _fields_by_semantic(mapping):
    out = {}
    for column in (mapping or {}).get("columns") or []:
        if column.get("field") and column.get("semantic"):
            out.setdefault(column["semantic"], []).append(column)
    return out


def _values(name, field):
    pipeline = [{"$match": {field: {"$nin": [None, ""]}}}, {"$limit": SAMPLE}, {"$group": {"_id": f"${field}"}}]
    return {str(v["_id"]).strip().lower() for v in read_db[name].aggregate(pipeline, maxTimeMS=MAX_MS)
            if v.get("_id") not in (None, "")}


def _key_profile(name, field):
    """Distinct normalised values of a key column and whether any value repeats."""

    pipeline = [{"$match": {field: {"$nin": [None, ""]}}}, {"$limit": SAMPLE},
                {"$group": {"_id": f"${field}", "n": {"$sum": 1}}}]
    counts = {}
    for row in read_db[name].aggregate(pipeline, maxTimeMS=MAX_MS):
        if row.get("_id") in (None, ""):
            continue
        key = str(row["_id"]).strip().lower()
        counts[key] = counts.get(key, 0) + row["n"]
    return set(counts), any(n > 1 for n in counts.values())


def _cardinality(mine_repeats, theirs_repeats):
    return {(False, False): "one-to-one", (False, True): "one-to-many",
            (True, False): "many-to-one", (True, True): "many-to-many"}[(mine_repeats, theirs_repeats)]


def link_note(meaning, cardinality):
    if cardinality == "many-to-many":
        return (f"{meaning} repeats in both datasets: combining them on it would multiply rows. "
                "Ask about each dataset separately, or aggregate one side first.")
    if cardinality == "one-to-one":
        return f"Each {meaning.lower()} appears once on both sides."
    return f"One side lists each {meaning.lower()} once, the other repeats it ({cardinality})."


def kpis(name, mapping):
    from backend.semantic_mapping import label_of

    coll = read_db[name]
    out = [{"id": "records", "label": "Records", "value": coll.estimated_document_count(), "format": "number"}]
    by = _fields_by_semantic(mapping)
    measure = next((c for s in MEASURE_ORDER for c in by.get(s, []) if c.get("data_type") in ("int", "float")), None)
    if measure:
        field = measure["field"]
        agg = list(coll.aggregate([{"$match": {field: {"$type": "number"}}},
                                   {"$group": {"_id": None, "total": {"$sum": f"${field}"}, "avg": {"$avg": f"${field}"},
                                               "n": {"$sum": 1}}}], maxTimeMS=MAX_MS))
        if agg and agg[0]["n"]:
            meaning = label_of(measure["semantic"])
            out.append({"id": "measure_total", "label": f"Total {meaning.lower()}", "value": agg[0]["total"],
                        "format": "number", "field": field})
            out.append({"id": "measure_avg", "label": f"Average {meaning.lower()}", "value": agg[0]["avg"],
                        "format": "number", "field": field})
    for semantic, label in (("company_name", "Companies"), ("country", "Countries"), ("technology", "Technologies")):
        column = next(iter(by.get(semantic, [])), None)
        if column:
            out.append({"id": semantic, "label": label, "value": len(_values(name, column["field"])),
                        "format": "number", "field": column["field"],
                        "note": f"distinct values in the first {SAMPLE:,} filled records"})
    return out


def related(name, mapping, readable):
    from backend.semantic_mapping import label_of, latest

    mine = _fields_by_semantic(mapping)
    found = []
    for other in sorted(readable):
        if other == name:
            continue
        other_map = latest(other)
        if not other_map:
            continue
        theirs = _fields_by_semantic(other_map)
        links = []
        for semantic in LINK_KEYS:
            if semantic in mine and semantic in theirs:
                a, b = mine[semantic][0]["field"], theirs[semantic][0]["field"]
                try:
                    (left, left_repeats), (right, right_repeats) = _key_profile(name, a), _key_profile(other, b)
                except Exception:  # noqa: BLE001 - a slow or missing collection is skipped
                    continue
                shared = len(left & right)
                if shared:
                    cardinality = _cardinality(left_repeats, right_repeats)
                    links.append({"meaning": label_of(semantic), "fields": [a, b], "shared_values": shared,
                                  "kind": "shared key",
                                  "coverage": {"this": round(shared / len(left), 3), "other": round(shared / len(right), 3)},
                                  "cardinality": cardinality, "joined": False,
                                  "note": link_note(label_of(semantic), cardinality)})
        dims = [label_of(s) for s in SHARED_DIMENSIONS if s in mine and s in theirs]
        if links or dims:
            found.append({"dataset": other, "label": (other_map.get("label") or other.replace("_", " ").title()),
                          "links": links, "shared_dimensions": dims,
                          "strength": "strong" if links else "weak"})
    found.sort(key=lambda r: (r["strength"] != "strong", -sum(l["shared_values"] for l in r["links"])))
    return found[:MAX_RELATED]


@router.get("/{name}/card")
def card_extras(name: str, user=Depends(permissions.require("datasets:read", session_only=True))):
    from backend import projects as project_store
    from backend.semantic_mapping import _check_read, confirmed, latest

    _check_read(name, user)
    mapping = confirmed(name) or latest(name)
    readable = set(project_store.allowed_collections(user))
    return {
        "name": name,
        "mapping": ({"version": mapping.get("mapping_version"), "status": mapping.get("status")} if mapping else None),
        "kpis": kpis(name, mapping),
        "relationships": (mapping or {}).get("relationships") or {"candidate_keys": [], "repeated_entities": []},
        "related": related(name, mapping, readable),
    }
