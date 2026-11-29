-- Daily summaries and permanent operator summaries on the isolated market DB.
-- Existing general lifetime totals remain authoritative and are never rebuilt.
CREATE TABLE analytics.interest_daily (
  activity_day DATE NOT NULL,
  subject_key TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL DEFAULT 0,
  dimension_text TEXT NOT NULL DEFAULT '',
  pathname TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  total BIGINT NOT NULL DEFAULT 0 CHECK(total>=0),
  first_at TIMESTAMPTZ NOT NULL,
  last_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(activity_day,subject_key,action,target_type,target_id,dimension_text,pathname)
);
CREATE INDEX interest_daily_subject_day_idx ON analytics.interest_daily(subject_key,activity_day);
CREATE INDEX interest_daily_action_day_idx ON analytics.interest_daily(action,activity_day);

ALTER TABLE analytics.interest_events
  ADD COLUMN summary_version SMALLINT NOT NULL DEFAULT 0 CHECK(summary_version IN(0,1));
CREATE INDEX interest_events_summary_pending_idx ON analytics.interest_events(id) WHERE summary_version=0;

CREATE TABLE analytics.interest_summary_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
  version SMALLINT NOT NULL DEFAULT 1 CHECK(version=1),
  ready BOOLEAN NOT NULL DEFAULT FALSE,
  backfilled_events BIGINT NOT NULL DEFAULT 0 CHECK(backfilled_events>=0),
  coverage_start_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);
INSERT INTO analytics.interest_summary_state(singleton,coverage_start_at)
  SELECT TRUE,min(occurred_at) FROM analytics.interest_events;

-- Historical tagged rows should normally contain JSON. A damaged old label
-- must remain distinguishable and must not prevent all history from backfilling.
CREATE FUNCTION analytics.interest_operator_context(value TEXT) RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE parsed JSONB;
BEGIN
  parsed := value::jsonb;
  IF jsonb_typeof(parsed)='object' THEN RETURN parsed; END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_text_representation THEN RETURN NULL;
END;
$$;

CREATE FUNCTION analytics.interest_summary_dimension(event_action TEXT,dimension TEXT,event_label TEXT)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE context JSONB;
BEGIN
  IF event_action<>'operator_activity' THEN RETURN dimension; END IF;
  context := analytics.interest_operator_context(event_label);
  RETURN jsonb_build_array(dimension,context->>'detailKey',context->>'searchText',
    context->'employeeId',CASE WHEN context IS NULL THEN event_label ELSE NULL END)::text;
END;
$$;

-- Used identically by live INSERT transition rows and locked historical batches.
-- All upserts acquire their dimension keys in the same order.
CREATE FUNCTION analytics.apply_interest_summaries(events analytics.interest_events[]) RETURNS BIGINT
LANGUAGE plpgsql AS $$
DECLARE event_count BIGINT := COALESCE(cardinality(events),0);
BEGIN
  IF event_count=0 THEN RETURN 0; END IF;

  INSERT INTO analytics.interest_daily AS existing(
    activity_day,subject_key,action,target_type,target_id,dimension_text,pathname,label,total,first_at,last_at)
  SELECT (e.occurred_at AT TIME ZONE 'Asia/Aden')::date,e.subject_key,e.action,e.target_type,e.target_id,
    analytics.interest_summary_dimension(e.action,e.dimension_text,e.label),e.pathname,
    COALESCE((array_agg(e.label ORDER BY e.occurred_at DESC,e.event_uuid) FILTER(WHERE e.label<>''))[1],''),
    count(*),min(e.occurred_at),max(e.occurred_at)
  FROM unnest(events) e
  GROUP BY 1,2,3,4,5,6,7
  ORDER BY 1,2,3,4,5,6,7
  ON CONFLICT(activity_day,subject_key,action,target_type,target_id,dimension_text,pathname) DO UPDATE SET
    total=existing.total+EXCLUDED.total,
    first_at=LEAST(existing.first_at,EXCLUDED.first_at),
    last_at=GREATEST(existing.last_at,EXCLUDED.last_at),
    label=CASE WHEN EXCLUDED.label<>'' AND EXCLUDED.last_at>=existing.last_at THEN EXCLUDED.label ELSE existing.label END;

  -- The general CTE writer still owns all non-operator lifetime rows.
  INSERT INTO analytics.interest_totals AS existing(
    subject_key,action,target_type,target_id,dimension_text,pathname,label,total,first_at,last_at)
  SELECT e.subject_key,e.action,e.target_type,e.target_id,
    analytics.interest_summary_dimension(e.action,e.dimension_text,e.label),e.pathname,
    COALESCE((array_agg(e.label ORDER BY e.occurred_at DESC,e.event_uuid) FILTER(WHERE e.label<>''))[1],''),
    count(*),min(e.occurred_at),max(e.occurred_at)
  FROM unnest(events) e WHERE e.action='operator_activity'
  GROUP BY 1,2,3,4,5,6
  ORDER BY 1,2,3,4,5,6
  ON CONFLICT(subject_key,action,target_type,target_id,dimension_text,pathname) DO UPDATE SET
    total=existing.total+EXCLUDED.total,
    first_at=LEAST(existing.first_at,EXCLUDED.first_at),
    last_at=GREATEST(existing.last_at,EXCLUDED.last_at),
    label=CASE WHEN EXCLUDED.label<>'' AND EXCLUDED.last_at>=existing.last_at THEN EXCLUDED.label ELSE existing.label END;

  INSERT INTO analytics.interest_first_events AS existing(
    subject_key,action,target_type,target_id,pathname,event_uuid,actor_id,visitor_id,dimension_text,label,occurred_at)
  SELECT DISTINCT ON(e.subject_key,e.action,e.target_type,e.target_id,e.pathname)
    e.subject_key,e.action,e.target_type,e.target_id,e.pathname,e.event_uuid,e.actor_id,e.visitor_id,
    analytics.interest_summary_dimension(e.action,e.dimension_text,e.label),e.label,e.occurred_at
  FROM unnest(events) e WHERE e.action='operator_activity'
  ORDER BY e.subject_key,e.action,e.target_type,e.target_id,e.pathname,e.occurred_at,e.event_uuid
  ON CONFLICT(subject_key,action,target_type,target_id,pathname) DO UPDATE SET
    event_uuid=EXCLUDED.event_uuid,actor_id=EXCLUDED.actor_id,visitor_id=EXCLUDED.visitor_id,
    dimension_text=EXCLUDED.dimension_text,label=EXCLUDED.label,occurred_at=EXCLUDED.occurred_at
  WHERE EXCLUDED.occurred_at<existing.occurred_at;

  RETURN event_count;
END;
$$;

CREATE FUNCTION analytics.mark_new_interest_summary() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.summary_version := CASE WHEN EXISTS(
    SELECT 1 FROM analytics.interest_storage_state WHERE singleton AND phase='active'
  ) THEN 1 ELSE 0 END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER interest_events_summary_marker BEFORE INSERT ON analytics.interest_events
  FOR EACH ROW EXECUTE FUNCTION analytics.mark_new_interest_summary();

CREATE FUNCTION analytics.summarize_inserted_interest_events() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE events analytics.interest_events[];
BEGIN
  SELECT array_agg(e::analytics.interest_events ORDER BY e.id) INTO events
    FROM inserted_interest_events e WHERE e.summary_version=1;
  PERFORM analytics.apply_interest_summaries(events);
  RETURN NULL;
END;
$$;
-- Transition rows contain only rows actually inserted. BEFORE INSERT may run
-- for a conflicting UUID, but ON CONFLICT DO NOTHING cannot increment summaries.
CREATE TRIGGER interest_events_summarize_insert AFTER INSERT ON analytics.interest_events
  REFERENCING NEW TABLE AS inserted_interest_events
  FOR EACH STATEMENT EXECUTE FUNCTION analytics.summarize_inserted_interest_events();

CREATE FUNCTION analytics.backfill_interest_daily(batch_size INTEGER) RETURNS BIGINT
LANGUAGE plpgsql AS $$
DECLARE events analytics.interest_events[]; processed BIGINT := 0; marked BIGINT;
BEGIN
  IF batch_size<1 OR batch_size>1000 THEN RAISE EXCEPTION 'Invalid interest summary batch size'; END IF;
  IF NOT EXISTS(SELECT 1 FROM analytics.interest_storage_state WHERE singleton AND phase='active') THEN
    RAISE EXCEPTION 'Interest storage must be active before summary backfill' USING ERRCODE='55000';
  END IF;

  SELECT array_agg(e::analytics.interest_events ORDER BY e.id) INTO events FROM (
    SELECT * FROM analytics.interest_events WHERE summary_version=0
    ORDER BY id LIMIT batch_size FOR UPDATE SKIP LOCKED
  ) e;
  processed := analytics.apply_interest_summaries(events);
  IF processed>0 THEN
    UPDATE analytics.interest_events SET summary_version=1
      WHERE id IN(SELECT (e).id FROM unnest(events) e) AND summary_version=0;
    GET DIAGNOSTICS marked = ROW_COUNT;
    IF marked<>processed THEN RAISE EXCEPTION 'Interest summary marker mismatch'; END IF;
  END IF;
  UPDATE analytics.interest_summary_state SET
    backfilled_events=backfilled_events+processed,started_at=COALESCE(started_at,now()),
    coverage_start_at=LEAST(coverage_start_at,(SELECT min(e.occurred_at) FROM unnest(events) e))
    WHERE singleton;
  -- Current live inserts enter at version 1 and are summarized in their own
  -- transaction; no future unsummarized row can race this readiness transition.
  IF NOT EXISTS(SELECT 1 FROM analytics.interest_events WHERE summary_version=0) THEN
    UPDATE analytics.interest_summary_state SET ready=TRUE,completed_at=COALESCE(completed_at,now()) WHERE singleton;
  END IF;
  RETURN processed;
END;
$$;

-- Protect against an old process running its former retention DELETE during a
-- rolling deployment, as well as accidental deletion before complete backfill.
CREATE FUNCTION analytics.guard_interest_summary_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM removed_interest_events) AND (
    NOT EXISTS(SELECT 1 FROM analytics.interest_summary_state WHERE singleton AND ready)
    OR EXISTS(SELECT 1 FROM removed_interest_events WHERE summary_version<>1)
  ) THEN
    RAISE EXCEPTION 'Interest details cannot be deleted before their permanent summaries are ready'
      USING ERRCODE='55000';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER interest_events_summary_delete_guard AFTER DELETE ON analytics.interest_events
  REFERENCING OLD TABLE AS removed_interest_events
  FOR EACH STATEMENT EXECUTE FUNCTION analytics.guard_interest_summary_delete();

REVOKE ALL ON analytics.interest_daily,analytics.interest_summary_state FROM PUBLIC;
REVOKE ALL ON FUNCTION analytics.apply_interest_summaries(analytics.interest_events[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION analytics.backfill_interest_daily(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION analytics.mark_new_interest_summary() FROM PUBLIC;
REVOKE ALL ON FUNCTION analytics.summarize_inserted_interest_events() FROM PUBLIC;
REVOKE ALL ON FUNCTION analytics.guard_interest_summary_delete() FROM PUBLIC;
