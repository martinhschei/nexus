import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { problem, type Problem } from './problem.js';
import { translatePgError } from './translate.js';
import { loadSpecs, canonical, type LoadedSpec, type ModelSpec } from './models/spec.js';
import { attempt, identity, outboxMark, outboxSince, type Role } from './models/tests.js';
import { qi } from './models/compile.js';
import type { FetchMock } from './outbound.js';

// A Nexus manifest is a directory (or a map of path -> content) that together with the Nexus framework is a
// complete application:
//   nexus.manifest.json   name + framework/contract version
//   models/*.json         one model per file
//   tests/*.json          saved request cases, replayed by `check`
export const MANIFEST_FILE = 'nexus.manifest.json';
const ROLES: Role[] = ['web_user', 'integration', 'service'];

export interface ManifestMeta { name: string; contract: number; framework?: string }
export interface SavedStep { method: string; model?: string; endpoint?: string; input?: unknown; query?: string; body?: Record<string, unknown>; as?: { role?: string; scope?: string; user?: string }; save?: string; fetch_mocks?: FetchMock[]; secrets?: Record<string, string>; expect?: { ok?: boolean; code?: string; field?: string; rows?: number; body?: unknown; events?: Array<{ room: string; type: string }> } }
export interface SavedTest { name: string; description?: string; as?: { role?: string; scope?: string; user?: string }; steps: SavedStep[] }
export interface Manifest { meta: ManifestMeta; models: LoadedSpec[]; tests: SavedTest[]; extensions: Record<string, string>; problems: Problem[] }

// Runs a saved endpoint step; supplied by the caller because it needs the runner and the bundled extensions.
export type EndpointRunner = (step: SavedStep, caller: { role: string; scope?: string }, file: string) => Promise<{ ok: boolean; result?: unknown; problem?: Problem; found: boolean }>;

const bad = (file: string, detail: string, hint: string, pointer?: string) =>
  problem('manifest_invalid', `${file}: ${detail}`, hint, { location: { file, ...(pointer ? { pointer } : {}) } });

export function parseSavedTest(name: string, raw: unknown): { test?: SavedTest; problems: Problem[] } {
  const file = `tests/${name}.json`;
  const o = raw as Partial<SavedTest> | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.steps) || !o.steps.length) {
    return { problems: [bad(file, 'a test needs a non-empty "steps" array', 'Use {"description":"...","steps":[{"method":"POST","model":"customer","body":{...},"expect":{"ok":true}}]}', '/steps')] };
  }
  const problems: Problem[] = [];
  if (o.as?.role !== undefined && !ROLES.includes(o.as.role as Role)) problems.push(bad(file, `unknown role "${o.as.role}"`, `Use one of: ${ROLES.join(', ')}`, '/as/role'));
  o.steps.forEach((s, i) => {
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(String(s?.method))) problems.push(bad(file, `step ${i}: method must be GET, POST, PATCH or DELETE`, 'Set "method" to one of GET, POST, PATCH, DELETE', `/steps/${i}/method`));
    if (typeof s?.endpoint === 'string') {
      if (!s.endpoint.startsWith('/')) problems.push(bad(file, `step ${i}: "endpoint" must be the declared route such as "/hello"`, 'Use the route from the extension declaration, not the full /api/v1/x path', `/steps/${i}/endpoint`));
    } else if (typeof s?.model !== 'string') problems.push(bad(file, `step ${i}: "model" (or "endpoint") is required`, 'Name the model the request is for, or the extension route to call', `/steps/${i}/model`));
    if (s?.as?.role !== undefined && !ROLES.includes(s.as.role as Role)) problems.push(bad(file, `step ${i}: unknown role "${s.as.role}"`, `Use one of: ${ROLES.join(', ')}`, `/steps/${i}/as/role`));
    if (s?.save !== undefined && !/^[a-z_][a-z0-9_]*$/.test(String(s.save))) problems.push(bad(file, `step ${i}: "save" must be a lowercase name`, 'Use e.g. "save": "ticket", then refer to it as "$ticket" (the id) or "$ticket.title"', `/steps/${i}/save`));
    if (typeof s?.endpoint !== 'string' && ['PATCH', 'DELETE'].includes(String(s?.method)) && !s.query) problems.push(bad(file, `step ${i}: ${s.method} needs a "query" such as "id=eq.1"`, 'Add "query": "id=eq.<id>" so the case is explicit', `/steps/${i}/query`));
  });
  return problems.length ? { problems } : { test: { name, ...(o.description ? { description: o.description } : {}), ...(o.as ? { as: o.as } : {}), steps: o.steps }, problems };
}

export async function loadManifest(dir: string): Promise<Manifest> {
  const problems: Problem[] = [];
  let meta: ManifestMeta = { name: 'app', contract: 1 };
  const metaPath = join(dir, MANIFEST_FILE);
  if (!existsSync(metaPath)) problems.push(bad(MANIFEST_FILE, 'file not found', `Create ${MANIFEST_FILE} with {"name":"<app>","contract":1}`));
  else {
    try { meta = JSON.parse(await readFile(metaPath, 'utf8')); } catch (e) { problems.push(bad(MANIFEST_FILE, (e as Error).message, 'Fix the JSON syntax')); }
    if (meta.contract !== 1) problems.push(bad(MANIFEST_FILE, `contract ${String(meta.contract)} is not supported`, 'Use "contract": 1', '/contract'));
  }
  const loaded = existsSync(join(dir, 'models')) ? await loadSpecs(join(dir, 'models')) : { specs: [], problems: [] };
  problems.push(...loaded.problems);
  const tests: SavedTest[] = [];
  const testDir = join(dir, 'tests');
  if (existsSync(testDir)) {
    for (const file of (await readdir(testDir)).filter((f) => f.endsWith('.json')).sort()) {
      const name = file.replace(/\.json$/, '');
      let raw: unknown;
      try { raw = JSON.parse(await readFile(join(testDir, file), 'utf8')); } catch (e) { problems.push(bad(`tests/${file}`, (e as Error).message, 'Fix the JSON syntax')); continue; }
      const parsed = parseSavedTest(name, raw);
      problems.push(...parsed.problems);
      if (parsed.test) tests.push(parsed.test);
    }
  }
  const extensions: Record<string, string> = {};
  const extDir = join(dir, 'extensions');
  if (existsSync(extDir)) for (const file of (await readdir(extDir)).filter((f) => f.endsWith('.ts')).sort()) extensions[`extensions/${file}`] = await readFile(join(extDir, file), 'utf8');
  return { meta, models: loaded.specs, tests, extensions, problems };
}

// path -> file content, the same layout on disk and over HTTP.
export function manifestFiles(meta: ManifestMeta, specs: ModelSpec[], tests: SavedTest[], extensions: Record<string, string> = {}): Record<string, string> {
  const files: Record<string, string> = { [MANIFEST_FILE]: JSON.stringify(meta, null, 2) + '\n' };
  for (const s of specs) files[`models/${s.name}.json`] = canonical(s);
  for (const { name, ...rest } of tests) files[`tests/${name}.json`] = JSON.stringify(rest, null, 2) + '\n';
  Object.assign(files, extensions);
  return files;
}

// Identifies the app content (models and tests, not the app name) so a client can tell whether the service changed since it last synced.
export function manifestHash(files: Record<string, string>): string {
  const h = createHash('sha256');
  for (const path of Object.keys(files).filter((p) => p !== MANIFEST_FILE).sort()) h.update(`${path}\0${files[path]}\0`);
  return h.digest('hex');
}

export async function writeManifest(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, content);
  }
}

function filters(query: string | undefined, file: string, i: number): { where: string; params: unknown[]; problem?: Problem } {
  const parts = (query ?? '').replace(/^\?/, '').split('&').filter(Boolean).filter((p) => !/^(limit|offset|order|select)=/.test(p));
  const where: string[] = [];
  const params: unknown[] = [];
  for (const p of parts) {
    const m = /^([a-z_][a-z0-9_]*)=(eq|neq|is|not\.is|in)\.(.*)$/.exec(p);
    const op = m?.[2];
    const arg = m?.[3] as string;
    if (!m || (op === 'is' || op === 'not.is') && arg !== 'null') return { where: '', params, problem: bad(file, `step ${i}: unsupported filter "${p}"`, 'Saved tests support column=eq.<value>, neq.<value>, is.null, not.is.null and in.(a,b)', `/steps/${i}/query`) };
    const col = qi(m[1] as string);
    if (op === 'is' || op === 'not.is') { where.push(`${col} IS ${op === 'is' ? '' : 'NOT '}NULL`); continue; }
    if (op === 'in') {
      const items = arg.replace(/^\(|\)$/g, '').split(',').map((v) => decodeURIComponent(v));
      where.push(`${col}::text = ANY($${params.push(items)})`);
      continue;
    }
    params.push(decodeURIComponent(arg));
    where.push(`${col}${op === 'neq' ? ' <> ' : ' = '}$${params.length}`);
  }
  return { where: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
}

// Replays saved tests against a database that already has the models, each file in its own rolled-back transaction.
export async function runSavedTests(client: pg.Client, specs: ModelSpec[], tests: SavedTest[], runEndpoint?: EndpointRunner): Promise<{ passed: number; problems: Problem[] }> {
  const out = { passed: 0, problems: [] as Problem[] };
  for (const test of tests) {
    const file = `tests/${test.name}.json`;
    const saved = new Map<string, Record<string, unknown>>();
    await client.query('BEGIN');
    try {
      // Named users of a tenant: use "as": {"user": "bob"} on a step, and "$user_bob" (his id) in bodies and queries.
      for (const step of test.steps) {
        const user = step.as?.user ?? test.as?.user;
        const urole = (step.as?.role ?? test.as?.role ?? 'web_user') as Role;
        if (user && urole !== 'service') saved.set(`user_${user}`, { id: (await identity(client, urole, step.as?.scope ?? test.as?.scope ?? 'sandbox', user)).sub });
      }
      for (const [i, step] of test.steps.entries()) {
        const role = (step.as?.role ?? test.as?.role ?? 'web_user') as Role;
        const scope = role === 'service' ? null : step.as?.scope ?? test.as?.scope ?? 'sandbox';
        if (step.endpoint !== undefined) {
          const caller = { role, ...(scope ? { scope } : {}) };
          const expect = step.expect ?? {};
          const location = { file, pointer: `/steps/${i}`, step: i };
          const stepFail = (detail: string, hint: string, extra: Record<string, unknown> = {}) => out.problems.push(problem('saved_test_failed', `${file} step ${i} (${step.method} ${step.endpoint}): ${detail}`, hint, { location, context: { request: { method: step.method, endpoint: step.endpoint, input: step.input }, as: caller, expected: expect, ...extra } }));
          if (!runEndpoint) { stepFail('endpoint steps cannot run here', 'Run the check through the admin API of a Nexus that has the runner'); break; }
          const r = await runEndpoint(step, caller, file);
          if (!r.found) { stepFail(`no extension serves ${step.method} ${step.endpoint}`, 'Add extensions/<name>.ts with that route and method, or fix "endpoint"/"method" in the step'); break; }
          const wantOk = expect.ok ?? true;
          if (wantOk !== r.ok) {
            stepFail(wantOk ? `expected success but got ${r.problem?.code}: ${r.problem?.detail}` : 'expected a failure but the call succeeded', wantOk ? (r.problem?.hint ?? 'Fix the extension or the input') : 'Fix the extension or correct the expectation', r.ok ? { actual: r.result } : { actual: { code: r.problem?.code } });
            break;
          }
          if (!r.ok && expect.code && r.problem?.code !== expect.code) { stepFail(`expected problem "${expect.code}" but got "${r.problem?.code}"`, r.problem?.hint ?? 'Fix the extension or the expectation'); break; }
          if (r.ok && expect.body !== undefined && !isSubset(expect.body, r.result)) { stepFail('the response body does not contain the expected values', 'Fix the extension, or update expect.body (it matches as a subset of the response)', { actual: r.result }); break; }
          if (step.save && r.ok && r.result && typeof r.result === 'object') saved.set(step.save, r.result as Record<string, unknown>);
          out.passed++;
          continue;
        }
        let actual: unknown;
        const model = step.model as string;
        const fail = (detail: string, hint: string) => out.problems.push(problem('saved_test_failed', `${file} step ${i} (${step.method} ${model}): ${detail}`, hint, {
          location: { file, pointer: `/steps/${i}`, model, step: i },
          context: { request: { method: step.method, model, ...(step.query ? { query: step.query } : {}), ...(step.body ? { body: step.body } : {}) }, as: { role, ...(scope ? { scope } : {}) }, expected: step.expect ?? { ok: true }, ...(actual !== undefined ? { actual } : {}) }
        }));
        if (!specs.some((s) => s.name === model)) { fail(`unknown model "${model}"`, `Use one of: ${specs.map((s) => s.name).join(', ')}`); break; }
        const view = `api.${qi(model)}`;
        const resolved = resolveRefs({ query: step.query, body: step.body }, saved);
        if (resolved.missing) { fail(`unknown reference ${resolved.missing}`, 'Reference a value saved by an earlier step: set "save": "name" on that step, then use "$name" (the id) or "$name.field"'); break; }
        const f = filters(resolved.value.query, file, i);
        if (f.problem) { out.problems.push(f.problem); break; }
        const body = resolved.value.body ?? {};
        const cols = Object.keys(body);
        const vals = cols.map((c) => body[c]);
        const offset = f.params.length;
        const sql = step.method === 'POST' ? `INSERT INTO ${view} (${cols.map(qi).join(', ')}) VALUES (${cols.map((_, n) => `$${n + 1}`).join(', ')}) RETURNING *`
          : step.method === 'GET' ? `SELECT * FROM ${view}${f.where}`
            : step.method === 'DELETE' ? `DELETE FROM ${view}${f.where}`
              : `UPDATE ${view} SET ${cols.map((c, n) => `${qi(c)} = $${offset + n + 1}`).join(', ')}${f.where}`;
        const params = step.method === 'POST' ? vals : step.method === 'GET' || step.method === 'DELETE' ? f.params : [...f.params, ...vals];
        const mark = step.expect?.events ? await outboxMark(client) : 0;
        const result = await attempt(client, role, scope, sql, params, step.as?.user ?? test.as?.user);
        const expect = step.expect ?? {};
        actual = result.error ? { ok: false, ...(() => { const q = translatePgError(result.error, specs, step.model); return { code: q.code, errors: q.errors?.map((e) => e.field) }; })() } : { ok: true, rows: result.rowCount };
        const wantOk = expect.ok ?? true;
        const gotOk = !result.error;
        if (wantOk !== gotOk) {
          const p = result.error ? translatePgError(result.error, specs, step.model) : undefined;
          fail(wantOk ? `expected success but got ${p?.code}: ${p?.detail}` : 'expected a failure but the request succeeded', wantOk ? (p?.hint ?? 'Fix the model or the request') : 'Tighten the model (constraints, grants) or correct the expectation');
          break;
        }
        if (result.error) {
          const p = translatePgError(result.error, specs, step.model);
          if (expect.code && p.code !== expect.code) { fail(`expected problem "${expect.code}" but got "${p.code}"`, p.hint); break; }
          if (expect.field && !p.errors?.some((e) => e.field === expect.field)) { fail(`expected an error on field "${expect.field}" but got ${JSON.stringify(p.errors?.map((e) => e.field) ?? [])}`, p.hint); break; }
        } else if (expect.rows !== undefined && result.rowCount !== expect.rows) {
          fail(`expected ${expect.rows} row(s) but got ${result.rowCount}`, `The step ran as ${role}${scope ? ` in tenant "${scope}"` : ''}; rows of other tenants are invisible. Set "as": {"scope": "..."} on the step to act as another tenant, or update the expectation if the new behaviour is intended`); break;
        }
        if (step.save && !result.error) saved.set(step.save, (result.rows[0] ?? {}) as Record<string, unknown>);
        if (!result.error && expect.events) {
          const emitted = (await outboxSince(client, mark)).map((e) => ({ room: e.room, type: e.type }));
          const want = expect.events.map((e) => ({ room: e.room.replace(/\$([a-z_][a-z0-9_]*)/g, (w, n: string) => String(saved.get(n)?.id ?? w)), type: e.type }));
          const missing = want.filter((w) => !emitted.some((e) => e.room === w.room && e.type === w.type));
          const extra = emitted.filter((e) => !want.some((w) => w.room === e.room && w.type === e.type));
          if (missing.length || extra.length) { actual = { events: emitted }; fail(`stream events differ: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}`, 'List every room the write reaches as {room, type} (type is <model>.created|updated|deleted); "events": [] expects none. Events need a "stream" setting on the model'); break; }
        }
        out.passed++;
      }
    } finally {
      await client.query('ROLLBACK');
    }
  }
  return out;
}

// True when every key/element in `want` appears in `got` (objects match as subsets, scalars by equality).
function isSubset(want: unknown, got: unknown): boolean {
  if (want && typeof want === 'object' && !Array.isArray(want)) {
    return !!got && typeof got === 'object' && Object.entries(want).every(([k, v]) => isSubset(v, (got as Record<string, unknown>)[k]));
  }
  return JSON.stringify(want) === JSON.stringify(got);
}

// Replaces "$name" (the saved row's id) and "$name.field" in a step's query and body with values saved by earlier steps.
function resolveRefs<T>(value: T, saved: Map<string, Record<string, unknown>>): { value: T; missing?: string } {
  let missing: string | undefined;
  const pattern = /\$([a-z_][a-z0-9_]*)(?:\.([a-z_][a-z0-9_]*))?/g;
  const swap = (s: string) => s.replace(pattern, (whole, name: string, field?: string) => {
    const v = saved.get(name)?.[field ?? 'id'];
    if (v === undefined) { missing ??= whole; return whole; }
    return String(v);
  });
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const exact = /^\$([a-z_][a-z0-9_]*)(?:\.([a-z_][a-z0-9_]*))?$/.exec(v);
      const hit = exact ? saved.get(exact[1] as string)?.[exact[2] ?? 'id'] : undefined;
      if (exact && hit === undefined) missing ??= v;
      return hit !== undefined ? hit : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(value) as T;
  const q = out as unknown as { query?: unknown };
  if (q && typeof q === 'object' && typeof q.query === 'string') q.query = swap(q.query);
  return missing ? { value: out, missing } : { value: out };
}
