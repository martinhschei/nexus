-- Named events (op = 'event') next to row changes. They are made by the system: a model's stream.emit trigger or an
-- extension, never directly by an end user. `data` holds only what the author listed, so it is the same for every
-- subscriber of the room (there is no row to check per subscriber).
ALTER TABLE events.outbox
  ADD COLUMN type   text,
  ADD COLUMN data   jsonb,
  ADD COLUMN source text;
ALTER TABLE events.outbox ALTER COLUMN row_id DROP NOT NULL;
ALTER TABLE events.outbox DROP CONSTRAINT outbox_op_check;
ALTER TABLE events.outbox ADD CONSTRAINT outbox_op_check CHECK (op IN ('create', 'update', 'delete', 'event'));
ALTER TABLE events.outbox ADD CONSTRAINT outbox_event_type CHECK (op <> 'event' OR type IS NOT NULL);

-- The one writer of named events. Same advisory lock as events.emit_change, so ids stay in commit order.
CREATE FUNCTION events.publish(p_tenant uuid, p_room text, p_type text, p_data jsonb, p_model text, p_row bigint, p_source text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  new_id bigint;
  d jsonb := coalesce(p_data, '{}'::jsonb);
BEGIN
  -- Events are small notices; anything bigger would need a refetch anyway.
  IF octet_length(d::text) > 8192 THEN d := jsonb_build_object('truncated', true); END IF;
  PERFORM pg_advisory_xact_lock(hashtext('nexus_stream'));
  INSERT INTO events.outbox (tenant_id, room, model, row_id, op, type, data, source, request_id, actor)
  VALUES (p_tenant, p_room, coalesce(p_model, ''), p_row, 'event', p_type, d, p_source,
          nullif(current_setting('app.request_id', true), ''), nullif(current_setting('app.actor', true), ''))
  RETURNING id INTO new_id;
  PERFORM pg_notify('nexus_stream', new_id::text);
  RETURN new_id;
END;
$$;

-- Trigger function for a model's stream.emit entries. TG_ARGV[0] = {"name", "room": {k,f,m}|{k:self}|..., "data": [fields]}.
CREATE FUNCTION events.emit_named() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  spec jsonb := TG_ARGV[0]::jsonb;
  r jsonb;
  d jsonb := '{}'::jsonb;
  f text;
  room text;
BEGIN
  r := CASE TG_OP WHEN 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  FOR f IN SELECT jsonb_array_elements_text(coalesce(spec->'data', '[]'::jsonb)) LOOP
    d := d || jsonb_build_object(f, r->f);
  END LOOP;
  FOREACH room IN ARRAY events.rooms(TG_TABLE_NAME, jsonb_build_array(spec->'room'), r) LOOP
    PERFORM events.publish((r->>'nexus_tenant_id')::uuid, room, spec->>'name', d, TG_TABLE_NAME, (r->>'id')::bigint, 'system');
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION events.publish(uuid, text, text, jsonb, text, bigint, text), events.emit_named() FROM PUBLIC;
-- Creating a trigger requires EXECUTE on its function; the modeler role applies models.
GRANT EXECUTE ON FUNCTION events.emit_named() TO modeler;
