-- The modeler replays saved tests and generated tests on scratch databases and reports the stream events a write
-- emits; it needs to read the outbox (ids, room names, tenant ids; no row data) for that.
GRANT USAGE ON SCHEMA events TO modeler;
GRANT SELECT ON events.outbox TO modeler;
