import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

// Two independent migration tracks with separate ledger rows. The framework track ships in the image;
// the project track comes from the project repo. Framework always runs first.
export type TrackName = 'framework' | 'project';
export interface Track { name: TrackName; dir: string }

export class MigrationError extends Error {
  constructor(readonly code: string, readonly detail: string, readonly hint: string) {
    super(`${code}: ${detail} (${hint})`);
    this.name = 'MigrationError';
  }
}

const FILE = /^(\d{3,})_[a-z0-9_]+\.sql$/;
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\s*;/im;
const LOCK_KEY: [number, number] = [2147483000, 2];

export const frameworkDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'db', 'migrations');

async function listMigrations(track: Track): Promise<string[]> {
  let files: string[];
  try {
    files = await readdir(track.dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const sql = files.filter((f) => f.endsWith('.sql')).sort();
  for (const f of sql) {
    if (!FILE.test(f)) throw new MigrationError('migration_name', `${track.name}/${f} is not a valid migration name`, 'Use NNN_snake_case.sql, e.g. 002_add_orders.sql');
  }
  const numbers = sql.map((f) => f.slice(0, f.indexOf('_')));
  const duplicate = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (duplicate) throw new MigrationError('migration_duplicate', `${track.name} has two migrations numbered ${duplicate}`, 'Renumber the newer one');
  return sql;
}

// Applies pending migrations of each track in order; returns the names applied as `track/file`.
export async function migrate(client: pg.Client, tracks: Track[], log: (line: string) => void = () => {}): Promise<string[]> {
  const applied: string[] = [];
  await client.query('SELECT pg_advisory_lock($1, $2)', LOCK_KEY);
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS core');
    await client.query(`CREATE TABLE IF NOT EXISTS core.migrations (
      track text NOT NULL CHECK (track IN ('framework', 'project')),
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (track, name)
    )`);
    for (const track of tracks) {
      const done = new Map((await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM core.migrations WHERE track = $1', [track.name])).rows.map((r) => [r.name, r.checksum]));
      for (const file of await listMigrations(track)) {
        const sql = await readFile(join(track.dir, file), 'utf8');
        const checksum = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
        const previous = done.get(file);
        if (previous !== undefined) {
          if (previous !== checksum) throw new MigrationError('migration_modified', `${track.name}/${file} changed after it was applied`, 'Never edit an applied migration; add a new one instead');
          continue;
        }
        if (TRANSACTION_CONTROL.test(sql)) throw new MigrationError('migration_transaction', `${track.name}/${file} contains BEGIN/COMMIT`, 'Remove them; each migration already runs in its own transaction');
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('INSERT INTO core.migrations (track, name, checksum) VALUES ($1, $2, $3)', [track.name, file, checksum]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw new MigrationError('migration_failed', `${track.name}/${file}: ${(error as Error).message}`, 'Fix the SQL; the migration was rolled back');
        }
        log(`Applied ${track.name}/${file}`);
        applied.push(`${track.name}/${file}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1, $2)', LOCK_KEY);
  }
  return applied;
}

export function defaultTracks(env: NodeJS.ProcessEnv = process.env): Track[] {
  const tracks: Track[] = [{ name: 'framework', dir: frameworkDir }];
  if (env.PROJECT_MIGRATIONS_DIR) tracks.push({ name: 'project', dir: env.PROJECT_MIGRATIONS_DIR });
  return tracks;
}
