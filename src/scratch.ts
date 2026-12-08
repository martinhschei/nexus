import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { connectionConfig } from './db.js';
import { frameworkDir, migrate, type Track } from './migrate.js';

// Scratch databases: every check clones a pre-migrated template database (file-level copy, tens of ms),
// applies the project track, and drops the clone. No shared state, no stack restart.
const TEMPLATE = process.env.NEXUS_TEMPLATE_DB ?? 'nexus_template';
const BUILD_LOCK: [number, number] = [2147483000, 3];
const REQUEST_ROLES = ['web_user', 'integration', 'service'];

export function adminConfig(env: NodeJS.ProcessEnv = process.env): pg.ClientConfig {
  if (env.NEXUS_ADMIN_URL) return { connectionString: env.NEXUS_ADMIN_URL };
  if (env.MODELER_DB_PASSWORD) return connectionConfig('modeler', env.MODELER_DB_PASSWORD, 'postgres');
  return connectionConfig('postgres', env.POSTGRES_PASSWORD ?? 'postgres', 'postgres');
}

export interface Scratch {
  name: string;
  client: pg.Client;
  drop(): Promise<void>;
}

// Hash of the framework track: the template is rebuilt whenever it changes.
async function fingerprint(): Promise<string> {
  const hash = createHash('sha256');
  for (const file of (await readdir(frameworkDir)).filter((f) => f.endsWith('.sql')).sort()) {
    hash.update(file).update((await readFile(join(frameworkDir, file), 'utf8')).replace(/\r\n/g, '\n'));
  }
  return hash.digest('hex');
}

function databaseConfig(base: pg.ClientConfig, database: string): pg.ClientConfig {
  if (!base.connectionString) return { ...base, database };
  const url = new URL(base.connectionString);
  url.pathname = `/${database}`;
  return { connectionString: url.toString() };
}

async function ensureRoles(admin: pg.Client): Promise<void> {
  for (const role of ['platform', 'authenticator', ...REQUEST_ROLES]) {
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
  }
}

export async function ensureTemplate(admin: pg.Client, base: pg.ClientConfig): Promise<boolean> {
  await admin.query('SELECT pg_advisory_lock($1, $2)', BUILD_LOCK);
  try {
    const wanted = await fingerprint();
    const current = await admin.query<{ comment: string | null; mine: boolean }>(
      `SELECT shobj_description(oid, 'pg_database') AS comment, pg_get_userbyid(datdba) = current_user AS mine FROM pg_database WHERE datname = $1`, [TEMPLATE]);
    // A template owned by another role (e.g. built earlier by the superuser) cannot be copied by this role, so rebuild it.
    if (current.rows[0]?.comment === wanted && current.rows[0].mine) return false;
    await ensureRoles(admin);
    await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEMPLATE}`);
    const client = new pg.Client(databaseConfig(base, TEMPLATE));
    await client.connect();
    try {
      await migrate(client, [{ name: 'framework', dir: frameworkDir }]);
    } finally {
      await client.end();
    }
    await admin.query(`COMMENT ON DATABASE ${TEMPLATE} IS '${wanted}'`);
    return true;
  } finally {
    await admin.query('SELECT pg_advisory_unlock($1, $2)', BUILD_LOCK);
  }
}

export interface ScratchTimings { template_ms: number; clone_ms: number; project_ms: number }

// Creates an isolated database with the framework applied and then the given project tracks.
export async function createScratch(projectTracks: Track[] = [], base: pg.ClientConfig = adminConfig()): Promise<{ scratch: Scratch; timings: ScratchTimings; applied: string[] }> {
  const admin = new pg.Client(base);
  await admin.connect();
  const name = `nexus_scratch_${process.pid}_${randomBytes(3).toString('hex')}`;
  let client: pg.Client | undefined;
  const drop = async () => {
    await client?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  };
  try {
    let t = performance.now();
    await ensureTemplate(admin, base);
    const template_ms = Math.round(performance.now() - t);
    t = performance.now();
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE}`);
    const clone_ms = Math.round(performance.now() - t);
    client = new pg.Client(databaseConfig(base, name));
    await client.connect();
    t = performance.now();
    // The framework track is already in the clone, so migrate() only applies what is new.
    const applied = await migrate(client, [{ name: 'framework', dir: frameworkDir }, ...projectTracks]);
    const project_ms = Math.round(performance.now() - t);
    return { scratch: { name, client, drop }, timings: { template_ms, clone_ms, project_ms }, applied };
  } catch (error) {
    await drop();
    throw error;
  }
}

export async function withScratch<T>(projectTracks: Track[], fn: (scratch: Scratch, timings: ScratchTimings, applied: string[]) => Promise<T>): Promise<T> {
  const { scratch, timings, applied } = await createScratch(projectTracks);
  try {
    return await fn(scratch, timings, applied);
  } finally {
    await scratch.drop();
  }
}
