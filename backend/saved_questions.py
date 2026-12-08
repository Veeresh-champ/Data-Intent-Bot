"""Saved questions: a user's own reusable questions (private unless shared).

Re-running a saved question goes through the normal chat pipeline, so it
always uses the current data and the user's current permissions; nothing
about the earlier answer is cached here.
"""

import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend import projects
from backend import permissions
from backend.auth import require_user
from backend.config import settings
from backend.db import db, read_db
from backend.guardrails import GuardrailViolation, check_question

router = APIRouter(prefix="/api/saved-questions", tags=["saved questions"])
saved = db["app_saved_questions"]
MAX_PER_USER = 200


def ensure_indexes():
    saved.create_index([("owner", 1), ("created_at", -1)])


class SavedIn(BaseModel):
    question: str = Field(min_length=1, max_length=2000)
    title: str | None = Field(default=None, max_length=120)
    shared: bool = False


def _public(doc, username):
    return {"id": doc["_id"], "question": doc["question"], "title": doc.get("title") or doc["question"][:120],
            "shared": bool(doc.get("shared")), "owner": doc["owner"], "mine": doc["owner"] == username,
            "created_at": doc["created_at"].isoformat() if hasattr(doc.get("created_at"), "isoformat") else None}


@router.get("")
def list_saved(user=Depends(require_user)):
    docs = saved.find({"$or": [{"owner": user["username"]}, {"shared": True}]}).sort("created_at", -1).limit(300)
    return {"questions": [_public(d, user["username"]) for d in docs]}


def _words(name):
    from backend.auto_insights import _pretty

    return _pretty(name).lower()


def dataset_questions(collection, label, docs):
    """Questions this dataset can answer, built from its real columns (any dataset)."""

    from backend.auto_insights import _metric, profile_columns

    columns = profile_columns(docs)
    cats = [c for c, i in columns.items() if i["role"] == "category"]
    nums = [c for c, i in columns.items() if i["role"] == "numeric"]
    dates = [c for c, i in columns.items() if i["role"] == "date"]
    metric = _metric(columns)
    out = [f"How many records are in {label}?"]
    if cats and metric:
        out.append(f"What is the total {_words(metric)} by {_words(cats[0])} in {label}?")
        out.append(f"Which {_words(cats[0])} has the highest average {_words(metric)} in {label}?")
    elif cats:
        out.append(f"How many {label} records are there per {_words(cats[0])}?")
    if dates:
        out.append(f"Show {('total ' + _words(metric)) if metric else 'the number of records'} per month in {label}")
    if len(nums) >= 2:
        other = next((n for n in nums if n != metric), nums[1])
        out.append(f"Is there a relationship between {_words(other)} and {_words(metric or nums[0])} in {label}?")
    if len(cats) >= 2:
        out.append(f"Compare {_words(cats[1])} across {_words(cats[0])} in {label}")
    return out[:5]


@router.get("/suggestions")
def suggestions(user=Depends(require_user)):
    """Starter questions for every dataset this user may read, from the actual columns."""

    allowed = sorted(projects.allowed_collections(user, None))
    labels = {d["name"]: d.get("label") for d in db["app_datasets"].find({"name": {"$in": allowed}}, {"name": 1, "label": 1})}
    groups = []
    for name in allowed[:15]:
        try:
            docs = list(read_db[name].find({}, {"_id": 0}, max_time_ms=settings.mongo_max_time_ms).limit(300))
        except Exception:  # noqa: BLE001 - a slow dataset only loses its suggestions
            continue
        if not docs:
            continue
        label = labels.get(name) or name.replace("_", " ").title()
        groups.append({"dataset": name, "label": label, "questions": dataset_questions(name, label, docs)})
    return {"groups": groups}


@router.post("", status_code=201)
def save_question(payload: SavedIn, user=Depends(permissions.require("saved_questions:manage", session_only=True))):
    try:
        question = check_question(payload.question)
    except GuardrailViolation as violation:
        raise HTTPException(status_code=400, detail={"code": violation.code, "message": violation.message})
    if saved.count_documents({"owner": user["username"]}) >= MAX_PER_USER:
        raise HTTPException(status_code=409, detail={"code": "quota", "message": f"You can save up to {MAX_PER_USER} questions."})
    existing = saved.find_one({"owner": user["username"], "question": question})
    if existing:
        return _public(existing, user["username"])
    doc = {"_id": uuid.uuid4().hex[:16], "owner": user["username"], "question": question,
           "title": (payload.title or "").strip() or None, "shared": payload.shared,
           "created_at": datetime.now(timezone.utc)}
    saved.insert_one(doc)
    return _public(doc, user["username"])


@router.delete("/{item_id}")
def delete_saved(item_id: str, user=Depends(permissions.require("saved_questions:manage", session_only=True))):
    result = saved.delete_one({"_id": item_id, "owner": user["username"]})
    if not result.deleted_count:
        raise HTTPException(status_code=404, detail={"code": "not_found", "message": "Saved question not found."})
    return {"deleted": item_id}
