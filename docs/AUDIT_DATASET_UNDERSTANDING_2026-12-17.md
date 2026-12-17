# Audit: dataset understanding, mapping and answer accuracy (2026-12-17)

Branch `feature/data-platform-foundation`. Nothing was pushed or deployed.

## 1. What was inspected

| Area | Files |
|---|---|
| Ingestion pipeline | `backend/data_catalog.py` (read → extract → standardize → quality report → store), `backend/table_structure.py` (layout detection) |
| Column meaning | `backend/semantic_mapping.py` (name rules, value evidence, confidence, review, stored versions) |
| Planning and answers | `backend/langchain_agent.py` (planner notes, verified context), `backend/chat_service.py`, `backend/query_repair.py`, `backend/value_check.py` |
| Insights and cards | `backend/analytics.py` (`answer_analysis`, `_summary_card`), `backend/result_summary.py` (KPI cards, follow-ups) |
| Provenance | `backend/provenance.py` |
| JEV | `backend/jev_router.py` |
| Frontend | `openui_test/src/components` (answers, result workspace, charts, mapping UI, explorer), CSS width limits |
| Tests | 43 backend test files and 54 frontend unit tests, run before and after the changes |

Every sample file on this machine was run through the importer and the mapper:
- `hr_software_counts_20261203.csv`
- `CRM_Datacard.xlsx`
- `0000_Sample_Tech_CRM.xlsx`
- `CompletionReport-2025.csv`
- `Shree Deep - Samples VAF's.xlsx` (6 sheets)
- `Technology Datacard.xlsx` (8 sheets, up to 105,767 rows)
- `span_companies.csv`

## 2. Already working (kept as it is)

- **Layout detection:** generated header rows, side-by-side and stacked tables, title rows, repeated headers, helper twin columns, total rows, stray cells. Each skipped item is logged with its file position.
- **One dataset per upload.** A file of several count tables becomes a long `Type | Name | counts` table, partitioned by `type`.
- **Lineage:** file row numbers, column ranges and source rows for every record.
- **Mapping:** confidence, reasons, `needs_review` status, manual correction and stored versions. The upload UI shows the original header, the field, the type, the confidence and the status.
- **Safe answers:**
  - Only validated read-only queries run.
  - A filter value that is not in the data gives an explicit "not in the data" answer.
  - A field that does not exist gives "This data doesn't contain that".
  - Asking for names from summary tables adds a limitation note.
- **Provenance panel:** file, sheet, table range, columns, filters and calculation.
- **Interface:** a full-page Data explorer with server-side CSV/Excel export, and follow-up chips.
- **JEV (OpenRouter decisions API):** used only for question routing, with the schema summary in its state. It has no column-mapping API in this code base. Mapping stays deterministic and no file contents go to an LLM during import. This was not changed.

## 3. Problems found (all reproduced before fixing)

| # | Problem | Effect |
|---|---|---|
| 1 | The data card for an answer about one product said "Across the file, companies are most often in United States (Country, 52%)…" | Read as "52% of Workday's companies are in the US": an unsupported combination of independent breakdowns |
| 2 | No check for questions that combine two separate breakdowns ("Which US companies use Workday?", "How many Workday companies are in the US?") | The answer depended on the model noticing it, and the planner sometimes refused with no counts shown |
| 3 | The `Name` column of a multi-table file was suggested as **Company name** (0.75, "suggested") | It holds software, countries and industries; the mapping was wrong |
| 4 | `#Company` was stored as the field `company` | A count field named like a company-name field |
| 5 | Count columns (`Companies`, `# of companies`, `#Company`) were only "Numeric measure, needs review" | Their meaning, "how many", was not recognised |
| 6 | A word-boundary bug in the percentage rule: "ratio" matched inside "du**ratio**n" | `Learning activity - Duration` was suggested as a percentage |
| 7 | The quality report said "N row(s) repeat a company already listed" for summary tables | Wrong message: the rows are products and countries. The real problem was missed: **CRM_Datacard lists "Salesforce" twice in its software table (rows 3 and 14: 563,867 vs 10,850 companies)** |
| 8 | Pre-aggregated tables with several label columns (Technology Datacard: technology × category × sub category × country × region with `#Company`) were treated as individual records | "Which companies use X?" would have returned count rows as if they were companies, with no limitation |
| 9 | One empty column inside an ordinary table split it into two "independent tables" | A plain file with an empty column B became a `Type/Name` long table |
| 10 | A title line above a two-column table became the header | Columns were named after the title |
| 11 | On summary answers, KPI cards showed "Average companies" and follow-ups offered "average … per type" | These averages mix overlapping counts and mean nothing |
| 12 | The chat's CSV export downloads only the rows held in the chat (at most 100) with no notice | Looked like a full export |
| 13 | The chat thread is capped at 880px by the OpenUI library; the upload mapping list sits in a 420px scroll box | Result cards and previews use about half of a wide screen |
| 14 | `test_meeting_booking` depends on the time of day (fails after about 10:00 UTC) | Flaky, unrelated to the app code |

## 4. Changes made

| File | Change |
|---|---|
| `backend/analytics.py` | The data-card headline and note say the other breakdowns cover **all** companies in the file, "not only Workday", and that their shares must not be applied to it (#1) |
| `backend/langchain_agent.py` | The answer writer's verified context marks the other tables as covering all rows and adds a rule against applying their shares (#1). Added a planner note for cross-tab summaries (#8) |
| `backend/chat_service.py` | New `crossed_breakdowns()` (#2). It finds labels from two different tables of one file in the question (whole labels; places through `geo`, so "US" → United States but not the pronoun "us"; one distinctive word for small tables such as industries), then states the limitation and gives each label's own counts, read from the stored rows. It is used both for answered queries and when the planner refuses. `summary_limitation` names every label column of a cross-tab |
| `backend/data_catalog.py` | `#X` becomes `x_count` (#4). The long table's columns carry roles (`partition`, `label`, `measure`), which are stored with the dataset (#3). Summary-aware quality check that names repeated labels per table (#7). `table_shape` detects cross-tab summaries (`cross_tab`, `grain`, `count_measures`) (#8). Two-column title rows (#10) |
| `backend/table_structure.py` | Blocks split by empty columns count as separate tables only on evidence: repeated measure headers, or tables that end on different rows. A single leading column joins the next block (#9) |
| `backend/semantic_mapping.py` | New meaning `entity_count` ("Count of companies / contacts / records") (#5). Type/Name get their meaning from the layout (#3). The percentage rule uses word boundaries (#6) |
| `backend/result_summary.py` | Summary datasets: "Highest X for <label>" instead of averages (#11). Follow-ups for multi-table files stay within one table: top 10, compare, other breakdowns on their own. No averages on count rows |
| `openui_test/src/components/query-inspector.tsx`, `query-results.tsx` | Export from the chat says when it holds only the shown rows and points to the Data explorer for every row (#12) |
| `openui_test/src/app/admin.css`, `upload.css` | Chat thread up to 1120px (same as the full-page answer view). The mapping list uses the window height (#13) |
| `tests/test_meeting_booking.py` | Picks the first day with two free slots (#14) |
| `tests/test_table_structure.py` | Headline assertion updated to the corrected wording |
| `tests/test_dataset_understanding.py` (new, 20 tests) | Count headers, count meanings, the duration rule, Type/Name meaning, repeated labels, cross-tab vs records (company list, sales file), refusal of names for cross-tabs, crossed breakdowns (US / Workday, industry word, pronoun "us"), summary KPIs and follow-ups, messy file (empty rows and columns, missing values, duplicates, types), multi-sheet Excel with a title row, real HR regression, planner-refusal path |

## 5. Tests executed

- **Before the changes:** backend `pytest`, 1 failure (`test_meeting_booking`, time-of-day, #14).
- **After the changes:** backend `pytest` **630 passed, 0 failed**. Frontend `npm test` (typecheck, eslint, 54 unit tests) **passed**. `npm run build` was not run (the machine's RAM limit is noted in earlier docs).
- **All sample files re-probed:** same rows and tables as before for every file. The 5 HR tables (555/10/10/8/8 rows) and the 5 CRM tables are unchanged. The Technology Datacard sheets are now summaries.
- **Real HR regression (automated):**
  - Workday 13,380 companies / 87,565 contacts.
  - All 16 Workday rows equal the file.
  - Industry, Country, Employee Size and Annual Revenue tables equal the file row by row.
  - Each table's total equals the file total (655,393 companies).
  - The crossed-breakdown note gives the US count from the file.
- **Live end to end** (real model through `/api/chat`, scratch database `qc_audit_scratch`, dropped afterwards). Every number was checked against the source CSV:

| Question | Answer |
|---|---|
| Which US companies use Workday? (HR file only) | Limitation: no names, and Tech/Country are separate tables; shows Workday 13,380 / 87,565 and United States 340,804 / 2,230,245 separately |
| How many Workday companies are in the United States? (HR file only) | The same limitation with separate counts; no estimate |
| How many companies use Workday? | 13,380 core, with the 15 modules listed |
| Which HR software has the most companies? | Indeed for Employers, 55,772 |
| → Which industries have the highest adoption? (same thread) | Professional & Business Services, 144,186; no Workday share invented |
| → Which of those companies are hiring HR professionals? | "This data doesn't contain that" |
| Which US companies use Workday? (span_companies also loaded) | 14 named companies from the record-level file (CSV: 14) |
| span_companies: more than 500 employees and Workday | 26 companies, 194,500 employees (CSV: same) |
| Average HR tech spend by deployment type | Hybrid 287,128.43 / Cloud 232,159.74 / SaaS 211,753.90 (CSV: same) |
| How many companies use Microsoft Office in Saudi Arabia? (Technology Datacard) | 18,879 (sum of matching cross-tab rows) |
| Which companies use Microsoft Office in Saudi Arabia? | Limitation: summary counts per Technology Type × … × Region, no names; the count is shown |

## 6. Remaining issues and recommendations (not done)

- **Project dashboard chart styles:** in `components/viz/charts.tsx` (project dashboard only), the kind "bar" is drawn as a bubble pack and "histogram" as a wave, with no value axis. Chat answers use real bars and histograms (`lab/answer-charts.tsx`). This looks like a deliberate visual style, so it was left for the owner to decide.
- **Overlapping counts:** "Share of all companies" for a product is its share of the *summed* product counts. In the HR file the sums of all five tables are equal (655,393), but in general one company may use several products. Wording it as "share of summed counts" needs an owner decision on the product language.
- **Tables per sheet:** one sheet with several tables is one dataset, but a multi-sheet Excel file is still imported one sheet per dataset (the existing design, `suggested_name` per sheet). No joins between datasets are made automatically. Relationship hints are only listed as candidate keys.
- **Matching labels:** the crossed-breakdown check matches labels in the question text. A label phrased very differently from the file (e.g. "HCM" for "Workday Human Capital Management") is not matched. The planner's own rules still apply then.
- **JEV:** it still routes questions only. Using it for mapping would send column samples to a provider; that is a business decision (privacy versus accuracy), and the deterministic checks would have to stay in either case.
- **Business conversion features:** the sample offer appears only on request, booking only on request. These were reviewed and not changed.
- **Production readiness:** these changes are not deployed and are not claimed to be production-ready until they are reviewed and deployed by the owner.
