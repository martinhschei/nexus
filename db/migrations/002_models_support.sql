-- Support for generated models: the model registry and the updated_at trigger function.

CREATE TABLE core.models (
  name text PRIMARY KEY,
  description text NOT NULL,
  tenancy text NOT NULL CHECK (tenancy IN ('tenant', 'global')),
  classification text NOT NULL,
  spec jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON core.models TO platform;

-- updated_at only moves on a real change.
CREATE FUNCTION core.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'updated_at' IS DISTINCT FROM to_jsonb(OLD) - 'updated_at' THEN
    NEW.updated_at := clock_timestamp();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;
