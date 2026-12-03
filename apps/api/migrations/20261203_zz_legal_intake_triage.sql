ALTER TABLE legal_intake_uploads
  ALTER COLUMN case_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS assigned_case_id integer REFERENCES legal_cases(id),
  ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500);
CREATE UNIQUE INDEX IF NOT EXISTS legal_intake_unassigned_dedupe
  ON legal_intake_uploads(uploaded_by,sha256,notes) WHERE case_id IS NULL;
