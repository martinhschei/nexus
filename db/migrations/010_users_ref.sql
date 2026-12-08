-- Users as a field target: `"ref": "user"` points at core.users. A composite key makes a row able to reference only
-- users of its own tenant, and api.users lets a tenant list its members so a frontend can pick one.
ALTER TABLE core.users ADD CONSTRAINT users_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE VIEW api.users WITH (security_barrier = true) AS
  SELECT id, name, email FROM core.users WHERE disabled_at IS NULL AND authz.tenant_visible(tenant_id);

GRANT SELECT ON api.users TO web_user, integration, service;
