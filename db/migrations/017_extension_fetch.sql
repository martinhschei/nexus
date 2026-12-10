-- Outbound fetch from extensions: hosts an admin approved per extension, and per-tenant secrets (encrypted by the
-- application before they are stored; the database never sees plaintext).
ALTER TABLE core.extensions ADD COLUMN approved_fetch text[] NOT NULL DEFAULT '{}';

CREATE TABLE core.secrets (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  name text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);
GRANT SELECT ON core.secrets TO platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.secrets TO modeler;
GRANT SELECT ON core.tenants TO modeler;
