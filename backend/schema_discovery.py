
import copy
import logging
import threading
import time

from backend.config import settings
from backend.db import business_collection_names, read_db as db
from backend.guardrails import redact_pii
from pymongo.errors import ExecutionTimeout

logger = logging.getLogger(__name__)

SAMPLE_LIMIT = 1000

# Schema discovery samples every collection, and one chat request needs the
# schema several times (routing, query generation, validation). A short cache
# keeps those calls consistent and avoids repeated collection scans.
SCHEMA_CACHE_SECONDS = 60

_cache = {"schema": None, "expires": 0.0}
_cache_lock = threading.Lock()


def get_schema(all_collections=False):
    """Fields of every collection the current request may read.

    The cache holds every business collection; the result is narrowed on
    each call by ``business_collection_names`` (projects switched off, the
    user's permissions and the chat's project scope). ``all_collections``
    skips that narrowing, for the admin Data catalog only.
    """

    now = time.monotonic()

    with _cache_lock:
        cached = _cache["schema"] if _cache["schema"] is not None and now < _cache["expires"] else None

    if cached is None:
        cached = _discover_schema()
        with _cache_lock:
            _cache["schema"] = cached
            _cache["expires"] = time.monotonic() + SCHEMA_CACHE_SECONDS

    if all_collections:
        return copy.deepcopy(cached)
    allowed = set(business_collection_names())
    return copy.deepcopy({name: fields for name, fields in cached.items() if name in allowed})


def clear_schema_cache():
    with _cache_lock:
        _cache["schema"] = None
        _cache["expires"] = 0.0


def _discover_schema():
    schema = {}

    for collection_name in business_collection_names(include_disabled=True, scoped=False):
        collection = db[collection_name]
        fields = {}

        documents = collection.find(
            {},
            {"_id": 0},
            max_time_ms=settings.mongo_max_time_ms,
        ).limit(SAMPLE_LIMIT)

        try:
            sampled = list(documents)
        except ExecutionTimeout:
            # A slow collection is left out instead of failing the whole schema.
            logger.warning("schema sampling of %s hit the time limit", collection_name)
            sampled = []

        for document in sampled:
            for field, value in document.items():
                if field not in fields:
                    fields[field] = {
                        "type": type(value).__name__,
                        "sample_values": [],
                    }

                sample_values = fields[field]["sample_values"]
                value_text = str(value)

                if (
                    len(sample_values) < 3
                    and value_text not in [str(item) for item in sample_values]
                ):
                    # Samples go into the LLM prompt and the catalog: mask
                    # personal data before they leave the database layer.
                    sample_values.append(redact_pii({field: value})[field])

        if fields:
            schema[collection_name] = fields

    return schema


if __name__ == "__main__":
    try:
        result = get_schema()

        for collection_name, fields in result.items():
            print(f"\nCollection: {collection_name}")
            for field, details in fields.items():
                print(
                    f"{field} -> {details['type']} "
                    f"| samples: {details['sample_values']}"
                )

    except Exception as error:
        print("Schema discovery failed:", error)
