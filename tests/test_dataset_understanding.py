"""Dataset understanding across different kinds of files, and answers that stay within what the data supports.

Covers: count columns that must never read as names, the meaning of the
Type / Name columns of a multi-table file, pre-aggregated tables with
several label columns (cross-tabs), questions that combine two separate
breakdowns ("Which US companies use Workday?"), summary-aware KPI cards and
follow-up suggestions, data-quality findings (empty rows and columns,
missing values, duplicates, repeated labels), multi-sheet Excel files and
the real HR export as a regression file (every number computed straight
from the file with the csv module).
"""

import csv
import io
import re
from pathlib import Path

import pytest

from backend import data_catalog, result_summary, semantic_mapping
from backend.chat_service import crossed_breakdowns, summary_limitation
from backend.data_pipeline import text_of
from tests.test_data_pipeline import clients, upload  # noqa: F401 - fixture reused
from tests.test_table_structure import LAYOUT

REAL = Path(__file__).parent / "fixtures" / "hr_software_counts_20261203.csv"


def _parse(name, text, sheet=None):
    content = text.encode() if isinstance(text, str) else text
    return data_catalog.parse_upload(name, content, sheet)


def _meanings(parsed):
    return {c["field"]: c for c in semantic_mapping.suggest(parsed["columns"], parsed["documents"])["columns"]}


# ---------------------------------------------------------------- names and meanings (no database)

@pytest.mark.parametrize("header,field", [
    ("#Company", "company_count"),
    ("# Contacts", "contacts_count"),
    ("# of companies", "number_of_companies"),
    ("#", "number"),
    ("Company_Name", "company_name"),
])
def test_count_headers_never_become_name_fields(header, field):
    assert data_catalog.snake(header, "x") == field


def test_count_columns_mean_counts_not_names():
    parsed = _parse("tech.csv", "Technology,Country,#Company,Total_Companies,Company_Name\n"
                                "Salesforce,Germany,120,130,Acme\nHubSpot,France,80,85,Beta\n"
                                "Salesforce,France,60,65,Gamma\nZoho,India,40,41,Delta\nZoho,Germany,10,11,Eps\n")
    meaning = _meanings(parsed)
    assert meaning["company_count"]["semantic"] == "entity_count"
    assert meaning["total_companies"]["semantic"] == "entity_count"
    assert meaning["company_name"]["semantic"] == "company_name"  # a real name column still maps


def test_duration_is_not_read_as_a_percentage():
    parsed = _parse("learning.csv", "Learner,Duration\nA,1.5\nB,2\nC,0.5\nD,3\nE,1\n")
    assert _meanings(parsed)["duration"]["semantic"] != "percentage"


def test_type_and_name_of_a_multi_table_file_are_labels_not_companies():
    parsed = _parse("hr_counts.csv", LAYOUT.decode())
    meaning = _meanings(parsed)
    assert meaning["name"]["semantic"] == "dimension" and "not a company name" in meaning["name"]["reasons"][0]
    assert meaning["type"]["semantic"] == "category"
    assert meaning["companies"]["semantic"] == "entity_count"
    assert all(c["status"] == "suggested" for c in meaning.values())
    # Repeated products/countries are not reported as repeated companies.
    assert not any(i["code"] == "repeated_accounts" for i in parsed["quality"]["issues"])


def test_a_label_listed_twice_in_one_table_is_reported_by_name():
    text = LAYOUT.decode().replace("Rippling,450,2600", "Workday,45,260")
    issues = _parse("hr_counts.csv", text)["quality"]["issues"]
    repeated = next(i for i in issues if i["code"] == "repeated_labels")
    assert "'Workday' (Tech Installed)" in repeated["message"]


# ---------------------------------------------------------------- what one row is

CROSS_TAB = ("Technology,Category,Country,#Company\n"
             "Salesforce,CRM,Germany,120\nSalesforce,CRM,France,60\nHubSpot,CRM,France,80\n"
             "Zoho,CRM,India,40\nZoho,CRM,Germany,10\nSAP,ERP,Germany,300\n")


def test_aggregate_table_with_several_labels_is_a_summary():
    parsed = _parse("tech.csv", CROSS_TAB)
    shape = data_catalog.table_shape(parsed["columns"], parsed["documents"])
    assert shape["kind"] == "summary" and shape["cross_tab"] is True
    assert shape["grain"] == ["technology", "category", "country"] and shape["count_measures"] == ["company_count"]


def test_individual_records_stay_records():
    records = ("Company Name,Country,Technology,Employees\nAcme,USA,Workday,500\nBeta,India,SAP,90\n"
               "Gamma,USA,Workday,1200\n")
    parsed = _parse("companies.csv", records)
    assert data_catalog.table_shape(parsed["columns"], parsed["documents"])["kind"] == "records"
    sales = "Order Date,Region,Product,Sales\n2024-01-03,South,Pens,120.5\n2024-01-04,North,Ink,80\n"
    parsed = _parse("sales.csv", sales)
    assert data_catalog.table_shape(parsed["columns"], parsed["documents"])["kind"] == "records"


def test_names_are_refused_for_a_cross_tab(clients):  # noqa: F811
    assert upload(clients["owner"], "tech_counts.csv", CROSS_TAB.encode()).status_code == 201
    query = {"collection": "tech_counts", "operation": "find", "filters": {"technology": "Salesforce"}}
    note = summary_limitation("Which companies use Salesforce?", query)
    assert note and "not available" in note and "Technology × Category × Country" in note
    # Counting is what the table supports: no note.
    assert summary_limitation("How many companies use Salesforce in Germany?", query) is None


# ---------------------------------------------------------------- separate breakdowns are never combined

def _workday_query():
    return {"collection": "hr_counts", "operation": "find",
            "filters": {"type": "Tech Installed", "name": {"$regex": "workday", "$options": "i"}}}


def test_question_crossing_two_breakdowns_is_explained_with_separate_counts(clients):  # noqa: F811
    assert upload(clients["owner"], "hr_counts.csv", LAYOUT).status_code == 201
    note = crossed_breakdowns("Which US companies use Workday?", _workday_query())
    assert note and "cannot be answered" in note and "not estimated" in note
    assert "Workday (Tech Installed): 900 companies, 5,000 contacts" in note
    assert "United States (Country): 1,200 companies, 8,000 contacts" in note
    # An industry named by one distinctive word is found too.
    note = crossed_breakdowns("How many healthcare companies use Workday?", _workday_query())
    assert note and "Healthcare (Industry)" in note
    # One breakdown at a time is answerable: no note.
    assert crossed_breakdowns("How many companies use Workday?", _workday_query()) is None
    assert crossed_breakdowns("Which country has the most companies?", _workday_query()) is None
    # "us" the pronoun is not the United States.
    assert crossed_breakdowns("Can you tell us which software is used most, like Workday?", _workday_query()) is None


def test_summary_kpis_and_follow_ups_stay_within_one_table(clients):  # noqa: F811
    assert upload(clients["owner"], "hr_counts.csv", LAYOUT).status_code == 201
    rows = [{"type": "Tech Installed", "name": "Workday", "companies": 900, "contacts": 5000}]
    cards = result_summary.kpis(_workday_query(), rows)
    assert not any(c["id"].startswith("avg:") for c in cards)
    assert next(c for c in cards if c["id"] == "top:companies") == {
        "id": "top:companies", "label": "Highest companies", "value": 900, "note": "for Workday"}
    asks = [f["question"] for f in result_summary.follow_ups(_workday_query(), rows) if f["kind"] == "ask"]
    assert asks and not any("average" in a.lower() for a in asks)
    assert any("Industry breakdown" in a for a in asks) and any("Compare Workday" in a for a in asks)


# ---------------------------------------------------------------- messy files

def test_empty_rows_columns_missing_values_and_duplicates_are_reported():
    text = ("\n"
            "Customer,,Region,Amount,Signed On\n"
            "Acme,,South,100,2024-01-05\n"
            "\n"
            "Beta,,North,,2024-02-01\n"
            "Acme,,South,100,2024-01-05\n"
            "Gamma,,,250.75,2024-03-09\n")
    parsed = _parse("messy.csv", text)
    assert [c["original"] for c in parsed["columns"] if not c.get("derived_from")] == [
        "Customer", "Region", "Amount", "Signed On"]
    assert len(parsed["documents"]) == 4 and parsed["source_rows"] == [3, 5, 6, 7]
    assert parsed["quality"]["duplicate_rows"] == 1 and parsed["quality"]["missing_values"] == 2
    types = {c["name"]: c["type"] for c in parsed["columns"]}
    assert types["amount"] == "float" and types["signed_on"] == "date"


def test_each_excel_sheet_is_read_on_its_own():
    openpyxl = pytest.importorskip("openpyxl")
    book = openpyxl.Workbook()
    first = book.active
    first.title = "Orders"
    for row in (["Order ID", "Region", "Sales"], [1, "South", 10.5], [2, "North", 20]):
        first.append(row)
    second = book.create_sheet("Regions")
    for row in (["Monthly regional report"], [], ["Region", "Manager"], ["South", "Lee"], ["North", "Kim"]):
        second.append(row)
    buffer = io.BytesIO()
    book.save(buffer)
    content = buffer.getvalue()
    orders = data_catalog.parse_upload("book.xlsx", content, "Orders")
    regions = data_catalog.parse_upload("book.xlsx", content, "Regions")
    assert orders["sheets"] == ["Orders", "Regions"]
    assert [c["name"] for c in orders["columns"]] == ["order_id", "region", "sales"] and len(orders["documents"]) == 2
    # A title row above the header is skipped, not used as the header.
    assert [c["name"] for c in regions["columns"]] == ["region", "manager"] and regions["header_row"] == 3
    assert regions["documents"] == [{"region": "South", "manager": "Lee"}, {"region": "North", "manager": "Kim"}]


# ---------------------------------------------------------------- the real HR export (regression)

def _direct():
    raw = [[c.strip() for c in r] for r in csv.reader(io.StringIO(text_of(REAL.read_bytes())))]
    header = raw[1]
    tables = {}
    for start in [i for i, cell in enumerate(header[:19]) if cell and (i == 0 or header[i - 1] == "")]:
        tables[header[start]] = [(r[start], int(r[start + 1]), int(r[start + 2]))
                                 for r in raw[2:] if len(r) > start and r[start]]
    return tables


@pytest.mark.skipif(not REAL.exists(), reason="real HR export not present")
def test_real_export_workday_counts_and_no_invented_us_split(clients):  # noqa: F811
    from backend.langchain_agent import execute_mongodb_query

    expected = _direct()
    assert upload(clients["owner"], REAL.name, REAL.read_bytes()).status_code == 201
    store = data_catalog.db["hr_software_counts"]
    workday = {r[0]: r for r in expected["Tech Installed"] if re.match(r"workday\b", r[0], re.I)}
    stored = {d["name"]: (d["name"], d["companies"], d["contacts"])
              for d in store.find({"type": "Tech Installed", "name": {"$regex": "^workday", "$options": "i"}})}
    assert stored == workday and len(workday) == 16  # Workday and its 15 modules, each with its own counts
    assert stored["Workday"] == ("Workday", 13380, 87565)
    for kind in ("Industry", "Country", "Employee Size", "Annual Revenue"):
        rows = list(store.find({"type": kind}, {"_id": 0, "name": 1, "companies": 1, "contacts": 1}))
        assert [(r["name"], r["companies"], r["contacts"]) for r in rows] == expected[kind], kind
    # Every breakdown, summed within itself, matches the file (and is never added across tables).
    for kind, rows in expected.items():
        total = execute_mongodb_query({"collection": "hr_software_counts", "operation": "aggregate", "pipeline": [
            {"$match": {"type": kind}}, {"$group": {"_id": None, "c": {"$sum": "$companies"}}}]})[0]["c"]
        assert total == sum(r[1] for r in rows), kind

    query = {"collection": "hr_software_counts", "operation": "find",
             "filters": {"type": "Tech Installed", "name": "Workday"}}
    note = crossed_breakdowns("Which US companies use Workday?", query)
    us = next(r for r in expected["Country"] if r[0] == "United States")
    assert "Workday (Tech Installed): 13,380 companies, 87,565 contacts" in note
    assert f"United States (Country): {us[1]:,} companies, {us[2]:,} contacts" in note
    assert "cannot be answered" in note
    assert "not available" in summary_limitation("Which US companies use Workday?", query)


def test_planner_refusal_for_a_crossed_question_shows_the_separate_counts(clients, monkeypatch):  # noqa: F811
    """The planner may refuse 'Workday companies in the US' outright: the reply still gives what the file holds."""

    from dataclasses import replace

    from backend import chat_service, langchain_agent
    from backend.schema_discovery import clear_schema_cache
    from tests.conftest import sse_events

    assert upload(clients["owner"], "hr_counts.csv", LAYOUT).status_code == 201
    clear_schema_cache()
    monkeypatch.setattr(chat_service, "settings",
                        replace(chat_service.settings, jev_enabled=False, openrouter_api_key="test-key"))
    monkeypatch.setattr(langchain_agent, "is_database_question", lambda q: True)
    monkeypatch.setattr(langchain_agent, "generate_database_query",
                        lambda q, repair=None: {"unanswerable": "Workday companies in the United States"})

    async def must_not_run(*args, **kwargs):
        raise AssertionError("the answer model should not run")
        yield ""

    monkeypatch.setattr(chat_service, "stream_openui", must_not_run)
    body = {"messages": [{"role": "user", "content": "How many Workday companies are in the US?"}]}
    with clients["owner"].stream("POST", "/api/chat", json=body) as response:
        events = sse_events(response)
    text = "".join(e.get("delta", "") for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    assert "cannot be answered" in text and "not estimated" in text
    assert "Workday (Tech Installed): 900 companies" in text and "United States (Country): 1,200 companies" in text


# ---------------------------------------------------------------- semi-structured JSON

def test_semi_structured_json_is_flattened_into_readable_columns():
    import json

    payload = {"meta": {"source": "crm", "exported": "2026-12-01"}, "data": [
        {"id": 1, "company": {"name": "Acme Corp", "hq": {"country": "India"}}, "tags": ["saas", "b2b"],
         "revenue": 1200000, "contacts": [{"email": "a@acme.example"}, {"email": "b@acme.example"}],
         "people": [{"name": "Ann", "role": "CTO"}]},
        {"id": 2, "company": {"name": "Beta GmbH", "hq": {"country": "Germany"}}, "tags": [], "revenue": "950,000"},
        {"id": 3, "company": {"name": "Gamma Ltd"}, "revenue": None, "note": "added later"},
    ]}
    parsed = _parse("crm.json", json.dumps(payload))
    docs = parsed["documents"]
    assert len(docs) == 3  # the record list inside the wrapper, not the wrapper itself
    assert docs[0]["company_name"] == "Acme Corp" and docs[0]["company_hq_country"] == "India"  # nested -> columns
    assert docs[0]["tags"] == "saas, b2b"
    assert docs[0]["contacts"] == "a@acme.example; b@acme.example"  # list of objects: never Python syntax
    assert docs[0]["people"] == "name: Ann, role: CTO"
    assert "tags" not in docs[1]  # an empty list is no value
    assert docs[1]["revenue"] == 950000  # "950,000" read as a number
    assert "note" in {c["name"] for c in parsed["columns"]}  # a key only some records have still becomes a column
    assert all("{" not in str(v) for doc in docs for v in doc.values())
    meanings = _meanings(parsed)
    assert meanings["company_hq_country"]["semantic"] == "country"
    assert meanings["company_name"]["semantic"] == "company_name"


def test_json_lines_with_a_broken_line_names_the_line():
    good = data_catalog.parse_upload("events.jsonl", b'{"a": 1}\n{"a": 2, "b": {"c": "x"}}\n')
    assert [d.get("b_c") for d in good["documents"]] == [None, "x"]
    with pytest.raises(Exception) as error:
        data_catalog.parse_upload("events.jsonl", b'{"a": 1}\n{"a": 2\n')
    assert "Line 2" in str(getattr(error.value, "detail", error.value))


# ---------------------------------------------------------------- ambiguous columns

def _first_meaning(text):
    parsed = _parse("ambiguous.csv", text)
    return semantic_mapping.suggest(parsed["columns"], parsed["documents"])["columns"][0]


def test_a_name_column_of_regions_is_a_region_not_a_company():
    column = _first_meaning("Name,Units\n" + "\n".join(f"{['North', 'South', 'East', 'West', 'EMEA'][i % 5]},{i}"
                                                       for i in range(12)) + "\n")
    assert column["semantic"] == "region" and column["status"] == "suggested"


def test_a_name_column_of_repeating_categories_is_left_for_a_person():
    column = _first_meaning("Name,Units\n" + "\n".join(f"{['Gold', 'Silver', 'Bronze'][i % 3]},{i}" for i in range(12)) + "\n")
    assert column["status"] == "needs_review" and column["confidence"] < semantic_mapping.REVIEW_BELOW
    assert "like a category" in column["reasons"][-1]


def test_a_name_column_of_companies_is_still_a_company():
    column = _first_meaning("Name,Employees\n" + "\n".join(f"Company {i} Ltd,{i}" for i in range(12)) + "\n")
    assert column["semantic"] == "company_name" and column["status"] == "suggested"


@pytest.mark.parametrize("header,values", [
    ("Value", ["12", "7", "12", "3", "5"]),     # amount? score? count?
    ("Code", ["A1", "B2", "A1", "C3", "D4"]),   # repeats, so not an identifier
    ("Status", ["1", "0", "1", "1", "0"]),      # numbers with no clear meaning
])
def test_vague_headers_are_marked_for_review(header, values):
    column = _first_meaning(f"{header},Other\n" + "\n".join(f"{v},x{i}" for i, v in enumerate(values)) + "\n")
    assert column["status"] == "needs_review", column


# ---------------------------------------------------------------- related tables

def test_related_tables_report_coverage_and_cardinality_and_are_never_joined(clients):  # noqa: F811
    from backend import datacard_extras

    accounts = "Company Name,Country\nAcme Corp,India\nBeta GmbH,Germany\nGamma Ltd,France\nDelta SA,Spain\nEpsilon BV,Netherlands\n"
    orders = ("Company Name,Order Value\n" + "Acme Corp,10\nAcme Corp,20\nBeta GmbH,5\nZeta Oy,7\nZeta Oy,9\nEta AB,3\n")
    assert upload(clients["owner"], "accounts.csv", accounts.encode(), name="rel_accounts").status_code == 201
    assert upload(clients["owner"], "orders.csv", orders.encode(), name="rel_orders").status_code == 201
    mapping = semantic_mapping.latest("rel_accounts")
    found = {r["dataset"]: r for r in datacard_extras.related("rel_accounts", mapping, {"rel_accounts", "rel_orders"})}
    link = found["rel_orders"]["links"][0]
    assert link["shared_values"] == 2  # Acme Corp and Beta GmbH
    assert link["coverage"] == {"this": 0.4, "other": 0.5}  # 2 of 5 accounts, 2 of 4 ordering companies
    assert link["cardinality"] == "one-to-many"  # each account once, orders repeat companies
    assert link["joined"] is False and "repeats" in link["note"]
    # Over HTTP: the person who can read both sees the link; nobody else sees the card.
    card = clients["owner"].get("/api/catalog/rel_accounts/card").json()
    assert any(r["dataset"] == "rel_orders" for r in card["related"])
    assert clients["other"].get("/api/catalog/rel_accounts/card").status_code in (403, 404)
