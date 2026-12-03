CREATE TABLE IF NOT EXISTS legal_priority_notice_digests (
  report_id integer PRIMARY KEY REFERENCES legal_records(id) ON DELETE CASCADE,
  labels jsonb NOT NULL CHECK (jsonb_typeof(labels)='array' AND jsonb_array_length(labels)<=12),
  updated_by integer REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
