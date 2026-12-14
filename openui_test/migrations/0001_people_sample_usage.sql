-- Usage record for every five-person people sample (people-sample.mjs).
-- One row per request: written as "pending" before the paid treg call and
-- settled afterwards, so a call is never made without its record.
-- cost_micro is integer micro-USD from X-Treg-Cost-Micro (NULL: not metered or unknown).
CREATE TABLE IF NOT EXISTS people_sample_usage (
  id                  TEXT PRIMARY KEY,
  timestamp           TEXT NOT NULL,
  user_id             TEXT NOT NULL,
  search_criteria     TEXT NOT NULL,
  endpoint_id         TEXT NOT NULL,
  rows_returned       INTEGER NOT NULL DEFAULT 0,
  treg_call_id        TEXT,
  cost_micro          INTEGER,
  original_cost_micro INTEGER,
  cost_state          TEXT NOT NULL DEFAULT 'none',
  status              TEXT NOT NULL,
  error_code          TEXT,
  idempotency_key     TEXT,
  duration_ms         INTEGER
);

CREATE INDEX IF NOT EXISTS people_sample_usage_user_time ON people_sample_usage (user_id, timestamp);
CREATE INDEX IF NOT EXISTS people_sample_usage_call ON people_sample_usage (treg_call_id);
