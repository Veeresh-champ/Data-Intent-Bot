import json

from langchain_core.tools import tool

from backend.database_tool import run_database_query
from backend.query_repair import explain_rejection, normalize_query, strip_annotations
from backend.validator import validate_query


@tool
def query_mongodb(query: str) -> str:
    """
    Run a validated read-only query against MongoDB.
    The query must be provided as a JSON string.
    """

    try:
        query_data = json.loads(query)
    except json.JSONDecodeError:
        return "invalid query format"

    # Repair harmless shape mistakes first; the strict validator still decides.
    query_data = strip_annotations(normalize_query(query_data))

    if not validate_query(query_data):
        reason = explain_rejection(query_data) or "unknown reason"
        return f"query validation failed: {reason}"

    result = run_database_query(query_data)

    return json.dumps(result, default=str)
