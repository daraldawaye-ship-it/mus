-- Existing cookies keep their original desktop/browser lifetime.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS installed_app boolean NOT NULL DEFAULT false;
