import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadManifest, manifestFiles, writeManifest } from './manifest.js';
import { problem, type Problem } from './problem.js';
import type { AdminResult } from './admin.js';
import type { TryExtensionResult } from './extensions.js';

// Talks to a running Nexus service: `push` sends a manifest directory to plan/check/apply, `pull` writes the
// service's current state as a manifest directory. Same engine and answers as the HTTP admin API.
// `nexus.lock.json` records the service hash at the last sync, so a push can refuse to overwrite changes
// that were made directly on the service and are not in the folder (drift). Commit it with the manifest.
const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const LOCK_FILE = 'nexus.lock.json';
const base = (url: string) => url.replace(/\/$/, '');

interface Exported { files: Record<string, string>; hash: string }

async function fetchExport(url: string, token: string): Promise<Exported> {
  const res = await fetch(`${base(url)}/api/v1/admin/manifest`, { headers: headers(token) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
  return await res.json() as Exported;
}

async function readLock(dir: string): Promise<string | undefined> {
  try { return (JSON.parse(await readFile(join(dir, LOCK_FILE), 'utf8')) as { service_hash?: string }).service_hash; } catch { return undefined; }
}

const writeLock = (dir: string, hash: string) => writeFile(join(dir, LOCK_FILE), JSON.stringify({ service_hash: hash }, null, 2) + '\n');

const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v;

// Files whose content differs between the service and the folder, to tell the agent what to look at (formatting and key order are ignored).
function differing(local: Record<string, string>, remote: Record<string, string>): string[] {
  const norm = (s: string | undefined) => { try { return s === undefined ? undefined : JSON.stringify(sortKeys(JSON.parse(s))); } catch { return s?.replace(/\r\n/g, '\n'); } };
  const paths = new Set([...Object.keys(local), ...Object.keys(remote)].filter((p) => p !== 'nexus.manifest.json'));
  return [...paths].filter((p) => norm(local[p]) !== norm(remote[p])).sort();
}

export async function pushManifest(dir: string, url: string, token: string, mode: 'plan' | 'check' | 'apply', force = false, accept: string[] = []): Promise<AdminResult> {
  const manifest = await loadManifest(dir);
  const fail = (problems: Problem[]): AdminResult => ({ ok: false, problems, pending: [], sql: '', endpoints: [] });
  if (manifest.problems.length) return fail(manifest.problems);

  let before: Exported | undefined;
  if (mode !== 'plan' && !force) {
    try { before = await fetchExport(url, token); } catch (e) { return fail([problem('unauthorized', `Could not read the service state: ${(e as Error).message}`, 'Check --url and that --token is an admin token')]); }
    const lock = await readLock(dir);
    const local = manifestFiles(manifest.meta, manifest.models.map((m) => m.spec), manifest.tests, manifest.extensions);
    const serviceOnly = Object.keys(before.files).filter((p) => p !== 'nexus.manifest.json' && !(p in local));
    const drifted = lock ? lock !== before.hash : serviceOnly.length > 0;
    if (drifted) {
      const files = lock ? differing(local, before.files) : serviceOnly;
      return fail([problem('manifest_drift', lock ? 'The service changed since this folder was last synced' : 'The service holds files that are not in this folder', 'Run `nexus pull <dir>` to bring the service state into your folder, review it in git, then push again (or push with --force, which also deletes everything on the service that is not in your folder; on a shared service use POST /api/v1/admin/apply instead, which never prunes)', { context: { files } })]);
    }
  }

  const body = JSON.stringify({ models: manifest.models.map((m) => m.spec), tests: manifest.tests, extensions: manifest.extensions, prune: true, ...(accept.length ? { accept } : {}) });
  const res = await fetch(`${base(url)}/api/v1/admin/${mode}`, { method: 'POST', headers: headers(token), body });
  const data = await res.json() as AdminResult | Problem;
  const result = 'ok' in data ? data : fail([data]);
  if (mode === 'apply' && result.ok) await writeLock(dir, (await fetchExport(url, token)).hash);
  return result;
}

// Runs an UNSAVED extension file once on the service and returns result, logs and problems. Nothing is stored.
export async function tryExtensionRemote(file: string, url: string, token: string, input: unknown, as?: { role?: string; scope?: string }, mocks: { fetch_mocks?: unknown[]; secrets?: Record<string, string> } = {}): Promise<TryExtensionResult> {
  const source = await readFile(file, 'utf8');
  const res = await fetch(`${base(url)}/api/v1/admin/try-extension`, { method: 'POST', headers: headers(token), body: JSON.stringify({ file: file.replace(/\\/g, '/'), source, input, ...(as ? { as } : {}), ...mocks }) });
  const data = await res.json() as TryExtensionResult | Problem;
  return 'problems' in data ? data : { ok: false, problems: [data], logs: [], duration_ms: 0, as: { role: as?.role ?? 'web_user' } };
}

export async function pullManifest(dir: string, url: string, token: string): Promise<string[]> {
  let exported: Exported;
  try { exported = await fetchExport(url, token); } catch (e) { throw new Error(`pull failed: ${(e as Error).message}`); }
  await writeManifest(dir, exported.files);
  await writeLock(dir, exported.hash);
  return Object.keys(exported.files);
}
