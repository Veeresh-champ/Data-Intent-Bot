"""Semantic data mapping: what each column of a dataset means.

Column names alone are not reliable ("market" may hold countries,
"employee_total" is a headcount, "tech_stack" lists cloud vendors). This
module combines three kinds of evidence, all deterministic (no LLM, no
guessing):

1. **Profile**: fill rate, distinct values, uniqueness, numeric range.
2. **Values**: e-mail / URL / phone shapes, recognised countries and cities
   (``backend.geo``), known technology names, ISO dates, yes/no values.
3. **Name**: rules for common business fields (revenue, headcount, contract
   end, deployment, industry, ...).

Every column gets one suggestion with a **confidence** (0-1), the **reasons**
behind it and a **status**:

* ``suggested``     - confident enough to use, still open to correction
* ``needs_review``  - weak evidence; a person should check it
* ``confirmed``     - checked (and possibly corrected) by a person

Mappings are stored per dataset with a version number
(``app_dataset_mappings``). Confirmed mappings are what the rest of the
platform uses (``profiling.field_roles`` reads them first), so a correction
made once applies to dashboards, insights and opportunities alike.

    GET  /api/catalog/{name}/mapping          -> latest mapping (computed when none is stored)
    PUT  /api/catalog/{name}/mapping          -> confirm / correct; stores a new version
    GET  /api/catalog/{name}/mapping/history  -> every stored version (newest first)
"""

import json
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend import permissions
from backend.db import business_collection_names, db
from backend.geo import lookup as geo_lookup
from backend.guardrails import is_pii_field, redact_pii

router = APIRouter(prefix="/api/catalog", tags=["catalog"])

mappings = db["app_dataset_mappings"]

REVIEW_BELOW = 0.7  # confidence under this is marked needs_review
SAMPLE_VALUES = 3
VALUE_SCAN = 500  # values per column read for value evidence
MAX_SEMANTIC_MAP = 500

# --------------------------------------------------
# Vocabulary
# --------------------------------------------------

# key: (label, category, kinds of data it may hold)
NUMERIC = ("int", "float")
SEMANTIC_FIELDS = {
    "record_id": ("Record identifier", "identifier", None),
    "company_name": ("Company name", "entity", ("str",)),
    "person_name": ("Person name", "contact", ("str",)),
    "job_title": ("Job title", "contact", ("str",)),
    "email": ("E-mail address", "contact", ("str",)),
    "phone": ("Phone number", "contact", ("str", "int")),
    "website": ("Website", "contact", ("str",)),
    "country": ("Country", "geography", ("str",)),
    "city": ("City", "geography", ("str",)),
    "state": ("State / province", "geography", ("str",)),
    "region": ("Region / market", "geography", ("str",)),
    "postal_code": ("Postal code", "geography", ("str", "int")),
    "address": ("Address", "geography", ("str",)),
    "industry": ("Industry", "classification", ("str",)),
    "category": ("Category", "classification", ("str",)),
    "technology": ("Technology", "technology", ("str",)),
    "deployment_type": ("Deployment type", "technology", ("str",)),
    "employee_count": ("Employee count", "size", NUMERIC),
    "size_count": ("Size count (locations, customers, ...)", "size", NUMERIC),
    "revenue": ("Revenue", "financial", NUMERIC),
    "spend": ("Spend", "financial", NUMERIC),
    "assets": ("Assets", "financial", NUMERIC),
    "profit": ("Profit / income", "financial", NUMERIC),
    "financial_amount": ("Financial amount", "financial", NUMERIC),
    "growth_rate": ("Growth rate", "measure", NUMERIC),
    "percentage": ("Percentage", "measure", NUMERIC),
    "rating": ("Rating", "measure", NUMERIC),
    "review_count": ("Review count", "measure", NUMERIC),
    "entity_count": ("Count of companies / contacts / records", "measure", NUMERIC),
    "measure": ("Numeric measure", "measure", NUMERIC),
    "date": ("Date", "date", ("date", "str")),
    "contract_expiry": ("Contract expiry", "date", ("date", "str")),
    "year": ("Year", "date", ("int",)),
    "flag": ("Yes / no flag", "flag", ("bool",)),
    "dimension": ("Category (other)", "classification", ("str",)),
    "text": ("Free text", "text", ("str",)),
    "unknown": ("Not classified", "unknown", None),
}

# Roles used by profiling.field_roles (dashboards, opportunities).
SEMANTIC_TO_ROLE = {
    "company_name": "name", "country": "country", "region": "geography", "state": "geography",
    "industry": "industry", "category": "industry",
    "employee_count": "size", "size_count": "size",
    "revenue": "finance", "spend": "finance", "assets": "finance", "profit": "finance",
    "financial_amount": "finance", "growth_rate": "growth", "rating": "rating", "review_count": "reviews",
    "deployment_type": "deployment", "date": "date", "contract_expiry": "contract_date", "flag": "capability",
}
NUMERIC_ROLES = {"size", "finance", "growth", "rating", "reviews"}

# Name rules, most specific first: (pattern, semantic, confidence from the name alone).
_NAME_RULES = [
    (r"(^|_)(e_?mail|mail_id)($|_)", "email", 0.75),
    (r"(^|_)(phone|mobile|tel|telephone|fax|whatsapp)($|_)", "phone", 0.75),
    (r"(^|_)(website|web_site|url|domain|homepage)($|_)", "website", 0.75),
    (r"(contract|renewal|expir|valid_until|term_end|end_date|maturity)", "contract_expiry", 0.7),
    (r"(^|_)(year|fiscal_year|fy)($|_)", "year", 0.65),
    (r"(date|_at$|_on$|timestamp|month)", "date", 0.6),
    (r"((company|account|organi[sz]ation|org|business|customer|firm|employer|vendor|supplier|client)_?name|^name$|"
     r"^company$|^account$|^organi[sz]ation$|^vendor$|^supplier$|^employer$)", "company_name", 0.75),
    (r"((first|last|full|contact|person)_?name|^contact$)", "person_name", 0.7),
    (r"(job_?title|designation|^title$|^role$|seniority)", "job_title", 0.65),
    (r"(^|_)(country|nation)($|_)", "country", 0.75),
    (r"(^|_)(city|town)($|_)", "city", 0.7),
    (r"(^|_)(state|province|county)($|_)", "state", 0.6),
    (r"(zip|postal|postcode|pin_?code)", "postal_code", 0.75),
    (r"(address|street)", "address", 0.7),
    (r"(region|market|territory|geograph|coverage|service_area|footprint)", "region", 0.6),
    (r"(deployment|hosting|on_?prem|saas_or)", "deployment_type", 0.75),
    (r"(technolog|tech_?stack|^tech|platform|software|cloud|tools?_used|^tools?$|crm|erp|stack)",
     "technology", 0.65),
    (r"(industry|sector|vertical|naics|sic_)", "industry", 0.75),
    (r"(segment|category|type$|class|tier|business_model)", "category", 0.6),
    (r"(employee|headcount|staff|workforce|fte)", "employee_count", 0.75),
    (r"(locations|branch|atms|stores|offices|outlets|sites|seats|members|clients|customers|agents|franchise)",
     "size_count", 0.6),
    (r"(revenue|turnover|sales|arr$|mrr$)", "revenue", 0.75),
    (r"(spend|spending|budget|cost|expense)", "spend", 0.7),
    (r"(assets|deposits|aum|equity|capital)", "assets", 0.65),
    (r"(profit|net_income|income|ebitda|margin)", "profit", 0.65),
    (r"(usd|eur|gbp|inr|amount|price|value|funding|valuation)", "financial_amount", 0.55),
    (r"(growth|cagr|yoy|increase|change)", "growth_rate", 0.65),
    (r"((^|_)(percent|percentage|pct|ratio|share)($|_)|(^|_)rate$)", "percentage", 0.55),
    # How many companies / contacts / records (aggregate counts): numbers, never the names themselves.
    (r"((^|_)(companies|contacts|accounts|organi[sz]ations|businesses|firms|leads|records|users|installs|"
     r"installations)$|(^|_)(company|contact|account|record|user|lead)_count$|^(c_)?number_of_|^no_of_|^num_|"
     r"^count_of_|(^|_)count$)", "entity_count", 0.7),
    (r"(review_?count|reviews?$|num_reviews)", "review_count", 0.7),
    (r"(rating|score|stars|nps)", "rating", 0.65),
    (r"(^id$|_id$|^id_|uuid|guid|^key$|_key$|^code$|_code$|^s_?no$|^sr_?no$|^no$|number$)", "record_id", 0.6),
]
_NAME_RULES = [(re.compile(pattern, re.I), semantic, score) for pattern, semantic, score in _NAME_RULES]

EMAIL = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
URL = re.compile(r"^(https?://)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(/\S*)?$", re.I)
PHONE = re.compile(r"^\+?[\d\s().-]{7,20}$")
ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}")

# Well-known technology names, matched as whole words in a value.
TECHNOLOGY_WORDS = {
    "aws", "amazon web services", "azure", "microsoft azure", "gcp", "google cloud", "oracle", "sap",
    "salesforce", "hubspot", "workday", "servicenow", "snowflake", "databricks", "mongodb", "postgresql",
    "postgres", "mysql", "kubernetes", "docker", "terraform", "jira", "slack", "zoom", "shopify", "magento",
    "wordpress", "zendesk", "marketo", "tableau", "power bi", "looker", "netsuite", "dynamics", "sharepoint",
    "office 365", "microsoft 365", "google workspace", "ibm", "vmware", "cisco", "okta", "twilio", "stripe",
    "adobe", "atlassian", "github", "gitlab", "openai", "react", "angular", "python", "java", "linux",
    "windows", "on-premise", "on-prem", "saas", "hybrid", "cloud",
}
_TECH_RE = re.compile(r"(?<![a-z0-9])(" + "|".join(re.escape(w) for w in sorted(TECHNOLOGY_WORDS, key=len, reverse=True))
                      + r")(?![a-z0-9])", re.I)


_MORE_SPECIFIC = {"date": ("contract_expiry",), "technology": ("deployment_type",), "flag": ()}


def label_of(semantic):
    return SEMANTIC_FIELDS.get(semantic, SEMANTIC_FIELDS["unknown"])[0]


def category_of(semantic):
    return SEMANTIC_FIELDS.get(semantic, SEMANTIC_FIELDS["unknown"])[1]


def _bad(code, message, status=400):
    return HTTPException(status_code=status, detail={"code": code, "message": message})


# --------------------------------------------------
# Profiling
# --------------------------------------------------

def _kind(value):
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, (datetime,)):
        return "date"
    if isinstance(value, str) and ISO_DATE.match(value):
        return "date"
    return "str"


def columns_from_documents(documents):
    """Column list (name, type, filled) from stored records, for datasets without an upload report."""

    seen = {}
    for doc in documents:
        for field, value in doc.items():
            if field == "_id" or value is None or value == "":
                continue
            entry = seen.setdefault(field, {"name": field, "original": field, "kinds": {}, "filled": 0})
            entry["filled"] += 1
            kind = _kind(value)
            entry["kinds"][kind] = entry["kinds"].get(kind, 0) + 1
    columns = []
    for entry in seen.values():
        kinds = entry.pop("kinds")
        kind = max(kinds, key=kinds.get) if len(kinds) > 1 else next(iter(kinds))
        if set(kinds) <= {"int", "float"} and len(kinds) == 2:
            kind = "float"
        columns.append({**entry, "type": kind})
    for column in columns:
        name = column["name"]
        if name.endswith(("_num", "_flag")) and name.rsplit("_", 1)[0] in seen:
            column["derived_from"] = name.rsplit("_", 1)[0]
    return columns


def profile_column(name, values, rows):
    """Plain statistics for one column's non-empty values."""

    present = [v for v in values if v is not None and v != ""]
    filled = len(present)
    texts = [str(v).strip() for v in present]
    distinct = len(set(texts))
    stats = {
        "rows": rows,
        "filled": filled,
        "fill_rate": round(filled / rows, 3) if rows else 0,
        "distinct": distinct,
        "uniqueness": round(distinct / filled, 3) if filled else 0,
        "duplicates": filled - distinct,
    }
    numbers = [v for v in present if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if numbers and len(numbers) == filled:
        stats["min"] = min(numbers)
        stats["max"] = max(numbers)
    if texts and all(isinstance(v, str) for v in present):
        stats["avg_length"] = round(sum(len(t) for t in texts) / len(texts), 1)
    return stats


def _share(values, test):
    sample = values[:VALUE_SCAN]
    if not sample:
        return 0.0
    return sum(1 for v in sample if test(v)) / len(sample)


# Sales regions and compass areas: a "Name" or "Area" column of these is a region, not a company.
REGION_WORDS = {
    "north", "south", "east", "west", "central", "northeast", "northwest", "southeast", "southwest",
    "north east", "north west", "south east", "south west", "mid west", "midwest", "north central", "south central",
    "emea", "apac", "apj", "latam", "amer", "americas", "noram", "nam", "na", "eu", "europe", "asia", "asia pacific",
    "africa", "middle east", "mea", "oceania", "nordics", "dach", "benelux", "anz", "global", "international",
}


def _region_word(text):
    return re.sub(r"[\s_-]+", " ", text.strip().lower()) in REGION_WORDS


def value_evidence(values, kind):
    """Semantic hints from the values themselves: [(semantic, confidence, reason)]."""

    texts = [str(v).strip() for v in values if v is not None and str(v).strip() != ""]
    if not texts:
        return []
    found = []
    if kind == "bool":
        return [("flag", 0.95, "every value is yes/no")]
    if kind == "str":
        share = _share(texts, EMAIL.match)
        if share >= 0.8:
            found.append(("email", 0.95, f"{share:.0%} of values are e-mail addresses"))
        share = _share(texts, lambda t: bool(URL.match(t)) and " " not in t and not EMAIL.match(t))
        if share >= 0.8:
            found.append(("website", 0.85, f"{share:.0%} of values look like web addresses"))
        countries = _share(texts, lambda t: (geo_lookup(t) or ("",))[0] == "country")
        if countries >= 0.8:
            found.append(("country", 0.9, f"{countries:.0%} of values are recognised countries"))
        cities = _share(texts, lambda t: (geo_lookup(t) or ("",))[0] == "city")
        if cities >= 0.8:
            found.append(("city", 0.8, f"{cities:.0%} of values are recognised cities"))
        regions = _share(texts, _region_word)
        if regions >= 0.8:
            found.append(("region", 0.85, f"{regions:.0%} of values are region names (e.g. North, EMEA, APAC)"))
        tech = _share(texts, lambda t: bool(_TECH_RE.search(t)))
        if tech >= 0.5:
            found.append(("technology", 0.6 + min(0.3, (tech - 0.5) * 0.6),
                          f"{tech:.0%} of values name a known technology (e.g. AWS, Azure, Salesforce)"))
    if kind in ("str", "int"):
        share = _share(texts, lambda t: bool(PHONE.match(t)) and sum(c.isdigit() for c in t) >= 7
                       and not re.fullmatch(r"\d{4}-\d{2}-\d{2}.*", t))
        if share >= 0.9 and kind == "str":
            found.append(("phone", 0.7, f"{share:.0%} of values are shaped like phone numbers"))
    if kind == "date" or (kind == "str" and _share(texts, ISO_DATE.match) >= 0.9):
        found.append(("date", 0.85, "values are dates"))
    if kind == "int":
        ints = [v for v in values if isinstance(v, int) and not isinstance(v, bool)]
        if ints and all(1900 <= v <= 2100 for v in ints):
            found.append(("year", 0.6, "every value is a whole number between 1900 and 2100"))
    return found


def _name_matches(name, original):
    text = re.sub(r"[^0-9a-z]+", "_", f"{name}").strip("_").lower()
    words = re.sub(r"[^0-9a-z]+", "_", f"{original or ''}").strip("_").lower()
    hits = []
    for pattern, semantic, score in _NAME_RULES:
        if pattern.search(text) or (words and words != text and pattern.search(words)):
            hits.append((semantic, score))
    return hits


def _fits(semantic, kind):
    allowed = SEMANTIC_FIELDS.get(semantic, (None, None, None))[2]
    return allowed is None or kind in allowed


def suggest_column(column, values, rows):
    """One mapping suggestion for a column: semantic field, confidence, reasons, status."""

    name, kind = column["name"], column.get("type") or "str"
    stats = profile_column(name, values, rows)
    if column.get("role") in ("partition", "label"):
        return _role_suggestion(column, values, stats)
    reasons = []
    evidence = value_evidence(values, kind)
    names = [(s, c) for s, c in _name_matches(name, column.get("original")) if _fits(s, kind)]
    unfit = [s for s, _ in _name_matches(name, column.get("original")) if not _fits(s, kind)]

    candidates = {}
    for semantic, score in names:
        if semantic not in candidates:
            candidates[semantic] = [score, [f"the name '{column.get('original') or name}' suggests {label_of(semantic).lower()}"]]
    for semantic, score, reason in evidence:
        # Date values confirm a more specific date meaning from the name (contract end, ...).
        specific = [c for c in candidates if c in _MORE_SPECIFIC.get(semantic, ())]
        if specific:
            semantic = specific[0]
        if semantic in candidates:
            # Name and values agree: strong evidence.
            candidates[semantic][0] = min(0.98, max(candidates[semantic][0], score) + 0.15)
            candidates[semantic][1].append(reason)
        else:
            candidates[semantic] = [score, [reason]]

    # Value shapes that contradict a name rule win (a "market" column full of countries is a country).
    strong = [s for s, c, _ in evidence if c >= 0.85]
    if strong:
        for semantic in list(candidates):
            if semantic not in strong and semantic in ("region", "category", "dimension", "record_id", "text"):
                candidates[semantic][0] -= 0.2

    if stats["filled"] and stats["uniqueness"] >= 0.98 and stats["filled"] >= 5 and "record_id" in candidates:
        candidates["record_id"][0] = min(0.95, candidates["record_id"][0] + 0.25)
        candidates["record_id"][1].append("every value is different")
    elif "record_id" in candidates and stats["uniqueness"] < 0.9:
        candidates["record_id"][0] -= 0.25
        candidates["record_id"][1].append(f"only {stats['uniqueness']:.0%} of values are distinct")

    # A bare "Name" column is a company only if its values behave like names: a handful of
    # values repeating across many rows is a category (tier, team, status), so ask a person.
    bare = re.sub(r"[^a-z]", "", str(column.get("original") or name).lower()) == "name"
    if (bare and "company_name" in candidates and stats["filled"] >= 10 and stats["distinct"] <= 10
            and stats["uniqueness"] < 0.5):
        candidates["company_name"][0] -= 0.25
        candidates["company_name"][1].append(
            f"but only {stats['distinct']} distinct value(s) repeat across {stats['filled']} rows, like a category")

    if column.get("derived_from"):
        reasons.append(f"numbers read from the text column '{column['derived_from']}'")

    if candidates:
        semantic, (confidence, why) = max(candidates.items(), key=lambda item: item[1][0])
        reasons = why + reasons
    else:
        semantic, confidence = _fallback(kind, stats)
        reasons.append(_fallback_reason(semantic, kind, stats))
    if unfit and semantic in ("measure", "dimension", "text"):
        reasons.append(f"the name suggests {label_of(unfit[0]).lower()}, but the values are "
                       f"{'numbers' if kind in NUMERIC else 'text'}")
    if stats["fill_rate"] < 0.5 and stats["filled"]:
        confidence -= 0.1
        reasons.append(f"only {stats['fill_rate']:.0%} of rows have a value")
    if not stats["filled"]:
        semantic, confidence = "unknown", 0.0
        reasons = ["the column has no values"]
    confidence = round(max(0.0, min(0.99, confidence)), 2)

    samples = []
    for value in values:
        if value is None or value == "" or value in samples:
            continue
        samples.append(value)
        if len(samples) >= SAMPLE_VALUES:
            break
    pii = semantic in ("email", "phone", "person_name", "address") or is_pii_field(name)
    if pii:
        samples = ["(personal data hidden)"] if samples else []
    else:
        samples = [v for row in redact_pii([{name: v} for v in samples]) for v in row.values()]
    return {
        "field": name,
        "original": column.get("original") or name,
        "data_type": kind,
        "semantic": semantic,
        "label": label_of(semantic),
        "category": category_of(semantic),
        "confidence": confidence,
        "reasons": reasons,
        "samples": [_jsonable(v) for v in samples],
        "status": "needs_review" if confidence < REVIEW_BELOW else "suggested",
        "pii": pii,
        "derived_from": column.get("derived_from"),
        "stats": stats,
    }


def _role_suggestion(column, values, stats):
    """Type / Name of a long table built from several count tables: their meaning is known from the layout.

    Name holds each table's labels (software products, countries, industries,
    size bands ...), so it is never suggested as a company name.
    """

    partition = column.get("role") == "partition"
    semantic = "category" if partition else "dimension"
    reason = ("says which of the file's separate count tables the row belongs to (e.g. software, country)"
              if partition else
              "the label of each row in its own count table (a product, country, industry ...), not a company name")
    samples = []
    for value in values:
        if value not in (None, "") and value not in samples:
            samples.append(value)
        if len(samples) >= SAMPLE_VALUES:
            break
    return {"field": column["name"], "original": column.get("original") or column["name"],
            "data_type": column.get("type") or "str", "semantic": semantic, "label": label_of(semantic),
            "category": category_of(semantic), "confidence": 0.95, "reasons": ["from the file layout: " + reason],
            "samples": [_jsonable(v) for v in samples], "status": "suggested", "pii": False,
            "derived_from": None, "stats": stats}


def _jsonable(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _fallback(kind, stats):
    if kind in NUMERIC:
        return "measure", 0.6
    if kind == "date":
        return "date", 0.8
    if kind == "bool":
        return "flag", 0.9
    if stats["filled"] and stats["distinct"] <= max(20, stats["filled"] * 0.2):
        return "dimension", 0.6
    if stats.get("avg_length", 0) > 40:
        return "text", 0.6
    return "dimension", 0.45


def _fallback_reason(semantic, kind, stats):
    if semantic == "measure":
        return "numeric values with no more specific name or pattern"
    if semantic == "dimension" and stats["distinct"] <= max(20, stats["filled"] * 0.2):
        return f"text with {stats['distinct']} distinct value(s): usable for grouping and filtering"
    if semantic == "text":
        return "long free text"
    if semantic == "date":
        return "values are dates"
    if semantic == "flag":
        return "every value is yes/no"
    return "no clear name or value pattern; check what this column holds"


def relationships(columns):
    """Dataset-level hints: candidate keys and repeated entities (no joins are assumed)."""

    keys = [c["field"] for c in columns
            if c["stats"]["filled"] >= 5 and c["stats"]["uniqueness"] >= 0.999 and c["stats"]["fill_rate"] >= 0.95
            and c["data_type"] in ("str", "int") and c["category"] in ("identifier", "entity", "contact")]
    repeated = [{"field": c["field"], "distinct": c["stats"]["distinct"], "rows": c["stats"]["filled"]}
                for c in columns if c["semantic"] == "company_name" and c["stats"]["duplicates"]]
    return {"candidate_keys": keys, "repeated_entities": repeated}


def suggest(columns, documents):
    """Suggestions for every column of a parsed upload or a stored dataset."""

    rows = len(documents)
    sample = documents[:max(VALUE_SCAN * 4, 2000)]
    out = []
    for column in columns:
        values = [doc.get(column["name"]) for doc in sample]
        out.append(suggest_column(column, values, min(rows, len(sample)) or rows))
    review = sum(1 for c in out if c["status"] == "needs_review")
    by_category = {}
    for c in out:
        by_category[c["category"]] = by_category.get(c["category"], 0) + 1
    return {
        "columns": out,
        "summary": {"columns": len(out), "needs_review": review, "categories": by_category,
                    "rows_profiled": min(rows, len(sample)), "rows": rows},
        "relationships": relationships(out),
        "review_below": REVIEW_BELOW,
        "method": ("Deterministic: column profile, value patterns (e-mail, URL, countries, technologies, dates) "
                   "and name rules. No AI guessing; low-confidence columns are marked for review."),
    }


# --------------------------------------------------
# Corrections and storage
# --------------------------------------------------

def parse_semantic_map(raw):
    """Validate a {field: semantic} object (upload form value or API body)."""

    if raw in (None, "", {}):
        return None
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        raise _bad("bad_semantic_map", "The field meanings are not valid JSON.") from None
    if not isinstance(data, dict) or len(data) > MAX_SEMANTIC_MAP:
        raise _bad("bad_semantic_map", "The field meanings must be an object of column -> meaning.")
    clean = {}
    for field, semantic in data.items():
        if not isinstance(field, str) or not field or len(field) > 64:
            raise _bad("bad_semantic_map", "Every column needs its name.")
        if semantic not in SEMANTIC_FIELDS:
            raise _bad("bad_semantic_map", f"'{semantic}' is not a known meaning for '{field}'.")
        clean[field] = semantic
    return clean


def apply_corrections(suggestion, corrections, actor_name, confirm):
    """Columns with the person's corrections applied. ``confirm`` marks every column confirmed."""

    corrections = corrections or {}
    known = {c["field"] for c in suggestion["columns"]}
    unknown = sorted(set(corrections) - known)
    if unknown:
        raise _bad("bad_semantic_map", f"Unknown column: {', '.join(unknown[:5])}.")
    columns = []
    for column in suggestion["columns"]:
        column = dict(column)
        wanted = corrections.get(column["field"])
        if wanted and wanted != column["semantic"]:
            column["suggested"] = column.get("suggested") or column["semantic"]
            column["semantic"] = wanted
            column["label"] = label_of(wanted)
            column["category"] = category_of(wanted)
            column["corrected"] = True
            column["reasons"] = [f"set by {actor_name}"] + [r for r in column["reasons"] if not r.startswith("set by")]
        if confirm:
            column["status"] = "confirmed"
        columns.append(column)
    return columns


def _clean_doc(doc):
    if not doc:
        return None
    doc = {k: v for k, v in doc.items() if k != "_id"}
    for key in ("created_at",):
        if isinstance(doc.get(key), datetime):
            value = doc[key]
            doc[key] = (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()
    return doc


def latest(name):
    return mappings.find_one({"name": name}, sort=[("mapping_version", -1)])


def confirmed(name):
    """The newest confirmed mapping of a dataset, or None."""

    try:
        return mappings.find_one({"name": name, "status": "confirmed"}, sort=[("mapping_version", -1)])
    except Exception:  # noqa: BLE001 - no mapping store means "use the built-in rules"
        return None


def summary(name):
    """Mapping state for a datacard: {version, status, needs_review, columns} or None."""

    try:
        doc = mappings.find_one({"name": name}, {"mapping_version": 1, "status": 1, "columns.status": 1},
                                sort=[("mapping_version", -1)])
    except Exception:  # noqa: BLE001
        return None
    if not doc:
        return None
    columns = doc.get("columns") or []
    return {"version": doc.get("mapping_version"), "status": doc.get("status"),
            "needs_review": sum(1 for c in columns if c.get("status") == "needs_review"),
            "columns": len(columns)}


PLANNER_SKIP = {"dimension", "text", "unknown", "record_id", "flag", "measure"}


def planner_notes(names):
    """Confirmed field meanings for the query planner, one line per dataset.

    Only meanings a person confirmed are listed (suggestions are not facts).
    Example line: ``- crm_accounts: technology=tech_stack, company_name=Org Name``.
    """

    names = sorted(set(names or []))[:200]
    if not names:
        return ""
    newest = {}
    try:
        for doc in mappings.find({"name": {"$in": names}, "status": "confirmed"},
                                 {"name": 1, "mapping_version": 1, "columns": 1}).sort("mapping_version", 1):
            newest[doc["name"]] = doc  # ascending sort: the last one kept is the newest
    except Exception:  # noqa: BLE001 - no mapping store: nothing to add
        return ""
    lines = []
    for name in names:
        doc = newest.get(name)
        if not doc:
            continue
        pairs = [f"{c['semantic']}={c['field']}" for c in doc.get("columns") or []
                 if c.get("semantic") and c["semantic"] not in PLANNER_SKIP]
        if pairs:
            lines.append(f"- {name}: " + ", ".join(pairs[:40]))
    if not lines:
        return ""
    return ("Confirmed field meanings (semantic=field, reviewed by a person):\n" + "\n".join(lines) + "\n"
            "Use them to pick fields: a question about a technology or vendor (e.g. 'companies using AWS') "
            "filters the field marked technology with a case-insensitive match on that name; company, country, "
            "industry, revenue and employee questions use the fields marked with those meanings. A meaning not "
            "listed here is not confirmed: fall back to the field names and say so.")


def save(name, suggestion, columns, actor_name, status, dataset_version=None, note=""):
    last = latest(name)
    version = ((last or {}).get("mapping_version") or 0) + 1
    doc = {
        "name": name,
        "mapping_version": version,
        "dataset_version": dataset_version,
        "status": status,
        "columns": columns,
        "summary": {**suggestion.get("summary", {}),
                    "needs_review": sum(1 for c in columns if c["status"] == "needs_review"),
                    "corrected": sum(1 for c in columns if c.get("corrected"))},
        "relationships": suggestion.get("relationships") or relationships(columns),
        "method": suggestion.get("method"),
        "review_below": REVIEW_BELOW,
        "created_by": actor_name,
        "created_at": datetime.now(timezone.utc),
        "note": note[:300],
    }
    mappings.insert_one(doc)
    return _clean_doc(doc)


def save_for_import(name, parsed, dataset_version, actor_name, semantic_map=None, column_map=None):
    """Store the mapping of a fresh import. With the person's choices it is confirmed at once."""

    suggestion = suggest(parsed["columns"], parsed["documents"])
    corrections = {}
    for detected, semantic in (semantic_map or {}).items():
        target = (column_map or {}).get(detected, detected)
        if target:
            corrections[target] = semantic
    known = {c["field"] for c in suggestion["columns"]}
    corrections = {k: v for k, v in corrections.items() if k in known}
    reviewed = semantic_map is not None
    columns = apply_corrections(suggestion, corrections, actor_name, confirm=reviewed)
    return save(name, suggestion, columns, actor_name, "confirmed" if reviewed else "suggested",
                dataset_version=dataset_version, note="reviewed during import" if reviewed else "computed at import")


def ensure_indexes():
    mappings.create_index([("name", 1), ("mapping_version", -1)])


def remove(name):
    mappings.delete_many({"name": name})


def roles_from_mapping(doc, fill=None):
    """profiling.field_roles-shaped roles from a confirmed mapping."""

    roles = {}
    columns = doc.get("columns") or []
    mapped_twins = {c.get("derived_from") for c in columns if c.get("derived_from")}
    for column in columns:
        role = SEMANTIC_TO_ROLE.get(column.get("semantic"))
        if not role:
            continue
        kind = column.get("data_type")
        if role in NUMERIC_ROLES and kind not in NUMERIC:
            continue  # a text column with a numeric twin: the twin carries the numbers
        if role == "capability" and kind != "bool":
            continue
        if role in ("name", "country", "geography", "industry", "deployment") and kind != "str":
            continue
        if column["field"] in mapped_twins and role in NUMERIC_ROLES:
            continue
        roles.setdefault(role, []).append(column["field"])
    if fill:
        for items in roles.values():
            items.sort(key=lambda f: -fill.get(f, 0))
    return roles


# --------------------------------------------------
# API
# --------------------------------------------------

def _dataset_doc(name):
    return db["app_datasets"].find_one({"name": name})


def _check_read(name, user):
    from backend import projects as project_store  # local: projects imports catalog helpers

    doc = _dataset_doc(name)
    if doc:
        if project_store.can_manage_dataset(user, doc) or doc.get("visibility") == "everyone" \
                or name in project_store.allowed_collections(user):
            return doc
        raise _bad("not_found", "Dataset not found.", 404)
    if name in business_collection_names():
        return None
    raise _bad("not_found", "Dataset not found.", 404)


def _check_manage(name, user):
    from backend import projects as project_store

    doc = _check_read(name, user)
    if doc is None:
        permissions.check(user, "datasets:curate", "Only administrators can confirm mappings of built-in data.")
        return None
    if not project_store.can_manage_dataset(user, doc):
        raise _bad("forbidden", "Only the owner or an administrator can change this dataset's mapping.", 403)
    return doc


def _live_suggestion(name):
    from backend import profiling

    docs = profiling.scan(name)
    meta = _dataset_doc(name) or {}
    stored = {c["name"]: c for c in meta.get("columns") or []}
    columns = columns_from_documents(docs)
    for column in columns:
        if column["name"] in stored and stored[column["name"]].get("original"):
            column["original"] = stored[column["name"]]["original"]
    return suggest(columns, docs), meta


class MappingUpdate(BaseModel):
    columns: dict[str, str] = Field(default_factory=dict, description="field -> semantic meaning")
    base_version: int | None = None
    note: str = Field("", max_length=300)


@router.get("/{name}/mapping")
def get_mapping(name: str, user=Depends(permissions.require("datasets:read", session_only=True))):
    _check_read(name, user)
    doc = latest(name)
    if doc:
        return {"name": name, "stored": True, "fields": SEMANTIC_CHOICES, **_clean_doc(doc)}
    suggestion, meta = _live_suggestion(name)
    return {"name": name, "stored": False, "mapping_version": 0, "status": "suggested",
            "dataset_version": meta.get("version"), "fields": SEMANTIC_CHOICES, **suggestion}


@router.put("/{name}/mapping")
def put_mapping(name: str, payload: MappingUpdate,
                user=Depends(permissions.require("datasets:update", session_only=True))):
    """Confirm the mapping, with corrections. Stores a new version; older versions stay in history."""

    meta = _check_manage(name, user)
    corrections = parse_semantic_map(payload.columns) or {}
    current = latest(name)
    current_version = (current or {}).get("mapping_version") or 0
    if payload.base_version is not None and payload.base_version != current_version:
        raise _bad("stale_mapping", "Someone changed this mapping in the meantime. Reload it and try again.", 409)
    if current:
        base = {"columns": [dict(c, status=c.get("status")) for c in current["columns"]],
                "summary": current.get("summary") or {}, "relationships": current.get("relationships"),
                "method": current.get("method")}
    else:
        base, _ = _live_suggestion(name)
    columns = apply_corrections(base, corrections, user["username"], confirm=True)
    saved = save(name, base, columns, user["username"], "confirmed",
                 dataset_version=(meta or {}).get("version"), note=payload.note)
    from backend.admin import _audit

    _audit(user, "dataset.mapping_confirm", name,
           {"mapping_version": saved["mapping_version"], "corrections": corrections})
    return {"name": name, "stored": True, "fields": SEMANTIC_CHOICES, **saved}


@router.get("/{name}/mapping/history")
def mapping_history(name: str, user=Depends(permissions.require("datasets:read", session_only=True))):
    _check_read(name, user)
    items = []
    for doc in mappings.find({"name": name}, {"columns": 0, "relationships": 0}).sort("mapping_version", -1).limit(50):
        items.append(_clean_doc(doc))
    return {"name": name, "versions": items}


SEMANTIC_CHOICES = [{"value": key, "label": label, "category": category}
                    for key, (label, category, _) in SEMANTIC_FIELDS.items()]
