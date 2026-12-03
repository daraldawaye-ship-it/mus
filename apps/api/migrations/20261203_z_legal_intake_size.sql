ALTER TABLE legal_intake_uploads DROP CONSTRAINT IF EXISTS legal_intake_uploads_byte_size_check;
ALTER TABLE legal_intake_uploads ADD CONSTRAINT legal_intake_uploads_byte_size_check
  CHECK (byte_size BETWEEN 1 AND 20971520);
