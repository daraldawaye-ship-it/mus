-- Bounded indexed lookups for the owner-only pharmacy linking operation.
SET LOCAL statement_timeout='30s';
-- Use a fixed encoding and trusted built-in functions for immutable index keys.
CREATE OR REPLACE FUNCTION market_pharmacy_link_hash(value text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to(value,'UTF8')),'hex') $$;
CREATE INDEX IF NOT EXISTS market_pharmacy_link_lookup_1
  ON medicine_market_cards ((market_pharmacy_link_hash('barcode:'||btrim(data->>'barcode'))))
  WHERE kind='medicine' AND status='published' AND NOT archived;
CREATE INDEX IF NOT EXISTS market_pharmacy_link_lookup_2
  ON medicine_market_cards ((market_pharmacy_link_hash('title:'||lower(btrim(regexp_replace(translate(COALESCE(name,''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآ','01234567890123456789ااا'),'[[:space:]]+',' ','g'))))))
  WHERE kind='medicine' AND status='published' AND NOT archived;
CREATE INDEX IF NOT EXISTS market_pharmacy_link_lookup_3
  ON medicine_market_cards ((market_pharmacy_link_hash('title:'||lower(btrim(regexp_replace(translate(COALESCE(data->>'englishName',''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآ','01234567890123456789ااا'),'[[:space:]]+',' ','g'))))))
  WHERE kind='medicine' AND status='published' AND NOT archived;
SET LOCAL statement_timeout='2500ms';
