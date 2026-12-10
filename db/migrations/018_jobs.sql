-- Scheduled jobs (defineJob extensions): one extension row per job, run once per tenant on a schedule.
-- Jobs have no route or method.
ALTER TABLE core.extensions ALTER COLUMN route DROP NOT NULL;
ALTER TABLE core.extensions ALTER COLUMN method DROP NOT NULL;

-- When each job runs next for each tenant. A scheduler claims a run by moving next_run forward in one UPDATE, so several
-- gateways never run the same slot twice, and missed slots are skipped, not replayed.
CREATE TABLE core.job_state (
  job text NOT NULL REFERENCES core.extensions (name) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  schedule text NOT NULL,
  next_run timestamptz NOT NULL,
  PRIMARY KEY (job, tenant_id)
);

-- One row per run (retries are attempts of the same run). History is kept 30 days.
CREATE TABLE core.job_runs (
  id bigserial PRIMARY KEY,
  job text NOT NULL,
  tenant_id uuid NOT NULL,
  scheduled_for timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  attempts integer NOT NULL DEFAULT 1,
  duration_ms integer,
  result jsonb,
  problem jsonb,
  logs jsonb
);
CREATE INDEX job_runs_job_idx ON core.job_runs (job, tenant_id, id DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON core.job_state, core.job_runs TO platform;
GRANT USAGE ON SEQUENCE core.job_runs_id_seq TO platform;
GRANT SELECT ON core.job_state, core.job_runs TO modeler;
