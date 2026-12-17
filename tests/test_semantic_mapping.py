"""Semantic mapping, source-row tracking and provenance for uploaded datasets."""

import io
import json

import pytest

from backend import admin, data_catalog, profiling, provenance, semantic_mapping
from backend.auth import users
from backend.db import db
from tests.authkit import create_user, sessions

OWNER = {"username": "mapowner", "password": "owner-password-123"}
OTHER = {"username": "mapother", "password": "other-password-123"}

ROWS = [
    ["company_id", "Company Name", "Market", "Employee Total", "Annual Revenue", "Contract End",
     "Technology Used", "Deployment", "Notes"],
    ["C1", "Alpha Ltd", "India", 120, 1500000, "2025-03-31", "AWS, Salesforce", "Cloud", "renewal talk"],
    ["C2", "Beta Inc", "United States", 900, 8200000, "2026-01-15", "Azure", "On-prem", "x9 legacy"],
    ["C3", "Gamma GmbH", "Germany", 45, 300000, "2025-11-01", "AWS", "Hybrid", "pilot"],
    ["C4", "Delta SA", "France", 300, 2500000, "2027-06-30", "GCP", "Cloud", "other"],
    ["C5", "Epsilon BV", "Netherlands", 75, 640000, "2025-08-20", "AWS, Snowflake", "Cloud", "q3"],
]


def _workbook():
    openpyxl = pytest.importorskip("openpyxl")
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Accounts"
    sheet.append(["Account export 2026"])  # title line above the header (row 1)
    for row in ROWS[:3]:
        sheet.append(row)  # header in row 2, data in rows 3-4
    sheet.append([None] * len(ROWS[0]))  # blank row 5
    for row in ROWS[3:]:
        sheet.append(row)  # rows 6-8
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def _file(content=None, name="Accounts.xlsx"):
    return {"file": (name, io.BytesIO(content or _workbook()),
                     "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}


def _login(client, who):
    assert client.post("/api/auth/login", json=who).status_code == 200


@pytest.fixture()
def owner_client(app_client, user):
    for who in (OWNER, OTHER):
        users.delete_many({"username": who["username"]})
        create_user(who["username"], who["password"], who["username"].title())
    _login(app_client, OWNER)
    yield app_client
    for doc in data_catalog.datasets.find({}, {"name": 1}):
        data_catalog._remove_dataset(doc["name"])
    data_catalog.source_rows.delete_many({})
    semantic_mapping.mappings.delete_many({})
    for who in (OWNER, OTHER):
        users.delete_many({"username": who["username"]})
        sessions.delete_many({"username": who["username"]})
    admin.audit_log.delete_many({})


# --------------------------------------------------
# Engine (no database writes)
# --------------------------------------------------

def _suggest(rows=ROWS):
    header = [data_catalog.snake(h, f"c{i}") for i, h in enumerate(rows[0])]
    types = {}
    docs = []
    for row in rows[1:]:
        docs.append({h: v for h, v in zip(header, row) if v not in (None, "")})
    for h in header:
        sample = next((d[h] for d in docs if h in d), "")
        types[h] = "int" if isinstance(sample, int) else "date" if str(sample)[:4].isdigit() and "-" in str(sample) \
            else "str"
    columns = [{"name": h, "original": o, "type": types[h]} for h, o in zip(header, rows[0])]
    return {c["field"]: c for c in semantic_mapping.suggest(columns, docs)["columns"]}


def test_meanings_come_from_values_and_names():
    found = _suggest()
    assert found["market"]["semantic"] == "country"  # values are countries, whatever the name says
    assert any("recognised countries" in r for r in found["market"]["reasons"])
    assert found["employee_total"]["semantic"] == "employee_count"
    assert found["annual_revenue"]["semantic"] == "revenue"
    assert found["contract_end"]["semantic"] == "contract_expiry"
    assert found["technology_used"]["semantic"] == "technology"
    assert found["deployment"]["semantic"] == "deployment_type"
    assert found["company_name"]["semantic"] == "company_name"
    assert found["company_id"]["semantic"] == "record_id"
    for column in found.values():
        assert 0 <= column["confidence"] <= 1
        assert column["reasons"], column["field"]
        assert column["status"] in ("suggested", "needs_review")
        assert column["label"] and column["category"]


def test_weak_evidence_is_marked_for_review():
    notes = _suggest()["notes"]
    assert notes["status"] == "needs_review"
    assert notes["confidence"] < semantic_mapping.REVIEW_BELOW


def test_numeric_name_on_text_values_is_not_trusted():
    rows = [["Revenue"], ["about a lot"], ["unknown"], ["n/a"]]
    column = _suggest(rows)["revenue"]
    assert column["semantic"] != "revenue"
    assert any("values are text" in r for r in column["reasons"])


def test_personal_data_samples_are_hidden():
    rows = [["Contact Email"], ["a@x.example"], ["b@y.example"], ["c@z.example"]]
    column = _suggest(rows)["contact_email"]
    assert column["semantic"] == "email" and column["pii"] is True
    assert column["samples"] == ["(personal data hidden)"]


def test_unknown_meaning_is_refused():
    with pytest.raises(Exception) as caught:
        semantic_mapping.parse_semantic_map({"x": "made_up"})
    assert caught.value.status_code == 400


def test_leading_filter_reads_only_trustworthy_filters():
    assert provenance.leading_filter({"operation": "find", "filters": {"a": 1}}) == ({"a": 1}, True)
    query = {"operation": "aggregate", "pipeline": [{"$match": {"a": 1}}, {"$group": {"_id": "$b"}},
                                                    {"$match": {"count": {"$gt": 2}}}]}
    assert provenance.leading_filter(query) == ({"a": 1}, False)
    assert provenance.leading_filter({"operation": "aggregate", "pipeline": [{"$group": {"_id": "$b"}}]}) == ({}, True)


# --------------------------------------------------
# Upload -> mapping -> provenance
# --------------------------------------------------

def test_preview_has_semantic_suggestions_and_real_row_numbers(owner_client):
    body = owner_client.post("/api/catalog/preview", files=_file()).json()
    assert body["rows"] == 5
    assert body["workspace_row_numbers"] == [3, 4, 6, 7, 8]  # title row 1, header row 2, blank row 5
    assert body["header_row"] == 2 and body["row_kind"] == "row"
    meanings = {c["field"]: c["semantic"] for c in body["semantic"]["columns"]}
    assert meanings["market"] == "country"
    assert body["semantic"]["summary"]["columns"] == len(body["columns"])
    assert {f["value"] for f in body["semantic_fields"]} >= {"country", "revenue", "technology"}
    assert "accounts" not in db.list_collection_names()


def test_upload_stores_mapping_rows_and_provenance(owner_client):
    created = owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_demo"})
    assert created.status_code == 201, created.text
    assert created.json()["mapping"]["status"] == "suggested"

    mapping = owner_client.get("/api/catalog/accounts_demo/mapping").json()
    assert mapping["stored"] is True and mapping["mapping_version"] == 1
    assert {c["field"]: c["semantic"] for c in mapping["columns"]}["technology_used"] == "technology"

    # Every stored record points at its real worksheet row.
    assert sorted(r["r"] for r in data_catalog.source_rows.find({"d": "accounts_demo"})) == [3, 4, 6, 7, 8]

    query = {"collection": "accounts_demo", "operation": "find", "filters": {"technology_used": {"$regex": "AWS"}}}
    source = provenance.build(query, rows_returned=3)
    rows = source["source_rows"]
    assert rows["available"] is True and rows["exact"] is True
    assert rows["rows"] == [3, 6, 8] and rows["matching_records"] == 3
    assert rows["sheet"] == "Accounts" and rows["row_word"] == "worksheet row"
    record = source["datasets"][0]
    assert record["original_columns"]["technology_used"] == "Technology Used"
    assert record["mapping"] == {"mapping_version": 1, "status": "suggested"}
    assert "Technology Used" in source["explanation"] and "worksheet Accounts" in source["explanation"]
    assert source["query_id"] == provenance.build(query)["query_id"]

    grouped = {"collection": "accounts_demo", "operation": "aggregate",
               "pipeline": [{"$match": {"deployment": "Cloud"}},
                            {"$group": {"_id": "$market", "n": {"$sum": 1}}}]}
    assert provenance.build(grouped)["source_rows"]["rows"] == [3, 7, 8]


def test_corrections_are_versioned_and_used_everywhere(owner_client):
    owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_demo"})
    assert profiling.field_roles("accounts_demo")["country"] == []  # "market" is not a country by name rules

    stale = owner_client.put("/api/catalog/accounts_demo/mapping", json={"columns": {}, "base_version": 7})
    assert stale.status_code == 409

    fixed = owner_client.put("/api/catalog/accounts_demo/mapping",
                             json={"columns": {"notes": "text"}, "base_version": 1})
    assert fixed.status_code == 200, fixed.text
    body = fixed.json()
    assert body["mapping_version"] == 2 and body["status"] == "confirmed"
    notes = next(c for c in body["columns"] if c["field"] == "notes")
    assert notes["semantic"] == "text" and notes["corrected"] is True and notes["status"] == "confirmed"
    assert body["summary"]["needs_review"] == 0

    roles = profiling.field_roles("accounts_demo")
    assert roles["country"] == ["market"]
    assert roles["size"] == ["employee_total"] and roles["finance"] == ["annual_revenue"]
    assert roles["contract_date"] == ["contract_end"] and roles["name"] == ["company_name"]

    history = owner_client.get("/api/catalog/accounts_demo/mapping/history").json()["versions"]
    assert [v["mapping_version"] for v in history] == [2, 1]
    assert owner_client.put("/api/catalog/accounts_demo/mapping",
                            json={"columns": {"notes": "nonsense"}}).status_code == 400


def test_mapping_reviewed_during_import_is_confirmed(owner_client):
    created = owner_client.post("/api/catalog/upload", files=_file(), data={
        "name": "accounts_reviewed", "column_map": json.dumps({"notes": "remarks"}),
        "semantic_map": json.dumps({"notes": "text", "market": "country"})})
    assert created.status_code == 201, created.text
    assert created.json()["mapping"]["status"] == "confirmed"
    mapping = owner_client.get("/api/catalog/accounts_reviewed/mapping").json()
    meanings = {c["field"]: c["semantic"] for c in mapping["columns"]}
    assert meanings["remarks"] == "text"  # follows the renamed column
    assert all(c["status"] == "confirmed" for c in mapping["columns"])


def test_private_mapping_is_hidden_and_removed_with_the_dataset(owner_client):
    owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_private"})
    owner_client.post("/api/auth/logout")
    _login(owner_client, OTHER)
    assert owner_client.get("/api/catalog/accounts_private/mapping").status_code == 404
    assert owner_client.put("/api/catalog/accounts_private/mapping", json={"columns": {}}).status_code == 404
    owner_client.post("/api/auth/logout")
    _login(owner_client, OWNER)
    assert owner_client.delete("/api/catalog/accounts_private").status_code in (200, 204)
    assert semantic_mapping.mappings.count_documents({"name": "accounts_private"}) == 0
    assert data_catalog.source_rows.count_documents({"d": "accounts_private"}) == 0


def test_replace_keeps_only_current_row_references(owner_client):
    owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_demo"})
    csv = b"company_name,market\nOmega,India\nSigma,Japan\n"
    replaced = owner_client.post("/api/catalog/upload",
                                 files={"file": ("a.csv", io.BytesIO(csv), "text/csv")},
                                 data={"name": "accounts_demo", "mode": "replace"})
    assert replaced.status_code == 201, replaced.text
    refs = list(data_catalog.source_rows.find({"d": "accounts_demo"}))
    assert sorted(r["r"] for r in refs) == [2, 3] and {r["v"] for r in refs} == {2}
    source = provenance.build({"collection": "accounts_demo", "operation": "find", "filters": {"market": "Japan"}})
    assert source["source_rows"]["rows"] == [3] and source["source_rows"]["row_word"] == "line"


def test_builtin_collection_reports_why_rows_are_missing(owner_client):
    source = provenance.source_records({"collection": "span_companies", "operation": "find"})
    assert source["available"] is False and "Built-in" in source["reason"]


def test_organisation_and_vendor_names_are_companies():
    rows = [["Org Name", "Vendor", "Tool"], ["Alpha", "Acme", "Zoom"], ["Beta", "Initech", "Slack"],
            ["Gamma", "Umbrella", "Jira"]]
    found = _suggest(rows)
    assert found["org_name"]["semantic"] == "company_name"
    assert found["vendor"]["semantic"] == "company_name"
    assert found["tool"]["semantic"] == "technology"


def test_planner_notes_list_only_confirmed_meanings():
    from backend import semantic_mapping as sm

    sm.mappings.delete_many({"name": {"$in": ["pn_confirmed", "pn_suggested"]}})
    try:
        sm.mappings.insert_many([
            {"name": "pn_confirmed", "mapping_version": 1, "status": "confirmed",
             "columns": [{"field": "tech_stack", "semantic": "deployment_type"}]},
            {"name": "pn_confirmed", "mapping_version": 2, "status": "confirmed",
             "columns": [{"field": "tech_stack", "semantic": "technology"},
                         {"field": "Org Name", "semantic": "company_name"},
                         {"field": "notes", "semantic": "text"}]},
            {"name": "pn_suggested", "mapping_version": 1, "status": "suggested",
             "columns": [{"field": "cloud", "semantic": "technology"}]},
        ])
        notes = sm.planner_notes(["pn_confirmed", "pn_suggested", "pn_missing"])
        assert "- pn_confirmed: technology=tech_stack, company_name=Org Name" in notes
        assert "deployment_type" not in notes  # older version ignored
        assert "notes" not in notes.split("Use them")[0]  # plain text columns left out
        assert "pn_suggested" not in notes  # suggestions are not facts
        assert "companies using AWS" in notes
        assert sm.planner_notes([]) == "" and sm.planner_notes(["pn_missing"]) == ""
    finally:
        sm.mappings.delete_many({"name": {"$in": ["pn_confirmed", "pn_suggested"]}})


def test_summary_for_datacards():
    from backend import semantic_mapping as sm

    sm.mappings.delete_many({"name": "dc_summary"})
    try:
        assert sm.summary("dc_summary") is None
        sm.mappings.insert_many([
            {"name": "dc_summary", "mapping_version": 1, "status": "suggested",
             "columns": [{"field": "a", "status": "needs_review"}, {"field": "b", "status": "suggested"}]},
            {"name": "dc_summary", "mapping_version": 2, "status": "confirmed",
             "columns": [{"field": "a", "status": "confirmed"}, {"field": "b", "status": "confirmed"}]},
        ])
        assert sm.summary("dc_summary") == {"version": 2, "status": "confirmed", "needs_review": 0, "columns": 2}
    finally:
        sm.mappings.delete_many({"name": "dc_summary"})


# --------------------------------------------------
# Datacard extras (Phase 4): KPIs, relationships, related datasets
# --------------------------------------------------

def test_card_extras_kpis_and_related_datasets(owner_client):
    assert owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_demo"}).status_code in (200, 201)
    csv = "company_id,Company Name,Market,Annual Revenue\nX1,Alpha Ltd,India,10\nX2,Beta Inc,India,20\n" \
          "X3,Gamma GmbH,Germany,30\nX4,Delta SA,France,40\nX5,Epsilon BV,Netherlands,50\nX6,Zeta Oy,Finland,60\n"
    copy = owner_client.post("/api/catalog/upload", data={"name": "accounts_copy"},
                             files={"file": ("Accounts2.csv", io.BytesIO(csv.encode()), "text/csv")})
    assert copy.status_code in (200, 201), copy.text
    card = owner_client.get("/api/catalog/accounts_demo/card")
    assert card.status_code == 200, card.text
    body = card.json()
    kpis = {k["id"]: k for k in body["kpis"]}
    assert kpis["records"]["value"] == 5
    assert kpis["measure_total"]["value"] == 1500000 + 8200000 + 300000 + 2500000 + 640000
    assert kpis["company_name"]["value"] == 5
    related = {r["dataset"]: r for r in body["related"]}
    assert "accounts_copy" in related
    link = related["accounts_copy"]["links"][0]
    assert related["accounts_copy"]["strength"] == "strong" and link["shared_values"] == 5
    # 5 of 5 companies here match, 5 of 6 there; each listed once on both sides; never joined.
    assert link["coverage"] == {"this": 1.0, "other": round(5 / 6, 3)}
    assert link["cardinality"] == "one-to-one" and link["joined"] is False
    # Another user cannot read the card of a private dataset.
    owner_client.post("/api/auth/logout")
    _login(owner_client, OTHER)
    assert owner_client.get("/api/catalog/accounts_demo/card").status_code in (403, 404)


def test_chart_source_rows_point_at_the_file(owner_client):
    assert owner_client.post("/api/catalog/upload", files=_file(), data={"name": "accounts_demo"}).status_code in (200, 201)
    got = owner_client.get("/api/analytics/chart-source?collection=accounts_demo&columns=market,annual_revenue,contact_email")
    assert got.status_code == 200, got.text
    body = got.json()
    assert body["columns"] == ["market", "annual_revenue"]  # personal-data columns are dropped
    assert body["matching_records"] == 5 and body["left_out"] == 0
    # Header in row 2, a blank row 5: data sits in rows 3, 4, 6, 7, 8 of the workbook.
    assert sorted(r["file_row"] for r in body["rows"]) == [3, 4, 6, 7, 8]
    assert set(body["rows"][0]["values"]) <= {"market", "annual_revenue"}
    owner_client.post("/api/auth/logout")
    _login(owner_client, OTHER)
    assert owner_client.get("/api/analytics/chart-source?collection=accounts_demo").status_code == 404
