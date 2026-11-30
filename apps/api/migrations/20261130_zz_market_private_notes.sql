-- Separate from public card JSON, search, exports and contributions.
-- Owner ID is the authoritative signed identity of the core service.
CREATE TABLE market_owner_card_notes (
  card_id integer NOT NULL REFERENCES medicine_market_cards(id) ON DELETE CASCADE,
  owner_id integer NOT NULL CHECK (owner_id > 0),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 5000),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(card_id,owner_id)
);
