-- Nexus-owned identity. Tokens come from outside and carry the provider's "sub"; everything inside Nexus (actors,
-- internal tokens, audit, references) uses core.users.id so a provider migration is a remap, not a data loss.
CREATE TABLE core.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  sub text NOT NULL,
  email text,
  name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  UNIQUE (provider, sub)
);
GRANT SELECT, INSERT, UPDATE ON core.users TO platform;
