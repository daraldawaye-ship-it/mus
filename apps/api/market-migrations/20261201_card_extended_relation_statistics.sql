-- Extend the isolated market statistics without changing any catalog relationships.
SET LOCAL statement_timeout='60s';

-- Legacy numeric lines reference medicines. Typed composition lines never count as products.
CREATE FUNCTION market_prescription_medicine_ids(payload jsonb) RETURNS integer[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN ARRAY(SELECT DISTINCT id FROM (
    SELECT CASE
      WHEN jsonb_typeof(line)='number' THEN market_ref(line #>> '{}')
      WHEN line->>'kind'='medicine' THEN market_ref(line->>'id')
    END AS id
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'prescriptionLines')='array'
      THEN payload->'prescriptionLines' ELSE '[]'::jsonb END) AS entries(line)
  ) AS refs WHERE id IS NOT NULL ORDER BY id);

CREATE INDEX market_stats_prescription_medicines ON medicine_market_cards
  USING gin(market_prescription_medicine_ids(data))
  WHERE kind='prescription' AND status='published' AND NOT archived;

CREATE INDEX market_stats_composition_classification
  ON medicine_market_cards(market_ref(data->>'drugClassificationId'))
  WHERE kind='composition' AND status='published' AND NOT archived;

CREATE FUNCTION market_question_count(target integer) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM market_question_links l JOIN market_counted_cards c ON c.id=l.question_id
    WHERE l.target_id=target AND c.kind='question'
$$;

CREATE OR REPLACE FUNCTION market_relation_counts(target integer) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE card market_counted_cards%ROWTYPE; result jsonb;
BEGIN
  SELECT * INTO card FROM market_counted_cards WHERE id=target;
  CASE card.kind
  WHEN 'composition' THEN
    SELECT jsonb_build_object('medicines',count(*),'agents',count(DISTINCT a.id),
      'manufacturers',count(DISTINCT f.id),'scientificNames',
      (SELECT count(*) FROM market_counted_cards s WHERE s.kind='scientific-name'
        AND s.id=ANY(market_ingredient_ids(card.data))),
      'questions',market_question_count(target)) INTO result
    FROM market_counted_cards m
    LEFT JOIN market_counted_cards a ON a.kind='agent' AND a.id=market_ref(m.data->>'agentId')
    LEFT JOIN market_counted_cards f ON f.kind='manufacturer' AND f.id=market_ref(m.data->>'manufacturerId')
    WHERE m.kind='medicine' AND market_ref(m.data->>'compositionId')=target;
  WHEN 'medicine' THEN
    SELECT jsonb_build_object('prescriptions',count(*)) INTO result
      FROM market_counted_cards rx WHERE rx.kind='prescription'
        AND market_prescription_medicine_ids(rx.data) @> ARRAY[target];
  WHEN 'drug-classification' THEN
    SELECT jsonb_build_object('compositions',count(DISTINCT c.id),'medicines',count(m.id),
      'questions',market_question_count(target)) INTO result
    FROM market_counted_cards c LEFT JOIN market_counted_cards m
      ON m.kind='medicine' AND market_ref(m.data->>'compositionId')=c.id
    WHERE c.kind='composition' AND market_ref(c.data->>'drugClassificationId')=target;
  WHEN 'agent' THEN
    SELECT jsonb_build_object('medicines',count(*),'compositions',count(DISTINCT c.id),
      'manufacturers',(SELECT count(*) FROM market_agent_manufacturers(target))) INTO result
    FROM market_counted_cards m LEFT JOIN market_counted_cards c
      ON c.kind='composition' AND c.id=market_ref(m.data->>'compositionId')
    WHERE m.kind='medicine' AND market_ref(m.data->>'agentId')=target;
  WHEN 'manufacturer' THEN
    SELECT jsonb_build_object('medicines',count(*)) INTO result FROM market_counted_cards m
      WHERE m.kind='medicine' AND market_ref(m.data->>'manufacturerId')=target;
  WHEN 'scientific-name' THEN
    SELECT jsonb_build_object('compositions',count(DISTINCT c.id),'medicines',count(m.id),
      'questions',market_question_count(target)) INTO result
    FROM market_counted_cards c LEFT JOIN market_counted_cards m
      ON m.kind='medicine' AND market_ref(m.data->>'compositionId')=c.id
    WHERE c.kind='composition' AND market_ingredient_ids(c.data) @> ARRAY[target];
  ELSE result := '{}'::jsonb;
  END CASE;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION market_stat_neighbors(target integer,card_kind text,payload jsonb)
RETURNS SETOF integer LANGUAGE plpgsql STABLE AS $$
DECLARE composition integer := market_ref(payload->>'compositionId');
BEGIN
  RETURN NEXT target;
  CASE card_kind
  WHEN 'medicine' THEN
    RETURN NEXT composition;
    RETURN NEXT market_ref(payload->>'agentId');
    RETURN NEXT market_ref(payload->>'manufacturerId');
    RETURN QUERY SELECT market_ref(data->>'drugClassificationId') FROM market_counted_cards
      WHERE id=composition AND kind='composition';
    RETURN QUERY SELECT unnest(market_ingredient_ids(data)) FROM market_counted_cards
      WHERE id=composition AND kind='composition';
  WHEN 'composition' THEN
    RETURN NEXT market_ref(payload->>'drugClassificationId');
    RETURN QUERY SELECT unnest(market_ingredient_ids(payload));
    RETURN QUERY SELECT DISTINCT market_ref(data->>'agentId') FROM market_counted_cards
      WHERE kind='medicine' AND market_ref(data->>'compositionId')=target;
  WHEN 'scientific-name' THEN
    RETURN QUERY SELECT id FROM market_counted_cards WHERE kind='composition'
      AND market_ingredient_ids(data) @> ARRAY[target];
  WHEN 'agent' THEN
    RETURN QUERY SELECT DISTINCT market_ref(data->>'compositionId') FROM market_counted_cards
      WHERE kind='medicine' AND market_ref(data->>'agentId')=target;
  WHEN 'manufacturer' THEN
    RETURN NEXT market_ref(payload->>'agentId');
    RETURN QUERY SELECT DISTINCT market_ref(data->>'compositionId') FROM market_counted_cards
      WHERE kind='medicine' AND market_ref(data->>'manufacturerId')=target;
  WHEN 'prescription' THEN
    RETURN QUERY SELECT unnest(market_prescription_medicine_ids(payload));
  WHEN 'question' THEN
    RETURN QUERY SELECT target_id FROM market_question_links WHERE question_id=target;
  ELSE NULL;
  END CASE;
END $$;

CREATE OR REPLACE FUNCTION market_invalidate_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO market_card_statistics(card_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  IF COALESCE(NEW.kind,OLD.kind) NOT IN ('medicine','composition','scientific-name','agent','manufacturer','drug-classification','prescription','question') THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND (OLD.kind,OLD.archived,OLD.status,OLD.data->'compositionId',OLD.data->'agentId',
      OLD.data->'manufacturerId',OLD.data->'ingredients',OLD.data->'drugClassificationId',OLD.data->'prescriptionLines') IS NOT DISTINCT FROM
      (NEW.kind,NEW.archived,NEW.status,NEW.data->'compositionId',NEW.data->'agentId',
      NEW.data->'manufacturerId',NEW.data->'ingredients',NEW.data->'drugClassificationId',NEW.data->'prescriptionLines') THEN RETURN NULL; END IF;

  -- Serialize graph changes so concurrent edits to opposite ends see the prior committed edge.
  PERFORM pg_advisory_xact_lock(704885186012::bigint);
  UPDATE market_card_statistics SET relations=NULL,check_after='-infinity'
    WHERE card_id IN (SELECT * FROM market_stat_neighbors(OLD.id,OLD.kind,OLD.data)
                      UNION SELECT * FROM market_stat_neighbors(NEW.id,NEW.kind,NEW.data));
  RETURN NULL;
END $$;

CREATE FUNCTION market_invalidate_question_link_statistics() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE market_card_statistics SET relations=NULL,check_after='-infinity'
    WHERE card_id IN (OLD.target_id,NEW.target_id);
  RETURN NULL;
END $$;
CREATE TRIGGER market_stats_question_links AFTER INSERT OR UPDATE OR DELETE ON market_question_links
  FOR EACH ROW EXECUTE FUNCTION market_invalidate_question_link_statistics();

-- Invalidate pre-existing relation caches. Live reads fall back to the same function
-- while the existing background worker persists fresh counts in bounded batches.
UPDATE market_card_statistics s SET relations=NULL,check_after='-infinity'
FROM medicine_market_cards c WHERE c.id=s.card_id
  AND c.kind IN ('medicine','composition','drug-classification','scientific-name');
