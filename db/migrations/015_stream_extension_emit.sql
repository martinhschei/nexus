-- Extensions publish named events through this function while running as the caller. The caller's right to the room
-- (reading its row) is checked by the host before the call; the tenant is always the caller's own, so an extension
-- can never write into another tenant's rooms.
CREATE FUNCTION events.emit_event(p_room text, p_type text, p_data jsonb) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  tenant uuid := authz.current_tenant();
  model text;
  row_id bigint;
BEGIN
  IF p_type !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' OR length(p_type) > 40 THEN
    RAISE EXCEPTION 'invalid event name %', p_type USING ERRCODE = '22023';
  END IF;
  IF p_room !~ '^(tenant|user:[0-9a-f-]{36}|[a-z][a-z0-9_]*:[0-9]{1,18})$' THEN
    RAISE EXCEPTION 'invalid room %', p_room USING ERRCODE = '22023';
  END IF;
  IF p_room !~ '^(tenant|user:)' THEN
    model := split_part(p_room, ':', 1);
    row_id := split_part(p_room, ':', 2)::bigint;
  END IF;
  RETURN events.publish(tenant, p_room, p_type, p_data, model, row_id, 'extension');
END;
$$;
REVOKE ALL ON FUNCTION events.emit_event(text, text, jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA events TO web_user, integration, service;
GRANT EXECUTE ON FUNCTION events.emit_event(text, text, jsonb) TO web_user, integration, service;
