-- One-way migration of behavioral analytics only. Financial/security audit is untouched.
-- Incoming events have a durable temporary inbox while the three source tables are frozen.
CREATE TABLE IF NOT EXISTS interest_storage_control (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  mode TEXT NOT NULL DEFAULT 'main' CHECK (mode IN ('main','copying','market')),
  run_id UUID,
  owner_id INTEGER,
  source_manifest JSONB,
  copied JSONB NOT NULL DEFAULT '{"interest_events":0,"interest_totals":0,"interest_first_events":0}',
  started_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO interest_storage_control(singleton) VALUES(TRUE) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS interest_pending_events (
  id BIGSERIAL PRIMARY KEY,
  event_uuid UUID NOT NULL UNIQUE,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS interest_pending_undelivered_idx
  ON interest_pending_events(id) WHERE delivered_at IS NULL;

-- A source writer holds the state row through COMMIT. The mode UPDATE therefore
-- waits for every in-flight write, including a legacy instance or retention job.
-- Take the snapshot only AFTER that UPDATE commits. No table lock is needed.
CREATE OR REPLACE FUNCTION guard_interest_source_write() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE storage_mode TEXT;
BEGIN
  EXECUTE format('SELECT mode FROM %I.interest_storage_control WHERE singleton FOR SHARE', TG_TABLE_SCHEMA)
    INTO storage_mode;
  IF storage_mode IS DISTINCT FROM 'main' THEN
    RAISE EXCEPTION 'Interest analytics source is frozen; use the configured storage'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER interest_events_source_guard BEFORE INSERT OR UPDATE OR DELETE
  ON interest_events FOR EACH ROW EXECUTE FUNCTION guard_interest_source_write();
CREATE TRIGGER interest_totals_source_guard BEFORE INSERT OR UPDATE OR DELETE
  ON interest_totals FOR EACH ROW EXECUTE FUNCTION guard_interest_source_write();
CREATE TRIGGER interest_first_source_guard BEFORE INSERT OR UPDATE OR DELETE
  ON interest_first_events FOR EACH ROW EXECUTE FUNCTION guard_interest_source_write();
