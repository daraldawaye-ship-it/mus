-- Derived metadata only; never modify the catalog, notes or company records.
CREATE TABLE market_medicine_importance (
  card_id integer PRIMARY KEY REFERENCES medicine_market_cards(id) ON DELETE CASCADE,
  score smallint NOT NULL DEFAULT 0,
  calculated_at timestamptz,
  next_check timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX market_medicine_importance_due ON market_medicine_importance(next_check,card_id);
CREATE TABLE market_importance_backfill (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  cursor_id integer NOT NULL DEFAULT 0,
  done boolean NOT NULL DEFAULT false
);
INSERT INTO market_importance_backfill DEFAULT VALUES;
CREATE TABLE market_importance_pharmacy_cards (card_id integer PRIMARY KEY);
CREATE TABLE market_importance_pharmacy_clock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  snapshot_at timestamptz NOT NULL
);

-- Keep all policy weights in one function. Bump due dates in bounded batches
-- when changing the policy; the daily reconciliation also revisits all cards.
CREATE FUNCTION market_importance_score(has_agent boolean, has_composition boolean, has_image boolean,
  prescription_count bigint, pharmacy_link boolean, administrative_weight integer, generic boolean)
RETURNS smallint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT (has_agent::int + has_composition::int + has_image::int
    + CASE WHEN prescription_count >= 3 THEN 2 WHEN prescription_count >= 1 THEN 1 ELSE 0 END
    + pharmacy_link::int + administrative_weight + 3 * generic::int)::smallint
$$;

CREATE FUNCTION market_importance_values(ids integer[]) RETURNS TABLE(card_id integer, score smallint)
LANGUAGE sql STABLE AS $$
  SELECT c.id, market_importance_score(a.id IS NOT NULL, p.id IS NOT NULL,
    COALESCE(NULLIF(btrim(c.data->>'image'),''),NULLIF(btrim(c.data->>'imageUrl'),'')) IS NOT NULL,
    (SELECT count(*) FROM (SELECT 1 FROM medicine_market_cards rx
      WHERE rx.kind='prescription' AND rx.status='published' AND NOT rx.archived
        AND market_prescription_medicine_ids(rx.data) @> ARRAY[c.id] LIMIT 3) AS matches),
    d.card_id IS NOT NULL,
    COALESCE((SELECT max(CASE WHEN n.notes LIKE '%(اهمية3)%' THEN 3
      WHEN n.notes LIKE '%(اهمية2)%' THEN 2 WHEN n.notes LIKE '%(اهمية1)%' THEN 1 ELSE 0 END)
      FROM market_owner_card_notes n WHERE n.card_id=c.id),0),
    COALESCE(market_ref(p.data->>'genericMedicineId')=c.id,false))
  FROM medicine_market_cards c
  LEFT JOIN medicine_market_cards a ON a.id=market_ref(c.data->>'agentId')
    AND a.kind='agent' AND a.status='published' AND NOT a.archived
  LEFT JOIN medicine_market_cards p ON p.id=market_ref(c.data->>'compositionId')
    AND p.kind='composition' AND p.status='published' AND NOT p.archived
  LEFT JOIN market_importance_pharmacy_cards d ON d.card_id=c.id
  WHERE c.id=ANY(ids) AND c.kind='medicine'
$$;

CREATE FUNCTION market_importance_enqueue(ids integer[]) RETURNS void LANGUAGE sql AS $$
  INSERT INTO market_medicine_importance(card_id)
  SELECT id FROM medicine_market_cards WHERE id=ANY(ids) AND kind='medicine' ORDER BY id
  ON CONFLICT(card_id) DO UPDATE SET next_check='-infinity'
    WHERE market_medicine_importance.next_check>'-infinity'
$$;

CREATE FUNCTION market_importance_card_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text := COALESCE(NEW.kind,OLD.kind);
BEGIN
  IF k='medicine' AND TG_OP<>'DELETE' THEN
    IF TG_OP='INSERT' OR (OLD.data->'agentId',OLD.data->'compositionId',OLD.data->'image',OLD.data->'imageUrl')
      IS DISTINCT FROM (NEW.data->'agentId',NEW.data->'compositionId',NEW.data->'image',NEW.data->'imageUrl') THEN
      PERFORM market_importance_enqueue(ARRAY[NEW.id]);
    END IF;
  ELSIF k='prescription' THEN
    IF TG_OP<>'UPDATE' OR (OLD.status,OLD.archived,OLD.data->'prescriptionLines')
      IS DISTINCT FROM (NEW.status,NEW.archived,NEW.data->'prescriptionLines') THEN
      PERFORM market_importance_enqueue(market_prescription_medicine_ids(OLD.data)||market_prescription_medicine_ids(NEW.data));
    END IF;
  ELSIF k IN ('agent','composition') THEN
    IF TG_OP<>'UPDATE' OR (OLD.status,OLD.archived,OLD.data->'genericMedicineId')
      IS DISTINCT FROM (NEW.status,NEW.archived,NEW.data->'genericMedicineId') THEN
      PERFORM market_importance_enqueue(ARRAY(SELECT id FROM medicine_market_cards WHERE kind='medicine'
        AND ((k='agent' AND market_ref(data->>'agentId')=COALESCE(NEW.id,OLD.id))
          OR (k='composition' AND market_ref(data->>'compositionId')=COALESCE(NEW.id,OLD.id)))));
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER market_importance_card_changed AFTER INSERT OR UPDATE OR DELETE ON medicine_market_cards
  FOR EACH ROW EXECUTE FUNCTION market_importance_card_changed();

CREATE FUNCTION market_importance_notes_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'UPDATE' OR OLD.notes IS DISTINCT FROM NEW.notes THEN
    PERFORM market_importance_enqueue(ARRAY[COALESCE(NEW.card_id,OLD.card_id)]);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER market_importance_notes_changed AFTER INSERT OR UPDATE OR DELETE ON market_owner_card_notes
  FOR EACH ROW EXECUTE FUNCTION market_importance_notes_changed();

CREATE FUNCTION market_importance_refresh(batch integer) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE ids integer[]; seed integer[]; after_id integer;
BEGIN
  SELECT array_agg(card_id) INTO ids FROM (
    SELECT card_id FROM market_medicine_importance
      WHERE next_check<=clock_timestamp() ORDER BY next_check,card_id LIMIT batch FOR UPDATE SKIP LOCKED
  ) AS due;
  IF ids IS NULL THEN
    SELECT cursor_id INTO after_id FROM market_importance_backfill WHERE NOT done FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN 0; END IF;
    SELECT array_agg(id ORDER BY id) INTO seed FROM (
      SELECT id FROM medicine_market_cards WHERE id>after_id AND kind='medicine' ORDER BY id LIMIT batch
    ) AS next_cards;
    IF seed IS NULL THEN UPDATE market_importance_backfill SET done=true; RETURN 0; END IF;
    UPDATE market_importance_backfill SET cursor_id=seed[array_length(seed,1)];
    INSERT INTO market_medicine_importance(card_id) SELECT unnest(seed) ON CONFLICT DO NOTHING;
    ids := seed;
  END IF;
  UPDATE market_medicine_importance i SET score=v.score,calculated_at=clock_timestamp(),
    next_check=clock_timestamp()+interval '24 hours'
    FROM market_importance_values(ids) v WHERE i.card_id=v.card_id;
  RETURN cardinality(ids);
END $$;

CREATE FUNCTION market_importance_pharmacy_snapshot(ids integer[], taken timestamptz) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE changed integer[];
BEGIN
  PERFORM pg_advisory_xact_lock(704885186037::bigint);
  IF EXISTS(SELECT 1 FROM market_importance_pharmacy_clock WHERE snapshot_at>=taken) THEN RETURN false; END IF;
  WITH removed AS (
    DELETE FROM market_importance_pharmacy_cards p WHERE NOT (p.card_id=ANY(ids)) RETURNING card_id
  ), added AS (
    INSERT INTO market_importance_pharmacy_cards SELECT DISTINCT unnest(ids) ON CONFLICT DO NOTHING RETURNING card_id
  ) SELECT array_agg(card_id) INTO changed FROM (
    SELECT card_id FROM removed UNION SELECT card_id FROM added
  ) AS delta;
  IF changed IS NOT NULL THEN PERFORM market_importance_enqueue(changed); END IF;
  INSERT INTO market_importance_pharmacy_clock(snapshot_at) VALUES(taken)
  ON CONFLICT(singleton) DO UPDATE SET snapshot_at=EXCLUDED.snapshot_at;
  RETURN true;
END $$;
