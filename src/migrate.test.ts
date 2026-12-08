import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { checkSecrets, ConfigError } from './config.js';
import { frameworkDir, migrate, MigrationError } from './migrate.js';

// Needs a PostgreSQL superuser, e.g. NEXUS_ADMIN_URL=postgres://postgres:pw@localhost:5434/postgres
const adminUrl = process.env.NEXUS_ADMIN_URL;

describe('checkSecrets', () => {
  const dev = { PLATFORM_MODE: 'development', POSTGRES_PASSWORD: 'x', PLATFORM_DB_PASSWORD: 'x', POSTGREST_DB_PASSWORD: 'x', BACKUP_DB_PASSWORD: 'x', MODELER_DB_PASSWORD: 'x' };
  it('accepts placeholders in development', () => checkSecrets(dev));
  it('rejects placeholders in production', () => {
    assert.throws(() => checkSecrets({ ...dev, PLATFORM_MODE: undefined, POSTGRES_PASSWORD: 'replace-this-postgres-secret' }), ConfigError);
  });
  it('requires every database secret', () => assert.throws(() => checkSecrets({ PLATFORM_MODE: 'development' }), /POSTGRES_PASSWORD/));
});

describe('migrate', { skip: adminUrl ? false : 'NEXUS_ADMIN_URL not set' }, () => {
  const name = `nexus_test_${process.pid}_${Date.now()}`;
  let admin: pg.Client;
  let client: pg.Client;
  let dir: string;

  before(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(adminUrl as string);
    url.pathname = `/${name}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    for (const role of ['web_user', 'integration', 'service', 'platform']) {
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
    }
    dir = await mkdtemp(join(tmpdir(), 'nexus-mig-'));
  });

  after(async () => {
    await client?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const tracks = () => [{ name: 'framework' as const, dir: frameworkDir }, { name: 'project' as const, dir }];

  it('applies framework then project migrations and is idempotent', async () => {
    await writeFile(join(dir, '001_orders.sql'), 'CREATE TABLE app.orders (id bigint PRIMARY KEY);');
    const first = await migrate(client, tracks());
    assert.equal(first.at(-1), 'project/001_orders.sql');
    assert.ok(first.indexOf('framework/001_foundation.sql') < first.indexOf('project/001_orders.sql'));
    assert.deepEqual(await migrate(client, tracks()), []);
  });

  it('keeps separate ledgers per track', async () => {
    const { rows } = await client.query('SELECT track, count(*)::int AS n FROM core.migrations GROUP BY track ORDER BY track');
    assert.deepEqual(rows.map((r) => r.track), ['framework', 'project']);
  });

  it('rejects a changed migration', async () => {
    await writeFile(join(dir, '001_orders.sql'), 'CREATE TABLE app.orders (id bigint PRIMARY KEY, extra int);');
    await assert.rejects(migrate(client, tracks()), (e: MigrationError) => e.code === 'migration_modified');
    await writeFile(join(dir, '001_orders.sql'), 'CREATE TABLE app.orders (id bigint PRIMARY KEY);');
  });

  it('rolls back a failing migration and reports it', async () => {
    await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE app.t1 (id int); SELECT nope();');
    await assert.rejects(migrate(client, tracks()), (e: MigrationError) => e.code === 'migration_failed');
    assert.equal((await client.query(`SELECT to_regclass('app.t1') AS t`)).rows[0].t, null);
    await rm(join(dir, '002_bad.sql'));
  });

  it('rejects explicit transaction control and bad names', async () => {
    await writeFile(join(dir, '002_tx.sql'), 'BEGIN; SELECT 1; COMMIT;');
    await assert.rejects(migrate(client, tracks()), (e: MigrationError) => e.code === 'migration_transaction');
    await rm(join(dir, '002_tx.sql'));
    await writeFile(join(dir, 'Bad Name.sql'), 'SELECT 1;');
    await assert.rejects(migrate(client, tracks()), (e: MigrationError) => e.code === 'migration_name');
  });
});
