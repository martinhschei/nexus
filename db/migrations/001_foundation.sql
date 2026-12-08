-- Framework foundation: schemas, request identity helpers and the PostgREST pre-request hook.
-- Roles are created by db-init (cluster level) before this runs.

CREATE SCHEMA IF NOT EXISTS core;  -- framework metadata; the migration runner creates it first for its ledger
CREATE SCHEMA authz;   -- identity and tenant helpers, readable by request roles
CREATE SCHEMA audit;   -- change log and access log
CREATE SCHEMA events;  -- transactional outbox
CREATE SCHEMA app;     -- project tables; never exposed directly
CREATE SCHEMA api;     -- the only schema PostgREST exposes: tenant-scoped views and functions

REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- PostgREST exposes the verified JWT claims of the current request as a setting.
CREATE FUNCTION authz.claims() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;

CREATE FUNCTION authz.current_scope() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(authz.claims() ->> 'scope_identifier', '') $$;

CREATE FUNCTION authz.is_service() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT authz.claims() ->> 'role' = 'service' $$;

-- Tenant rule used by every generated view: service sees all, everyone else only their own scope.
CREATE FUNCTION authz.scope_visible(row_scope text) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT authz.is_service() OR (row_scope IS NOT NULL AND row_scope = authz.current_scope()) $$;

-- Runs before every PostgREST request (db-pre-request).
CREATE FUNCTION api.request_context() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  claims jsonb := authz.claims();
BEGIN
  IF NULLIF(claims ->> 'sub', '') IS NULL THEN
    RAISE EXCEPTION 'JWT sub claim is required' USING ERRCODE = 'PT401';
  END IF;
  IF claims ->> 'role' IN ('web_user', 'integration') AND authz.current_scope() IS NULL THEN
    RAISE EXCEPTION 'JWT scope_identifier claim is required' USING ERRCODE = 'PT403';
  END IF;
  PERFORM set_config('app.actor', 'user:' || (claims ->> 'sub'), true);
END;
$$;

REVOKE ALL ON SCHEMA authz, api FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA authz, api FROM PUBLIC;
GRANT USAGE ON SCHEMA authz, api TO web_user, integration, service;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA authz, api TO web_user, integration, service;

-- The runtime role used by the platform API: internal schemas only where later phases grant it.
GRANT USAGE ON SCHEMA core, audit, events TO platform;
