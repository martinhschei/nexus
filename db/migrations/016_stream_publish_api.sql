-- Trusted publishing (POST /api/v1/events, admin or service tokens only): the gateway calls this as `platform`.
-- It names the tenant by its external key, checks the room refers to something that exists in that tenant, and
-- publishes with source 'api'. Errors use SQLSTATE 22023 (bad input) and P0002 (no such tenant or room).
CREATE FUNCTION events.publish_api(p_tenant_key text, p_room text, p_type text, p_data jsonb) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  tenant uuid;
  tenants int;
  model text;
  row_id bigint;
  found boolean;
BEGIN
  IF p_type !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' OR length(p_type) > 40 THEN
    RAISE EXCEPTION 'invalid event name %', p_type USING ERRCODE = '22023';
  END IF;
  IF p_room !~ '^(tenant|user:[0-9a-f-]{36}|[a-z][a-z0-9_]*:[0-9]{1,18})$' THEN
    RAISE EXCEPTION 'invalid room %', p_room USING ERRCODE = '22023';
  END IF;
  SELECT count(*), min(id::text)::uuid INTO tenants, tenant FROM core.tenants WHERE external_key = p_tenant_key AND disabled_at IS NULL;
  IF tenants = 0 THEN RAISE EXCEPTION 'no such tenant %', p_tenant_key USING ERRCODE = 'P0002'; END IF;
  IF tenants > 1 THEN RAISE EXCEPTION 'tenant key % is used by several providers', p_tenant_key USING ERRCODE = '22023'; END IF;
  IF p_room LIKE 'user:%' THEN
    SELECT EXISTS (SELECT 1 FROM core.users WHERE id = substr(p_room, 6)::uuid AND tenant_id = tenant) INTO found;
  ELSIF p_room <> 'tenant' THEN
    model := split_part(p_room, ':', 1);
    row_id := split_part(p_room, ':', 2)::bigint;
    IF to_regclass(format('app.%I', model)) IS NULL THEN RAISE EXCEPTION 'no such model %', model USING ERRCODE = 'P0002'; END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM app.%I WHERE id = $1 AND (nexus_tenant_id IS NULL OR nexus_tenant_id = $2))', model) INTO found USING row_id, tenant;
  ELSE
    found := true;
  END IF;
  IF NOT found THEN RAISE EXCEPTION 'no such room %', p_room USING ERRCODE = 'P0002'; END IF;
  RETURN events.publish(tenant, p_room, p_type, p_data, model, row_id, 'api');
END;
$$;
REVOKE ALL ON FUNCTION events.publish_api(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION events.publish_api(text, text, text, jsonb) TO platform;
