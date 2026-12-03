"""Check a query's filter values against the data before trusting its answer.

The query planner sees only a few sample values per column, so on a dataset
it has never seen it can write ``status = "delivered"`` when the data says
``"Delivered"``. The query then runs, returns 0, and a confident wrong
number reaches the user. A number from the database is not proof that the
right filter was used.

For every plain equality filter on the main collection (``{field: value}``,
``{field: {"$eq": value}}``, ``{field: {"$in": [...]}}``) on string values:

* if the value exists, nothing changes;
* if it matches exactly one real value ignoring case, spacing and
  punctuation, it is corrected and the correction is reported;
* otherwise it is reported as unmatched, with values that do exist, so an
  empty or zero result can be explained instead of stated as fact.

Only the collection the query reads is touched, only through the read-only
connection, never personal-data columns, and with tight time limits. Works
for any dataset: nothing here knows a column name in advance.
"""

import copy
import re

from backend.db import business_collection_names, read_db
from backend.guardrails import is_pii_field

MAX_DISTINCT = 500
MAX_TIME_MS = 3000
RESHAPING = {"$group", "$project", "$replaceRoot", "$sortByCount", "$bucket", "$bucketAuto", "$count",
             "$facet", "$unset", "$unwind", "$lookup", "$unionWith", "$addFields", "$set"}


def _key(value):
    return re.sub(r"[\s_\-.,'\"]+", "", str(value)).lower()


def _exists(collection, field, value):
    return read_db[collection].count_documents({field: value}, limit=1, maxTimeMS=MAX_TIME_MS) > 0


def _values(collection, field):
    rows = read_db[collection].aggregate(
        [{"$match": {field: {"$type": "string"}}}, {"$group": {"_id": f"${field}", "n": {"$sum": 1}}},
         {"$sort": {"n": -1}}, {"$limit": MAX_DISTINCT}],
        maxTimeMS=MAX_TIME_MS,
    )
    return [r["_id"] for r in rows if isinstance(r.get("_id"), str)]


class _Checker:
    def __init__(self, collection):
        self.collection = collection
        self.fixes, self.unmatched = [], []
        self._cache = {}

    def resolve(self, field, value):
        if not isinstance(value, str) or not value.strip() or field.startswith("$") or is_pii_field(field):
            return value
        if _exists(self.collection, field, value):
            return value
        if field not in self._cache:
            self._cache[field] = _values(self.collection, field)
        existing = self._cache[field]
        wanted = _key(value)
        matches = [v for v in existing if _key(v) == wanted]
        if len(matches) == 1:
            self.fixes.append({"field": field, "from": value, "to": matches[0]})
            return matches[0]
        self.unmatched.append({"field": field, "value": value, "examples": existing[:8],
                               "ambiguous": matches[:4] if len(matches) > 1 else []})
        return value

    def fix(self, expression):
        if not isinstance(expression, dict):
            return expression
        out = {}
        for key, cond in expression.items():
            if key in {"$and", "$or", "$nor"} and isinstance(cond, list):
                out[key] = [self.fix(part) for part in cond]
            elif key.startswith("$"):
                out[key] = cond
            elif isinstance(cond, str):
                out[key] = self.resolve(key, cond)
            elif isinstance(cond, dict):
                inner = dict(cond)
                if isinstance(inner.get("$eq"), str):
                    inner["$eq"] = self.resolve(key, inner["$eq"])
                if isinstance(inner.get("$in"), list):
                    inner["$in"] = [self.resolve(key, v) for v in inner["$in"]]
                out[key] = inner
            else:
                out[key] = cond
        return out


def check(query):
    """Return ``(query, fixes, unmatched)``; never raises (checks are best effort)."""

    if not isinstance(query, dict) or not isinstance(query.get("collection"), str):
        return query, [], []
    collection = query["collection"]
    try:
        if collection not in business_collection_names():
            return query, [], []  # the validator will reject it; never probe it here
        checker = _Checker(collection)
        fixed = copy.deepcopy(query)
        if isinstance(fixed.get("filters"), dict):
            fixed["filters"] = checker.fix(fixed["filters"])
        for stage in fixed.get("pipeline") or []:
            if not isinstance(stage, dict):
                break
            if isinstance(stage.get("$match"), dict):
                stage["$match"] = checker.fix(stage["$match"])
            elif set(stage) & RESHAPING:
                break  # later $match stages filter computed fields, not the collection's
        return fixed, checker.fixes, checker.unmatched
    except Exception:  # noqa: BLE001 - the check must never block an answer
        return query, [], []


def is_empty_result(query, rows):
    if not rows:
        return True
    if isinstance(query, dict) and query.get("operation") == "count":
        return len(rows) == 1 and rows[0].get("count") == 0
    return False


def unmatched_message(unmatched):
    parts = []
    for item in unmatched[:3]:
        if item["ambiguous"]:
            options = ", ".join(f"'{v}'" for v in item["ambiguous"])
            parts.append(f"'{item['value']}' in {item['field']} could mean {options}")
        else:
            seen = ", ".join(f"'{v}'" for v in item["examples"][:6]) or "no text values"
            parts.append(f"no record has {item['field']} = '{item['value']}' (values in the data include {seen})")
    return "; ".join(parts) + "."
