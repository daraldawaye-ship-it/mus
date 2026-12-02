-- Keep the description out of the general users table and its public DTOs.
CREATE TABLE user_administrative_descriptions (
  user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  description text NOT NULL CHECK (char_length(description) <= 4000),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO page_registry(key) VALUES ('public.user-administrative-descriptions')
ON CONFLICT (key) DO NOTHING;
