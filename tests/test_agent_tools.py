"""New agent tools: inspect_dataset, get_insights, get_analytics, get_data_provenance (API + MCP)."""

import asyncio

import pytest

from backend import agent_api


@pytest.fixture()
def bearer(logged_in):
    from backend.account import api_keys

    api_keys.delete_many({"username": "tester"})
    response = logged_in.post("/api/account/keys", json={"name": "tools"})
    assert response.status_code == 201, response.text
    body = response.json()
    logged_in.cookies.clear()
    agent_api.LOG.delete_many({})
    return {"Authorization": f"Bearer {body.get('key') or body.get('token') or body.get('secret')}"}


def test_inspect_dataset_explains_fields(app_client, bearer):
    response = app_client.get("/api/agent/datasets/span_companies/inspect", headers=bearer)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["documents"] == 3
    meanings = {f["field"]: f["meaning"] for f in body["fields"]}
    assert meanings["country"] == "country" and meanings["employee_count"] == "employee_count"
    email = next(f for f in body["fields"] if f["field"] == "contact_email")
    assert email["samples"] == ["(personal data hidden)"]
    assert body["mapping"]["status"] == "suggested"
    assert agent_api.LOG.find_one({"tool": "inspect_dataset"})["status"] == "answered"


def test_unknown_dataset_is_404(app_client, bearer):
    assert app_client.get("/api/agent/datasets/not_there/inspect", headers=bearer).status_code == 404
    assert app_client.get("/api/agent/insights", params={"collection": "not_there"}, headers=bearer).status_code == 404


def test_insights_and_analytics_are_computed(app_client, bearer):
    insights = app_client.get("/api/agent/insights", params={"collection": "span_companies"}, headers=bearer)
    assert insights.status_code == 200, insights.text
    assert "insights" in insights.json()
    analytics = app_client.get("/api/agent/analytics", params={"collection": "span_companies"}, headers=bearer)
    assert analytics.status_code == 200, analytics.text


def test_provenance_validates_the_query_first(app_client, bearer):
    good = {"collection": "span_companies", "operation": "find", "filters": {"country": "India"}}
    response = app_client.post("/api/agent/provenance", json={"query": good}, headers=bearer)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["datasets"][0]["name"] == "span_companies"
    assert body["columns"] == ["country"]
    assert body["source_rows"]["available"] is False  # built-in data has no file rows: said, not invented
    bad = {"collection": "span_companies", "operation": "find", "filters": {"$where": "sleep(1000)"}}
    assert app_client.post("/api/agent/provenance", json={"query": bad}, headers=bearer).status_code == 400
    other = {"collection": "app_users", "operation": "find", "filters": {}}
    assert app_client.post("/api/agent/provenance", json={"query": other}, headers=bearer).status_code == 400


def test_mcp_server_lists_every_tool():
    from mcp_server.server import mcp

    names = {tool.name for tool in asyncio.run(mcp.list_tools())}
    assert names >= {"list_datasets", "inspect_dataset", "ask_data", "get_insights", "get_analytics",
                     "find_opportunities", "match_profile", "get_data_provenance"}


def test_manifest_lists_new_tools():
    assert {t["name"] for t in agent_api.MANIFEST["tools"]} >= {
        "inspect_dataset", "get_insights", "get_analytics", "get_data_provenance"}
