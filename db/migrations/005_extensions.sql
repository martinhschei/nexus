-- Extension code that belongs to the manifest: the TypeScript source (for export/pull), the bundle the runner executes,
-- and the declaration (route, method, roles, schemas) the gateway uses to route, authorize and validate calls.
CREATE TABLE core.extensions (
  name text PRIMARY KEY,
  route text NOT NULL,
  method text NOT NULL,
  source text NOT NULL,
  bundle text NOT NULL,
  declaration jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (route, method)
);
GRANT SELECT ON core.extensions TO platform;
