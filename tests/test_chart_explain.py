"""Phase 6: every chart explained the same way, and charts chosen from confirmed meanings.

Pure unit tests: the mapping is passed in, so no database is needed.
"""

import json
import random

import pytest

from backend import auto_insights, chart_explain, project_lab

PARTS = {"question", "chart", "how_to_read", "finding", "numbers", "columns", "records", "scope", "method",
         "caveats", "why_it_matters", "action", "next_question", "source"}


def _rows(n=300, seed=3):
    rng = random.Random(seed)
    techs = ["AWS", "Azure", "GCP", "AWS, Salesforce", "Oracle", "SAP"]
    rows = []
    for i in range(n):
        rows.append({
            "ref_no": f"R-{i:05d}",
            "company_name": f"Company {i}",
            "contact_email": f"c{i}@example.com",
            # Distinct, near-consecutive integers: values alone look like an id column.
            "staff": 100 + i,
            "deal_value": round(rng.uniform(1_000, 90_000), 2),
            "stack": rng.choice(techs),
            "country": rng.choice(["India", "Germany", "United States", None]),
        })
    return rows


def _mapping(status="confirmed"):
    cols = [
        ("ref_no", "record_id", "str"), ("company_name", "company_name", "str"),
        ("contact_email", "email", "str"), ("staff", "employee_count", "int"),
        ("deal_value", "revenue", "float"), ("stack", "technology", "str"), ("country", "country", "str"),
    ]
    return {"name": "deals", "mapping_version": 4, "status": status,
            "columns": [{"field": f, "semantic": s, "data_type": t, "status": status} for f, s, t in cols]}


def test_unconfirmed_mapping_never_changes_roles():
    columns = auto_insights.profile_columns(_rows())
    assert chart_explain.apply_mapping(columns, _mapping("suggested")) is columns
    assert chart_explain.apply_mapping(columns, None) is columns


def test_confirmed_meanings_set_roles_and_metric():
    columns = auto_insights.profile_columns(_rows())
    assert columns["staff"]["role"] == "id"  # what the values alone suggest
    mapped = chart_explain.apply_mapping(columns, _mapping())
    assert mapped["staff"]["role"] == "numeric"
    assert mapped["stack"]["role"] == "category"
    assert mapped["ref_no"]["role"] == "id"
    assert mapped["contact_email"]["role"] == "pii"
    assert columns["staff"]["role"] == "id"  # input untouched
    assert chart_explain.metric_of(mapped, _mapping(), "staff") == "deal_value"
    assert chart_explain.metric_of(mapped, None, "staff") == "staff"


def test_every_lab_tile_has_the_twelve_part_explanation():
    docs = _rows()
    picked, more = project_lab.analytics_views("deals", docs, mapping=_mapping(), more=True)
    assert len(picked) >= 6
    for tile in picked + more:
        exp = tile["explanation"]
        assert PARTS <= set(exp), tile["kind"]
        assert exp["finding"] and exp["question"] and exp["method"]
        assert exp["records"]["analysed"] == len(docs)
        assert exp["records"]["used"] + exp["records"]["left_out"] == len(docs)
        if tile.get("chart"):
            assert exp["chart"] and exp["how_to_read"]
        assert set(tile["studio"]) == {"observation", "evidence", "implication", "next_question"}
        assert "@example.com" not in json.dumps(tile, default=str)
    # Confirmed meanings are shown next to the columns they explain.
    shown = {c["column"]: c for t in picked for c in t["explanation"]["columns"]}
    assert shown["deal_value"]["meaning"] == "Revenue" and shown["deal_value"]["status"] == "confirmed"
    assert "contact_email" not in shown
    assert all(c in {d for d in docs[0]} for c in shown)  # stored field names, not display names
    # More visualizations are other charts, never a repeat of a picked tile id.
    assert {t["id"] for t in picked}.isdisjoint({t["id"] for t in more})
    assert all(t.get("chart") for t in more)


def test_technology_column_is_charted_once_confirmed():
    docs = _rows()
    with_map = project_lab.analytics_views("deals", docs, mapping=_mapping())
    used = {c for t in with_map for c in t["columns"]}
    assert "stack" in used


def test_left_out_records_are_counted_and_unconfirmed_columns_flagged():
    docs = _rows()
    card = {"title": "Records by country", "finding": "x", "numbers": [], "method": "count", "columns": ["country"],
            "limitations": "", "chart": {"type": "bars", "rows": []}}
    out = chart_explain.explain(card, docs, _mapping("suggested"))
    missing = sum(1 for d in docs if d["country"] is None)
    assert out["explanation"]["records"]["left_out"] == missing > 0
    assert any("not confirmed" in c for c in out["explanation"]["caveats"])
    assert out["explanation"]["source"]["mapping"] == {"version": 4, "status": "suggested"}


def test_insights_carry_explanations_and_mapping_state():
    result = auto_insights.analyze("deals", docs=_rows(), mapping=_mapping())
    assert result["mapping"] == {"version": 4, "status": "confirmed"}
    assert result["metric"] == "deal_value"
    assert result["insights"]
    for ins in result["insights"]:
        assert PARTS <= set(ins["explanation"])
        assert ins["studio"]["observation"] == ins["finding"]


def test_regression_and_clusters_are_computed_from_the_records():
    from backend import data_views

    rng = random.Random(5)
    docs = []
    for _ in range(200):
        emp = rng.randint(10, 5000)
        docs.append({"employees": emp, "revenue": emp * 1200 + rng.gauss(0, 300000), "rating": rng.uniform(1, 5)})
    cols = auto_insights.profile_columns(docs)
    views = {v["kind"]: v for v in data_views.build("t", docs, cols, "revenue")}
    reg = views["regression"]
    numbers = {n["label"]: n["value"] for n in reg["numbers"]}
    assert reg["columns"] == ["employees", "revenue"] and float(numbers["R²"]) > 0.9
    assert reg["chart"]["fit"]["slope"] == pytest.approx(1200, rel=0.1)
    clusters = views["clusters"]
    assert sum(r["value"] for r in clusters["chart"]["rows"]) == 200
    assert clusters["category"] == "model"
