CREATE TABLE market_agent_catalog_images (
  id uuid PRIMARY KEY,
  agent_card_id integer NOT NULL REFERENCES medicine_market_cards(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 50),
  content_hash text NOT NULL,
  thumbnail_bytes bytea NOT NULL CHECK (octet_length(thumbnail_bytes) BETWEEN 1 AND 65536),
  main_bytes bytea NOT NULL CHECK (octet_length(main_bytes) BETWEEN 1 AND 460800),
  UNIQUE (agent_card_id, position),
  UNIQUE (agent_card_id, content_hash)
);
