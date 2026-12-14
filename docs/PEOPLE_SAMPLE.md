# Five-person people sample (treg)

After a database answer, the result card has a **Five-person sample** button.
It opens a side sheet that searches an external people directory for five people
who match the answer's filters (job title, seniority, department, country,
company size, company domain).

The search runs only in the Cloudflare Worker. The browser never sees the token,
the provider's raw response or any cost figures.

## How it works

```
browser ── POST /api/people-sample {criteria, idempotency_key}
   │
   ▼
Cloudflare Worker (openui_test/people-sample.mjs)
   1. same-origin check, then the signed-in user from GET /api/session (backend)
   2. criteria checked and turned into a treg request (pageSize is always 5)
   3. per-user rate limit (PEOPLE_SAMPLE_PER_10_MIN, PEOPLE_SAMPLE_PER_DAY)
   3b. catalog check: GET https://treg.to/catalog/search?q=companyenrich people search
       (then q=people), no token. The entry with id companyenrich.people.search must
       be listed, not superseded, and its price for 5 people (cost.usd_default x 5,
       about $0.098) must be at or under TREG_MAX_COST_USD. Otherwise no call
       (status catalog_unavailable or price_over_limit). Cached for an hour.
   4. a "pending" row in D1 (PEOPLE_USAGE_DB); no row, no call
   5. POST https://treg.to/call/<id returned by the catalog>
        X-Treg-Token: <TREG_API_TOKEN secret>
        X-Treg-Meta: customer=<user id>
        X-Treg-Route-Max-Cost: <TREG_MAX_COST_USD>
        Idempotency-Key: sha256(user | browser key | criteria)
   6. the row is settled with X-Treg-Call-Id, X-Treg-Cost-Micro,
      X-Treg-Original-Cost-Micro, rows returned, status and error code
   7. the browser gets only the people's public fields
```

Where the criteria come from: `openui_test/src/lib/people-criteria.ts` reads them
from the answer's verified query. The person can remove criteria but cannot type
new ones. **Industry is not applied**, because the provider has no industry
filter; the sheet says so.

## Errors

| Treg answer | What the person sees | Stored `status` |
|---|---|---|
| 200 with people | the people | `success` |
| 200, no people | "No people match these criteria…" | `empty` |
| `tag_blocked` (403) | "People search is turned off for your account." | `customer_blocked` |
| `tag_spend_cap_reached` (429) | "You have reached today's people-search limit…" | `customer_budget` |
| `route_max_cost` (402) | "This search would cost more than the allowed limit…" | `cost_limit` |
| `insufficient_balance`, `funds_required`, `own_key_required`, `platform_daily_cap_reached` | "People search is temporarily unavailable." (no billing details, ever) | `team_unavailable` |
| busy / provider rate limit / 503 | "The people-search service is busy…" | `busy` |
| provider failure (`X-Treg-Upstream-Failed`) | "The data provider did not answer…" | `provider_error` |
| network error or 25 s timeout (after one retry with the same key) | "could not be loaded" | `timeout` |
| bad token (401) | "People search is not available right now." | `failed_auth` |
| our own per-user limit | "too many samples, try again later" | `rate_limited` (no call) |
| criteria we refuse | which criterion is wrong | `invalid_criteria` (no call) |
| no token or no database | "not available yet" | `not_configured` (no call) |

The provider's error text is stored as `error_code` only, never shown to the person.

A retry with the same idempotency key is replayed by treg and not charged again.
Those rows have `cost_state = replay`, with the first charge in
`original_cost_micro`.

## Setup (owner only, each step needs approval)

1. **Usage database** (Cloudflare D1):

   ```sh
   cd openui_test
   npx wrangler d1 create people-sample-usage
   ```

   Paste the printed `database_id` into the commented `d1_databases` block in
   **both** `openui_test/wrangler.jsonc` and the root `wrangler.jsonc`, then
   un-comment that block. Then apply the table:

   ```sh
   npx wrangler d1 migrations apply people-sample-usage --remote
   ```

2. **Token**: use a dedicated treg token from the project owner, never a
   personal one. It is stored as a Worker secret, never in a file or a var:

   ```sh
   npx wrangler secret put TREG_API_TOKEN
   ```

   (Deployments made before this change used the name `TREG_TOKEN`; it is still read.)
   `GET /api/people-sample/status` (signed in) shows whether the token and database are
   configured, the endpoint found in the catalog and its listed price.

3. **Ceilings** (optional `vars` in `wrangler.jsonc`; defaults shown):
   `TREG_MAX_COST_USD` "0.25" for each call, `PEOPLE_SAMPLE_PER_10_MIN` "5" and
   `PEOPLE_SAMPLE_PER_DAY` "30" for each user.

4. **Customer budgets in treg**: these are advisory, and a call can overshoot
   by its own cost.

   ```
   PUT https://treg.to/orgs/<org>/budgets/customer/<user id>   {"daily_cap_micro": 200000}
   ```

5. Deploy (`npm run cf:deploy`) only once the owner approves it. The first live
   search costs about **$0.098** (5 people × $0.0196). An empty result still
   costs 2 credits.

Until steps 1 and 2 are done, the Worker answers the feature with 503 ("not
available yet") and makes no call. In local `next dev` there is no Worker, so
the sheet says samples run only on the deployed site.

## Usage table

`openui_test/migrations/0001_people_sample_usage.sql` defines
`people_sample_usage` with these columns: `id, timestamp, user_id,
search_criteria, endpoint_id, rows_returned, treg_call_id, cost_micro,
original_cost_micro, cost_state, status, error_code, idempotency_key,
duration_ms`.

A signed-in person can read their own last 50 rows (without `user_id` or the
key) at `GET /api/people-sample/usage`.

## Reconciling with treg's ledger

Treg's ledger groups spend by the `customer` tag that each call carries:

```
GET https://treg.to/orgs/<org>/usage/by-tag?key=customer&days=30
→ { rows: [{ value, cost_micro, calls }], attributed_micro, unattributed_micro, total_micro }
```

Check these three things:

1. `attributed_micro + unattributed_micro == total_micro`.
2. For each user: `SELECT user_id, SUM(cost_micro), COUNT(*) FROM people_sample_usage WHERE timestamp >= <30 days ago> AND cost_micro IS NOT NULL GROUP BY user_id` matches that user's row in the ledger.
3. `unattributed_micro` should be 0 for this app. Any amount there came from a
   call without the tag, which means some other client is using the same token.

A row with `cost_state = not_metered` (treg sent no cost header) or
`pending_async` has no settled cost. Look it up by `treg_call_id`.

## Tests

`openui_test/tests/people-sample.test.mjs` runs the Worker module against a
fake D1 (Node's built-in SQLite, using the real migration) and a fake treg.
It never calls the real provider. Run it with `npm run test:unit`.

Not tested yet: a live call. That needs the token and the owner's approval of
the cost above.
