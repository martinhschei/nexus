-- Tenants are Nexus-owned too: the token's tenant claim (provider + external key) maps to a tenant row, and a
-- user belongs to exactly one tenant. Service accounts and admins have no tenant.
CREATE TABLE core.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  external_key text NOT NULL,
  name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  UNIQUE (provider, external_key)
);
ALTER TABLE core.users ADD COLUMN tenant_id uuid REFERENCES core.tenants (id);
GRANT SELECT, INSERT, UPDATE ON core.tenants TO platform;
