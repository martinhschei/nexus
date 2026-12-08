-- Audit trail. One append-only table, partitioned by month; a generic row trigger on every model table writes
-- create/update/delete in the same transaction as the change. Reads are recorded by the gateway and the extension
-- bridge through audit.record_read(). Fields classified "sensitive" (or all fields of a sensitive model) are never stored.
CREATE TABLE audit.events (
  id         bigint GENERATED ALWAYS AS IDENTITY,
  at         timestamptz NOT NULL DEFAULT now(),
  action     text NOT NULL CHECK (action IN ('create', 'read', 'update', 'delete')),
  tenant_id  uuid,
  user_id    uuid,
  request_id text,
  source     text NOT NULL,
  model      text NOT NULL,
  row_id     bigint,
  changes    jsonb,
  meta       jsonb,
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);

CREATE INDEX events_tenant_at_idx ON audit.events (tenant_id, at DESC);
CREATE INDEX events_model_row_idx ON audit.events (model, row_id, at DESC);
CREATE INDEX events_request_idx ON audit.events (request_id) WHERE request_id IS NOT NULL;
CREATE TABLE audit.events_default PARTITION OF audit.events DEFAULT;

REVOKE ALL ON audit.events FROM PUBLIC;

CREATE FUNCTION audit.deny_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit.events is append-only' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON audit.events FOR EACH ROW EXECUTE FUNCTION audit.deny_change();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON audit.events FOR EACH STATEMENT EXECUTE FUNCTION audit.deny_change();

-- Monthly partitions: this month plus `months_ahead`. Retention drops whole partitions (cheap, no row deletes).
CREATE FUNCTION audit.ensure_partitions(months_ahead int DEFAULT 3) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  first_day date := date_trunc('month', now())::date;
  made int := 0;
  start_day date;
  name text;
BEGIN
  FOR i IN 0..months_ahead LOOP
    start_day := (first_day + make_interval(months => i))::date;
    name := 'events_' || to_char(start_day, 'YYYY_MM');
    IF to_regclass('audit.' || name) IS NULL THEN
      EXECUTE format('CREATE TABLE audit.%I PARTITION OF audit.events FOR VALUES FROM (%L) TO (%L)', name, start_day, (start_day + interval '1 month')::date);
      made := made + 1;
    END IF;
  END LOOP;
  RETURN made;
END;
$$;

CREATE FUNCTION audit.drop_expired(retain interval DEFAULT interval '13 months') RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  cutoff date := date_trunc('month', now() - retain)::date;
  part record;
  dropped int := 0;
BEGIN
  FOR part IN
    SELECT c.relname, to_date(substr(c.relname, 8), 'YYYY_MM') AS month_start
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.oid = 'audit.events'::regclass AND c.relname ~ '^events_[0-9]{4}_[0-9]{2}$'
  LOOP
    IF part.month_start < cutoff THEN
      EXECUTE format('DROP TABLE audit.%I', part.relname);
      dropped := dropped + 1;
    END IF;
  END LOOP;
  RETURN dropped;
END;
$$;
SELECT audit.ensure_partitions();

-- Context for the trigger: who and through what. Both come from the internal token, which clients cannot forge.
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
  PERFORM set_config('app.request_id', COALESCE(claims ->> 'request_id', ''), true);
  PERFORM set_config('app.source', COALESCE(claims ->> 'source', 'data_api'), true);
END;
$$;

-- Row trigger attached to every app.<model> table by the models compiler.
CREATE FUNCTION audit.log_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  spec jsonb;
  masked text[];
  o jsonb;
  n jsonb;
  keys text[];
  k text;
  old_part jsonb := '{}';
  new_part jsonb := '{}';
  rec jsonb;
BEGIN
  SELECT m.spec INTO spec FROM core.models m WHERE m.name = TG_TABLE_NAME;
  SELECT array_agg(f.key) INTO masked
  FROM jsonb_each(COALESCE(spec -> 'fields', '{}')) f
  WHERE spec ->> 'classification' = 'sensitive' OR f.value ->> 'classification' = 'sensitive';

  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  rec := COALESCE(n, o);

  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key) INTO keys FROM jsonb_object_keys(n) AS key WHERE key <> 'updated_at' AND (o -> key) IS DISTINCT FROM (n -> key);
    IF keys IS NULL THEN RETURN NULL; END IF;
    FOREACH k IN ARRAY keys LOOP
      old_part := old_part || jsonb_build_object(k, CASE WHEN k = ANY (COALESCE(masked, '{}')) THEN to_jsonb('***'::text) ELSE o -> k END);
      new_part := new_part || jsonb_build_object(k, CASE WHEN k = ANY (COALESCE(masked, '{}')) THEN to_jsonb('***'::text) ELSE n -> k END);
    END LOOP;
  ELSE
    old_part := COALESCE(o, '{}');
    new_part := COALESCE(n, '{}');
    FOREACH k IN ARRAY COALESCE(masked, '{}') LOOP
      IF old_part ? k THEN old_part := old_part || jsonb_build_object(k, '***'); END IF;
      IF new_part ? k THEN new_part := new_part || jsonb_build_object(k, '***'); END IF;
    END LOOP;
  END IF;

  INSERT INTO audit.events (action, tenant_id, user_id, request_id, source, model, row_id, changes)
  VALUES (
    CASE TG_OP WHEN 'INSERT' THEN 'create' WHEN 'UPDATE' THEN 'update' ELSE 'delete' END,
    NULLIF(rec ->> 'nexus_tenant_id', '')::uuid,
    NULLIF(substr(COALESCE(current_setting('app.actor', true), ''), 6), '')::uuid,
    NULLIF(current_setting('app.request_id', true), ''),
    COALESCE(NULLIF(current_setting('app.source', true), ''), 'system'),
    TG_TABLE_NAME,
    (rec ->> 'id')::bigint,
    CASE TG_OP WHEN 'INSERT' THEN jsonb_build_object('new', new_part)
               WHEN 'DELETE' THEN jsonb_build_object('old', old_part)
               ELSE jsonb_build_object('old', old_part, 'new', new_part) END
  );
  RETURN NULL;
END;
$$;

-- Reads: one event per read call with the filter, count and ids (never row contents).
CREATE FUNCTION audit.record_read(p_model text, p_ids bigint[], p_meta jsonb DEFAULT '{}') RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO audit.events (action, tenant_id, user_id, request_id, source, model, row_id, meta)
  SELECT 'read', authz.current_tenant(), authz.current_user_id(),
         NULLIF(current_setting('app.request_id', true), ''),
         COALESCE(NULLIF(current_setting('app.source', true), ''), 'system'),
         p_model, NULL, COALESCE(p_meta, '{}') || jsonb_build_object('ids', to_jsonb(p_ids[1:100]), 'count', COALESCE(cardinality(p_ids), 0))
$$;
GRANT EXECUTE ON FUNCTION audit.record_read(text, bigint[], jsonb) TO web_user, integration, service, platform;
GRANT USAGE ON SCHEMA audit TO web_user, integration, service, platform, modeler;
REVOKE ALL ON FUNCTION audit.ensure_partitions(int), audit.drop_expired(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit.ensure_partitions(int), audit.drop_expired(interval) TO platform;

-- Models created before the audit trail existed.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'app' LOOP
    EXECUTE format('CREATE TRIGGER nexus_audit AFTER INSERT OR UPDATE OR DELETE ON app.%I FOR EACH ROW EXECUTE FUNCTION audit.log_change()', t.tablename);
  END LOOP;
END $$;
-- What callers may see of the trail: service everything; integration its own tenant; web_user only its own actions.
CREATE VIEW api.audit_events WITH (security_barrier = true) AS
  SELECT id, at, action, tenant_id, user_id, request_id, source, model, row_id, changes, meta
  FROM audit.events
  WHERE authz.is_service()
     OR (tenant_id IS NOT NULL AND tenant_id = authz.current_tenant() AND (authz.claims() ->> 'role' = 'integration' OR user_id = authz.current_user_id()));
GRANT SELECT ON api.audit_events TO web_user, integration, service;
COMMENT ON VIEW api.audit_events IS 'Append-only audit trail: who created, read, updated or deleted which row, through which endpoint. Sensitive values are masked.';