"""KPI cards and follow-up suggestions are computed from the real result rows."""

from backend import result_summary as rs

FIND = {"collection": "people_list", "operation": "find", "filters": {"country": "India"}}
ROWS = [
    {"_id": "a", "full_name": "A", "company_name": "Acme", "country": "India", "employees": 120, "annual_revenue": 1000},
    {"_id": "b", "full_name": "B", "company_name": "acme ", "country": "India", "employees": 80, "annual_revenue": 3000},
    {"_id": "c", "full_name": "C", "company_name": "Globex", "country": "India", "employees": None, "annual_revenue": 2000},
]


def by_id(cards):
    return {card["id"]: card for card in cards}


def test_find_kpis_are_real_values():
    cards = by_id(rs.kpis(FIND, ROWS, source={"datasets": [{"rows": 500}]}))
    assert cards["rows"]["value"] == 3
    assert cards["dataset"]["value"] == 500
    # Distinct companies, case and spaces ignored.
    assert cards["distinct:company_name"]["value"] == 2
    # Employees add up only the filled values.
    assert cards["sum:employees"]["value"] == 200
    # At most four cards: the dataset size took the last slot.
    assert len(cards) == rs.MAX_KPIS
    assert by_id(rs.kpis(FIND, ROWS))["avg:annual_revenue"]["value"] == 2000


def test_truncated_result_says_values_are_partial():
    cards = by_id(rs.kpis(FIND, ROWS, truncated=True))
    assert cards["rows"]["note"] == "limit reached"
    assert cards["sum:employees"]["note"] == "in the first 3 rows"


def test_count_answer_uses_the_count():
    cards = rs.kpis({"collection": "x", "operation": "count"}, [{"count": 42}])
    assert cards == [{"id": "count", "label": "Matching records", "value": 42}]


def test_grouped_answer_shows_groups_and_the_largest_one():
    query = {"collection": "x", "operation": "aggregate",
             "pipeline": [{"$group": {"_id": "$country", "total": {"$sum": 1}}}]}
    cards = by_id(rs.kpis(query, [{"_id": "India", "total": 7}, {"_id": "US", "total": 3}]))
    assert cards["groups"]["value"] == 2
    assert cards["top:total"]["value"] == 7
    assert cards["top:total"]["note"] == "for India"


def test_no_rows_no_invented_numbers():
    assert rs.kpis(FIND, []) == [{"id": "rows", "label": "Matching records", "value": 0, "note": None}]
    assert rs.follow_ups(FIND, []) == []


def test_follow_ups_only_name_fields_in_the_result():
    suggestions = rs.follow_ups(FIND, ROWS)
    labels = [s["label"] for s in suggestions]
    assert "Group by country" in labels
    assert "Generate a chart" in labels
    assert suggestions[-1] == {"kind": "export", "label": "Export results"}
    text = " ".join(s.get("question", "") for s in suggestions)
    for word in ("industry", "salary", "department"):
        assert word not in text
    assert all("people_list" in s["question"] for s in suggestions if s["kind"] == "ask")


def test_show_more_only_when_there_is_more():
    assert "Show more records" not in [s["label"] for s in rs.follow_ups(FIND, ROWS)]
    assert "Show more records" in [s["label"] for s in rs.follow_ups(FIND, ROWS, truncated=True)]


def test_averages_and_ratios_are_not_added_up():
    rows = [{"employee_growth_rate": 0.1}, {"employee_growth_rate": 0.3}]
    ids = by_id(rs.kpis(FIND, rows))
    assert not any(key.startswith("sum:") for key in ids)
