"""Treemap (many groups) and distribution (numeric lists) in chat-answer visuals."""

from backend import analytics


def test_distribution_summary_is_correct():
    dist = analytics._distribution([1, 2, 3, 4, 5, 6, 7, 8, 9, 100])
    assert dist["n"] == 10 and dist["outliers"] == 1
    assert dist["box"]["median"] == 5.5 and dist["box"]["q1"] == 3.25 and dist["box"]["q3"] == 7.75
    assert dist["box"]["whisker_high"] == 9  # 100 is beyond the fence
    assert sum(b["count"] for b in dist["bins"]) == 10
    assert analytics._distribution([5] * 10) is None  # no spread, no chart
    assert analytics._distribution([1, 2, 3]) is None  # too few values


def test_many_groups_get_a_treemap_and_few_do_not(mongo):
    many = [{"_id": f"Group {i}", "total": 100 - i} for i in range(9)]
    result = analytics.answer_analysis({"collection": "span_companies", "operation": "aggregate", "pipeline": []}, many)
    kinds = [c["kind"] for c in result["charts"]]
    assert "treemap" in kinds and "donut" not in kinds
    few = [{"_id": f"Group {i}", "total": 10 + i} for i in range(4)]
    result = analytics.answer_analysis({"collection": "span_companies", "operation": "aggregate", "pipeline": []}, few)
    assert "treemap" not in [c["kind"] for c in result["charts"]]
