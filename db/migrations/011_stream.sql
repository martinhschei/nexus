-- Live stream outbox. A trigger on every streamed model writes one row per room in the same transaction as the
-- change (a rollback leaves no event). Only ids are stored, never the row: the hub reads the row as each subscriber,
-- so nothing a subscriber may not see is kept here. Ids are in commit order (see events.emit_change).
CREATE TABLE events.outbox (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  tenant_id  uuid,
  room       text NOT NULL,
  model      text NOT NULL,
  row_id     bigint NOT NULL,
  op         text NOT NULL CHECK (op IN ('create', 'update', 'delete')),
  request_id text,
  actor      text
);
CREATE INDEX outbox_at_idx ON events.outbox (at);
REVOKE ALL ON events.outbox FROM PUBLIC;
-- Highest id removed by retention: a client resuming from before it has missed events and must refetch.
CREATE TABLE events.state (key text PRIMARY KEY, value bigint NOT NULL);
INSERT INTO events.state VALUES ('pruned_up_to', 0);
REVOKE ALL ON events.state FROM PUBLIC;
GRANT SELECT ON events.outbox, events.state TO platform;

-- Room names of one row. spec: [{"k":"ref","f":"project","m":"project"}, {"k":"self"}, {"k":"tenant"}, {"k":"user","f":"assignee"}]
CREATE FUNCTION events.rooms(model text, spec jsonb, r jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
  d jsonb;
  out text[] := '{}';
BEGIN
  FOR d IN SELECT * FROM jsonb_array_elements(spec) LOOP
    CASE d->>'k'
      WHEN 'ref' THEN IF r->>(d->>'f') IS NOT NULL THEN out := array_append(out, (d->>'m') || ':' || (r->>(d->>'f'))); END IF;
      WHEN 'self' THEN out := array_append(out, model || ':' || (r->>'id'));
      WHEN 'tenant' THEN out := array_append(out, 'tenant');
      WHEN 'user' THEN IF r->>(d->>'f') IS NOT NULL THEN out := array_append(out, 'user:' || (r->>(d->>'f'))); END IF;
    END CASE;
  END LOOP;
  RETURN ARRAY(SELECT DISTINCT x FROM unnest(out) x);
END;
$$;

-- TG_ARGV[0] = room spec. The advisory lock is held until commit, so a later id can never commit before an earlier
-- one and a reader's cursor never skips rows. The price is that streamed writes commit one at a time.
CREATE FUNCTION events.emit_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  spec jsonb := TG_ARGV[0]::jsonb;
  new_j jsonb;
  old_j jsonb;
  tenant uuid;
  room text;
  new_rooms text[] := '{}';
  old_rooms text[] := '{}';
  new_id bigint;
  req text := nullif(current_setting('app.request_id', true), '');
  who text := nullif(current_setting('app.actor', true), '');
BEGIN
  IF TG_OP <> 'DELETE' THEN new_j := to_jsonb(NEW); new_rooms := events.rooms(TG_TABLE_NAME, spec, new_j); END IF;
  IF TG_OP <> 'INSERT' THEN old_j := to_jsonb(OLD); old_rooms := events.rooms(TG_TABLE_NAME, spec, old_j); END IF;
  tenant := (coalesce(new_j, old_j)->>'nexus_tenant_id')::uuid;
  IF cardinality(new_rooms) + cardinality(old_rooms) = 0 THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('nexus_stream'));
  FOREACH room IN ARRAY new_rooms LOOP
    INSERT INTO events.outbox (tenant_id, room, model, row_id, op, request_id, actor)
    VALUES (tenant, room, TG_TABLE_NAME, (new_j->>'id')::bigint, CASE TG_OP WHEN 'INSERT' THEN 'create' ELSE 'update' END, req, who) RETURNING id INTO new_id;
    PERFORM pg_notify('nexus_stream', new_id::text);
  END LOOP;
  -- A row that left a room is a delete there; a deleted row is a delete everywhere it was.
  FOREACH room IN ARRAY old_rooms LOOP
    IF TG_OP = 'UPDATE' AND room = ANY (new_rooms) THEN CONTINUE; END IF;
    INSERT INTO events.outbox (tenant_id, room, model, row_id, op, request_id, actor)
    VALUES (tenant, room, TG_TABLE_NAME, (old_j->>'id')::bigint, 'delete', req, who) RETURNING id INTO new_id;
    PERFORM pg_notify('nexus_stream', new_id::text);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE FUNCTION events.prune(retain interval DEFAULT interval '24 hours') RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n bigint;
BEGIN
  WITH gone AS (DELETE FROM events.outbox WHERE at < now() - retain RETURNING id), m AS (SELECT max(id) AS mx, count(*) AS c FROM gone)
  UPDATE events.state s SET value = greatest(s.value, coalesce(m.mx, 0)) FROM m WHERE s.key = 'pruned_up_to' RETURNING m.c INTO n;
  RETURN n;
END;
$$;
REVOKE ALL ON FUNCTION events.rooms(text, jsonb, jsonb), events.emit_change(), events.prune(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION events.prune(interval) TO platform;
