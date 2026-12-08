-- Record of model changes applied through the admin API: who/what changed and the exact SQL.
CREATE TABLE core.model_migrations (
  seq integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  models text[] NOT NULL,
  sql text NOT NULL,
  actor text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
