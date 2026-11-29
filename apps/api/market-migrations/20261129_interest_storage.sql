-- Private analytics storage on the existing, independent market database.
-- No accounting/security audit data, sessions or company records are copied.
CREATE SCHEMA IF NOT EXISTS analytics;
REVOKE ALL ON SCHEMA analytics FROM PUBLIC;

CREATE TABLE analytics.interest_events (
  id BIGSERIAL PRIMARY KEY,
  event_uuid UUID NOT NULL UNIQUE,
  subject_key TEXT NOT NULL,
  actor_id INTEGER,
  visitor_id UUID,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'page',
  target_id INTEGER NOT NULL DEFAULT 0,
  dimension_text TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  pathname TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX interest_events_date_idx ON analytics.interest_events(occurred_at,id);
CREATE INDEX interest_events_subject_date_idx ON analytics.interest_events(subject_key,occurred_at DESC);
CREATE INDEX interest_events_action_date_idx ON analytics.interest_events(action,occurred_at DESC);

CREATE TABLE analytics.interest_totals (
  subject_key TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL DEFAULT 0,
  dimension_text TEXT NOT NULL DEFAULT '',
  pathname TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  total BIGINT NOT NULL DEFAULT 0,
  first_at TIMESTAMPTZ NOT NULL,
  last_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(subject_key,action,target_type,target_id,dimension_text,pathname)
);
CREATE INDEX interest_totals_action_idx ON analytics.interest_totals(action,total DESC);
CREATE INDEX interest_totals_subject_idx ON analytics.interest_totals(subject_key,action);

CREATE TABLE analytics.interest_first_events (
  subject_key TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  pathname TEXT NOT NULL,
  event_uuid UUID NOT NULL,
  actor_id INTEGER,
  visitor_id UUID,
  dimension_text TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(subject_key,action,target_type,target_id,pathname)
);

CREATE TABLE analytics.interest_storage_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
  run_id UUID NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK(phase IN('copying','active')),
  verified_manifest JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at TIMESTAMPTZ
);
CREATE TABLE analytics.interest_storage_batches (
  run_id UUID NOT NULL REFERENCES analytics.interest_storage_state(run_id),
  table_name TEXT NOT NULL CHECK(table_name IN('interest_events','interest_totals','interest_first_events')),
  batch_offset BIGINT NOT NULL CHECK(batch_offset>=0),
  row_count INTEGER NOT NULL CHECK(row_count BETWEEN 1 AND 1000),
  digest TEXT NOT NULL,
  PRIMARY KEY(run_id,table_name,batch_offset)
);
REVOKE ALL ON ALL TABLES IN SCHEMA analytics FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA analytics FROM PUBLIC;
