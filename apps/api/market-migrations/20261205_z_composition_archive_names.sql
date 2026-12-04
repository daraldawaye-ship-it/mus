-- Archived compositions retain their title and identifiers, but reserve no active title.
-- Other card kinds keep their existing uniqueness rules.
DROP INDEX medicine_market_name_unique;
CREATE UNIQUE INDEX medicine_market_name_unique ON medicine_market_cards(kind, normalized_name)
  WHERE status <> 'rejected' AND (kind <> 'composition' OR NOT archived);
