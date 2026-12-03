CREATE TABLE IF NOT EXISTS legal_intake_uploads (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id integer NOT NULL REFERENCES legal_cases(id),
  uploaded_by integer NOT NULL REFERENCES users(id),
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 240),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png','image/webp')),
  content_bytes bytea,
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 8388608),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','review','complete','retained')),
  detail text NOT NULL DEFAULT '',
  record_ids integer[] NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(case_id,uploaded_by,sha256),
  CHECK ((status='complete' AND content_bytes IS NULL)
    OR (status<>'complete' AND content_bytes IS NOT NULL AND byte_size=octet_length(content_bytes)))
);
CREATE INDEX IF NOT EXISTS legal_intake_queue ON legal_intake_uploads(status,id);
CREATE INDEX IF NOT EXISTS legal_intake_uploader ON legal_intake_uploads(uploaded_by,id DESC);
