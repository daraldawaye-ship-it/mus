-- Market cards are validated by the market service; user identity stays in core.
CREATE TABLE user_market_links (
  user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  links jsonb NOT NULL CHECK (jsonb_typeof(links) = 'object'),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
