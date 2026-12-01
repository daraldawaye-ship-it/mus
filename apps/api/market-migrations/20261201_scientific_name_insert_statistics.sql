-- Initialize statistics per card and invalidate ingredient neighbors once per insert statement.
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION market_invalidate_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO market_card_statistics(card_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
    IF NEW.kind='scientific-name' THEN RETURN NULL; END IF;
  END IF;
  IF COALESCE(NEW.kind,OLD.kind) NOT IN ('medicine','composition','scientific-name','agent','manufacturer','drug-classification','prescription','question') THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND (OLD.kind,OLD.archived,OLD.status,OLD.data->'compositionId',OLD.data->'agentId',
      OLD.data->'manufacturerId',OLD.data->'ingredients',OLD.data->'drugClassificationId',OLD.data->'prescriptionLines') IS NOT DISTINCT FROM
      (NEW.kind,NEW.archived,NEW.status,NEW.data->'compositionId',NEW.data->'agentId',
      NEW.data->'manufacturerId',NEW.data->'ingredients',NEW.data->'drugClassificationId',NEW.data->'prescriptionLines') THEN RETURN NULL; END IF;

  PERFORM pg_advisory_xact_lock(704885186012::bigint);
  UPDATE market_card_statistics SET relations=NULL,check_after='-infinity'
    WHERE card_id IN (SELECT * FROM market_stat_neighbors(OLD.id,OLD.kind,OLD.data)
                      UNION SELECT * FROM market_stat_neighbors(NEW.id,NEW.kind,NEW.data));
  RETURN NULL;
END $$;

CREATE FUNCTION market_invalidate_new_scientific_names() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scientific_ids integer[];
BEGIN
  SELECT array_agg(id) INTO scientific_ids FROM inserted_cards WHERE kind='scientific-name';
  IF scientific_ids IS NULL THEN RETURN NULL; END IF;

  -- Share the graph lock with row writes. A previously dangling ingredient
  -- reference can become valid when its scientific card is first inserted.
  PERFORM pg_advisory_xact_lock(704885186012::bigint);
  UPDATE market_card_statistics SET relations=NULL,check_after='-infinity'
    WHERE card_id IN (
      SELECT id FROM medicine_market_cards
      WHERE kind='composition' AND status='published' AND NOT archived
        AND market_ingredient_ids(data) && scientific_ids
    );
  RETURN NULL;
END $$;

CREATE TRIGGER market_stats_scientific_name_inserts AFTER INSERT ON medicine_market_cards
  REFERENCING NEW TABLE AS inserted_cards
  FOR EACH STATEMENT EXECUTE FUNCTION market_invalidate_new_scientific_names();
