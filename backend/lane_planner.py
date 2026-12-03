"""Decide which data lane(s) answer a question.

* ``internal`` - approved uploaded datasets (deterministic MongoDB queries).
* ``external`` - public web research with citations (backend/web_research.py).
* ``hybrid``   - both, run independently and shown in separate sections.
* ``general``  - neither (greetings, how-to, definitions).

Deterministic and explainable: the decision lists the signals it saw, so the
query inspector can show *why* a lane was used. The model router (Jev /
LangChain) still decides between database and general chat; this planner
only adds the external lane where the question clearly needs public
information, and never moves an internal-figure question to the web.
"""

import re

# Public-information intents: things a company's own datasets cannot contain.
EXTERNAL_PATTERNS = [
    (r"\bmarket (size|share|growth|trend|trends|outlook|research|landscape|leader|leaders|forecast)\b", "market research"),
    (r"\b(tam|sam|cagr)\b", "market sizing"),
    (r"\bcompetitor(s)?\b|\bcompetitive landscape\b|\bcompeting (vendors|products|companies)\b|\brivals?\b", "competitor research"),
    (r"\bindustry (trend|trends|news|developments|benchmark|benchmarks|average|report|outlook)\b", "industry research"),
    (r"\b(latest|recent|current|upcoming|new) (news|developments|announcements|releases|regulations?|trends|funding|acquisitions?)\b", "latest developments"),
    (r"\bin the news\b|\bheadlines\b|\bpress release\b", "news"),
    (r"\b(technology|tech|ai|software) trends?\b", "technology trends"),
    (r"\b(on|from|search) the (web|internet)\b|\bweb search\b|\bgoogle (it|this)\b|\bsearch online\b|\blook (it )?up online\b", "explicit web request"),
    (r"\b(public|published|government|official) (statistics|stats|data|figures|report)\b", "public statistics"),
    (r"\b(stock price|share price|market cap|valuation|ipo|earnings call)\b", "public company information"),
    (r"\bwho (founded|owns|acquired)\b|\b(headquarters|ceo) of\b", "company information"),
]

# Signals that the question is about the user's own (internal) data.
INTERNAL_PATTERNS = [
    (r"\b(our|we|us|my|mine)\b", "first-person (our company)"),
    (r"\b(dataset|datasets|uploaded|upload|collection|spreadsheet|sheet|csv|excel|records|rows|table)\b", "names the data"),
    (r"\binternal\b|\bin (the|our|my) data\b|\bfrom (the|our|my) data\b", "internal data"),
    (r"\bhow many\b|\bcount of\b|\btotal\b|\baverage\b|\bsum of\b|\btop \d+\b|\bper (country|month|year|segment|region|category)\b", "aggregation"),
]

COMPARE_PATTERNS = re.compile(
    r"\b(compare|compared|comparison|versus|vs\.?|against|relative to|benchmark(ed)? against|how do we stack up)\b", re.I
)


def _hits(patterns, text):
    return [label for pattern, label in patterns if re.search(pattern, text, re.I)]


def _named_data(text, schema):
    """Collection or field names from the internal schema that the question mentions."""

    if not schema:
        return []
    words = set(re.findall(r"[a-z0-9]+", text.lower()))
    named = []
    for collection, fields in schema.items():
        tokens = {t for t in collection.lower().split("_") if len(t) > 3}
        if collection.lower() in text.lower() or (tokens and tokens & words and len(tokens & words) == len(tokens)):
            named.append(collection)
        for field in fields or {}:
            parts = [t for t in field.lower().split("_") if len(t) > 3]
            if len(parts) >= 2 and all(p in words for p in parts):
                named.append(f"{collection}.{field}")
    return named[:6]


def plan(question, schema=None, model_route=None):
    """Return ``{"lane": ..., "external": [...], "internal": [...], "reason": ...}``.

    ``model_route`` is the router's choice (database_query, browser_task,
    general_chat) and is respected unless the question's wording clearly
    calls for the other lane as well.
    """

    text = " ".join((question or "").split())
    external = _hits(EXTERNAL_PATTERNS, text)
    internal = _hits(INTERNAL_PATTERNS, text)
    named = _named_data(text, schema)
    if named:
        internal.append("mentions " + ", ".join(named[:3]))
    compare = bool(COMPARE_PATTERNS.search(text))

    strong_internal = bool(named) or any(s in internal for s in ("first-person (our company)", "names the data", "internal data"))
    has_data = bool(schema)

    # "Latest trends in our data" is about internal data, not the web; only an
    # explicit web request, a competitor/market topic or a comparison makes it hybrid.
    scoped_to_data = "internal data" in internal or "names the data" in internal
    outward = {"explicit web request", "competitor research", "market research", "market sizing",
               "public company information", "company information", "public statistics", "news"}
    if external and scoped_to_data and not compare and not (set(external) & outward):
        external = []

    if external and strong_internal and has_data:
        lane = "hybrid"
        reason = "Needs your internal data and public information" + (" for a comparison" if compare else "")
    elif external:
        lane = "external"
        reason = "Needs public information that internal datasets do not contain"
    elif model_route == "browser_task":
        lane = "hybrid" if strong_internal and has_data else "external"
        reason = "The router asked for web information"
    elif model_route == "database_query":
        lane = "internal"
        reason = "Answered from approved internal datasets"
    elif strong_internal and has_data and model_route is None:
        lane = "internal"
        reason = "Mentions internal data"
    else:
        lane = "general"
        reason = "No data lane needed"
    return {"lane": lane, "external": external, "internal": internal, "reason": reason}
