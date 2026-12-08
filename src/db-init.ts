import { fileURLToPath } from 'node:url';
import { checkSecrets } from './config.js';
import { connectionConfig, DATABASE, withClient } from './db.js';
import { defaultTracks, migrate } from './migrate.js';

// Idempotent one-shot bootstrap: cluster roles, the database, then migrations. Runs with superuser
// credentials so long-running services only ever need the limited roles created here.
const LOGIN_ROLES = [
  { name: 'platform', env: 'PLATFORM_DB_PASSWORD', options: '' },
  { name: 'authenticator', env: 'POSTGREST_DB_PASSWORD', options: 'NOINHERIT' },
  { name: 'backup', env: 'BACKUP_DB_PASSWORD', options: 'REPLICATION' },
  // Applies model changes: owns the app/api schemas and may create scratch databases, but is not a superuser.
  { name: 'modeler', env: 'MODELER_DB_PASSWORD', options: 'CREATEDB' }
] as const;
// Switched to by PostgREST from the JWT `role` claim. There is no anonymous role: every request needs a JWT.
const REQUEST_ROLES = ['web_user', 'integration', 'service'] as const;

// What the modeler needs and nothing more: create objects in the model schemas (and own those it creates; it cannot
// touch framework objects there), read the identity helpers, write only the model bookkeeping tables, and act as
// the request roles for tests. Idempotent; also hands over model objects created earlier by the superuser.
const MODELER_GRANTS = `
  GRANT web_user, integration, service TO modeler;
  GRANT USAGE, CREATE ON SCHEMA app, api TO modeler;
  DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname IN ('app', 'api') AND c.relkind IN ('r', 'p', 'v', 'm') AND pg_get_userbyid(c.relowner) <> 'modeler' AND NOT (n.nspname = 'api' AND c.relname IN ('audit_events', 'users'))
    LOOP
      EXECUTE format('ALTER %s %I.%I OWNER TO modeler', CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, r.nspname, r.relname);
    END LOOP;
    FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'app' AND pg_get_userbyid(p.proowner) <> 'modeler'
    LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO modeler', r.sig);
    END LOOP;
  END $$;
  DO $$ BEGIN
    IF to_regclass('api.audit_events') IS NOT NULL AND (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'api.audit_events'::regclass) = 'modeler' THEN
      ALTER VIEW api.audit_events OWNER TO postgres;
    END IF;
    IF to_regclass('api.users') IS NOT NULL AND (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'api.users'::regclass) = 'modeler' THEN
      ALTER VIEW api.users OWNER TO postgres;
    END IF;
  END $$;
  GRANT USAGE ON SCHEMA authz, core TO modeler;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA authz TO modeler;
  GRANT SELECT, INSERT, UPDATE, DELETE ON core.models, core.model_migrations, core.saved_tests, core.extensions TO modeler;
  GRANT REFERENCES ON core.users, core.tenants TO modeler;
  GRANT USAGE ON ALL SEQUENCES IN SCHEMA core TO modeler;
`;

// The gateway runs extension database calls on its own connection, but only AS the caller's request role: it may
// switch to those roles (SET) without inheriting their rights.
const PLATFORM_GRANTS = `GRANT web_user, integration, service TO platform WITH INHERIT FALSE, SET TRUE;`;

export async function initDatabase(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): Promise<void> {
  checkSecrets(env);
  const admin = env.POSTGRES_PASSWORD as string;

  await withClient(connectionConfig('postgres', admin, 'postgres'), async (client) => {
    const exists = async (sql: string, value: string) => (await client.query(sql, [value])).rowCount === 1;
    for (const role of LOGIN_ROLES) {
      const verb = (await exists('SELECT 1 FROM pg_roles WHERE rolname = $1', role.name)) ? 'ALTER' : 'CREATE';
      await client.query(`${verb} ROLE ${role.name} LOGIN ${role.options} PASSWORD ${client.escapeLiteral(env[role.env] as string)}`);
    }
    for (const name of REQUEST_ROLES) {
      if (!(await exists('SELECT 1 FROM pg_roles WHERE rolname = $1', name))) await client.query(`CREATE ROLE ${name} NOLOGIN`);
    }
    await client.query(`GRANT ${REQUEST_ROLES.join(', ')} TO authenticator`);
    if (!(await exists('SELECT 1 FROM pg_database WHERE datname = $1', DATABASE))) await client.query(`CREATE DATABASE ${DATABASE} OWNER postgres`);
  });

  await withClient(connectionConfig('postgres', admin), async (client) => {
    const applied = await migrate(client, defaultTracks(env), log);
    log(applied.length ? `Applied ${applied.length} migration(s)` : 'No pending migrations');
    await client.query(MODELER_GRANTS);
    await client.query(PLATFORM_GRANTS);
  });
  log('Database ready');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  initDatabase().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
