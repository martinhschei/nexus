-- Rows are owned by a Nexus tenant (nexus_tenant_id) and created by a Nexus user (nexus_user_id); both are uuids from
-- core.tenants / core.users, carried by the internal token. This replaces the free-text scope_identifier claim.
DROP FUNCTION authz.scope_visible(text);
DROP FUNCTION authz.current_scope();

CREATE FUNCTION authz.current_tenant() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(authz.claims() ->> 'nexus_tenant_id', '')::uuid $$;

CREATE FUNCTION authz.current_user_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(authz.claims() ->> 'sub', '')::uuid $$;

-- Tenant rule used by every generated view: service sees all, everyone else only their own tenant.
CREATE FUNCTION authz.tenant_visible(row_tenant uuid) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT authz.is_service() OR (row_tenant IS NOT NULL AND row_tenant = authz.current_tenant()) $$;

CREATE OR REPLACE FUNCTION api.request_context() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  claims jsonb := authz.claims();
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF COALESCE(claims ->> 'sub', '') !~ uuid_pattern THEN
    RAISE EXCEPTION 'JWT sub claim must be a Nexus user id' USING ERRCODE = 'PT401';
  END IF;
  IF claims ->> 'role' IN ('web_user', 'integration') AND COALESCE(claims ->> 'nexus_tenant_id', '') !~ uuid_pattern THEN
    RAISE EXCEPTION 'JWT nexus_tenant_id claim is required' USING ERRCODE = 'PT403';
  END IF;
  PERFORM set_config('app.actor', 'user:' || (claims ->> 'sub'), true);
END;
$$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA authz, api TO web_user, integration, service;
