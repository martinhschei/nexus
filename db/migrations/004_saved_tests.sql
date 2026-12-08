-- Saved request cases that belong to the manifest; replayed by check/apply on a scratch database.
CREATE TABLE core.saved_tests (
  name text PRIMARY KEY,
  spec jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
