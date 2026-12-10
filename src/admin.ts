import type pg from 'pg';
import { problem, type Problem } from './problem.js';
import { withScratch } from './scratch.js';
import { createAll, endpointsFor, planSpecs, planSql, type Endpoint, type ModelPlan } from './models/plan.js';
import { qi } from './models/compile.js';
import type { Destructive } from './models/diff.js';
import type { LoadedSpec, ModelSpec } from './models/spec.js';
import { verifyPlan } from './models/verify.js';
import { manifestFiles, manifestHash, parseSavedTest, runSavedTests, type EndpointRunner, type SavedTest } from './manifest.js';
import { declaredRoles, extensionPath, invokeEndpoint, isEndpoint, isJob, JOB_ROLE, prepareExtension, validateAccess, type Declaration, type EndpointDeclaration, type JobDeclaration } from './extensions.js';
import { typecheckExtension } from './typecheck.js';
import { scratchProvider, type DbProvider } from './ext-db.js';

// Model authoring as a service: the same plan/check engine as the CLI, but the "current state" is the database
// (core.models) instead of a repo, and apply changes the live database. Runs only in the internal modeler service.
export interface AdminResult {
  ok: boolean;
  problems: Problem[];
  pending: string[];
  sql: string;
  endpoints: Endpoint[];
  tests?: { passed: number; failed: number };
  applied?: boolean;
  timings_ms?: { clone: number; total: number };
  // Data-losing or data-rejecting changes the caller accepted, with the number of rows at risk. Shown by plan, check and apply.
  destructive?: Destructive[];
  // With "prune": true the submission is the whole manifest, so extensions and saved tests that are not in it are removed.
  removed?: { extensions: string[]; tests: string[] };
}

// Hosts an extension may call need a human decision: declared hosts stay unapproved (and apply is refused) until the
// submission carries accept: ["fetch:<host>"]. Removing a host from the code withdraws its approval.
function approveHosts(e: StoredExtension, accept: string[], problems: Problem[]): string[] {
  const declared = e.declaration.fetch ?? [];
  const approved = declared.filter((h) => (e.approved ?? []).includes(h) || accept.includes(`fetch:${h}`));
  const missing = declared.filter((h) => !approved.includes(h));
  if (missing.length) {
    const accepts = missing.map((h) => `"fetch:${h}"`).join(', ');
    problems.push(problem('fetch_host_unapproved', `${e.file} wants to call ${missing.join(', ')}`, `Ask a human whether this extension may send requests to ${missing.join(', ')}. If yes, repeat the request with accept: [${accepts}] (CLI: --accept ${missing.map((h) => `fetch:${h}`).join(',')})`, { location: { file: e.file, pointer: '/fetch' }, context: { hosts: missing } }));
  }
  return approved;
}

const LOCK: [number, number] = [2147483000, 4];

export interface StoredExtension { name: string; file: string; source: string; bundle: string; declaration: Declaration; approved?: string[] }
export type StoredEndpoint = StoredExtension & { declaration: EndpointDeclaration };
export type StoredJob = StoredExtension & { declaration: JobDeclaration };
export const endpointsOf = (list: StoredExtension[]): StoredEndpoint[] => list.filter((e): e is StoredEndpoint => isEndpoint(e.declaration));
export const jobsOf = (list: StoredExtension[]): StoredJob[] => list.filter((e): e is StoredJob => isJob(e.declaration));

export async function loadApplied(live: pg.Client): Promise<ModelSpec[]> {
  return (await live.query('SELECT spec FROM core.models ORDER BY name')).rows.map((r) => r.spec as ModelSpec);
}

export async function loadExtensions(live: pg.Client): Promise<StoredExtension[]> {
  return (await live.query('SELECT name, source, bundle, declaration, approved_fetch FROM core.extensions ORDER BY name')).rows.map((r) => ({
    name: r.name as string, file: `extensions/${r.name as string}.ts`, source: r.source as string, bundle: r.bundle as string, declaration: r.declaration as Declaration, approved: r.approved_fetch as string[]
  }));
}

// Submitted extension files ({"extensions/x.ts": source}) are bundled and validated; they replace stored ones with the same name.
// With prune the submission is the whole manifest: stored extensions that are not in it are removed.
async function mergeExtensions(stored: StoredExtension[], submitted: unknown, runnerUrl: string | undefined, problems: Problem[], prune = false): Promise<{ allExt: StoredExtension[]; incomingExt: StoredExtension[]; removedExt: string[] }> {
  const files = (submitted as { extensions?: unknown } | undefined)?.extensions;
  const incomingExt: StoredExtension[] = [];
  if (files === undefined) return { allExt: prune ? [] : stored, incomingExt, removedExt: prune ? stored.map((e) => e.name) : [] };
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    problems.push(problem('manifest_invalid', 'extensions must be an object of file path -> TypeScript source', 'Send "extensions": {"extensions/hello.ts": "<source>"}', { location: { pointer: '/extensions' } }));
    return { allExt: stored, incomingExt, removedExt: [] };
  }
  for (const [file, source] of Object.entries(files)) {
    const name = /^extensions\/([a-z][a-z0-9_-]*)\.ts$/.exec(file)?.[1];
    if (!name || typeof source !== 'string') {
      problems.push(problem('manifest_invalid', `${file}: extension files must be named extensions/<name>.ts (lowercase letters, digits, - or _) and contain source text`, 'Rename the file, e.g. extensions/close-project.ts', { location: { file } }));
      continue;
    }
    if (!runnerUrl) { problems.push(problem('extension_failed', 'No runner is configured for this Nexus', 'Start the runner service and set RUNNER_URL on the modeler', { location: { file } })); continue; }
    const { prepared, problems: p } = await prepareExtension(runnerUrl, source, file);
    problems.push(...p);
    if (prepared) incomingExt.push({ name, file, source, bundle: prepared.bundle.code, declaration: prepared.declaration });
  }
  const names = new Set(incomingExt.map((e) => e.name));
  const kept = prune ? [] : stored.filter((e) => !names.has(e.name));
  const submittedNames = new Set(Object.keys(files).map((f) => /^extensions\/([a-z][a-z0-9_-]*)\.ts$/.exec(f)?.[1]).filter((n): n is string => !!n));
  const removedExt = prune ? stored.filter((e) => !submittedNames.has(e.name)).map((e) => e.name) : [];
  const allExt = [...kept, ...incomingExt];
  const seen = new Map<string, string>();
  for (const e of endpointsOf(allExt)) {
    const key = `${e.declaration.method} ${e.declaration.route}`;
    const other = seen.get(key);
    if (other) problems.push(problem('extension_invalid', `${e.file} and ${other} both serve ${key}`, 'Give one of them another route or method', { location: { file: e.file, pointer: '/route' } }));
    else seen.set(key, e.file);
  }
  return { allExt, incomingExt, removedExt };
}

const extensionEndpoints = (list: StoredExtension[]): Endpoint[] => list.map((e) => ({
  method: isJob(e.declaration) ? 'JOB' : e.declaration.method,
  path: isJob(e.declaration) ? `/jobs/${e.name}` : extensionPath(e.declaration),
  roles: declaredRoles(e.declaration),
  description: isJob(e.declaration) ? `${e.declaration.summary} (every tenant, schedule: ${e.declaration.schedule} UTC)` : e.declaration.summary,
  ...(e.declaration.access && Object.keys(e.declaration.access).length ? { access: e.declaration.access } : {}),
  ...(e.declaration.fetch?.length ? { fetch: e.declaration.fetch, fetch_approved: e.declaration.fetch.every((h) => (e.approved ?? []).includes(h)) } : {}),
  ...(e.declaration.secrets?.length ? { secrets: e.declaration.secrets } : {})
}) as Endpoint);

function endpointRunner(runnerUrl: string | undefined, all: StoredExtension[], db?: DbProvider): EndpointRunner {
  return async (step, caller) => {
    // A job runs from a saved test as a step with endpoint "/jobs/<name>" (method POST), as the tenant's job identity.
    const job = /^\/jobs\/([a-z][a-z0-9_-]*)$/.exec(step.endpoint ?? '')?.[1];
    const ext = job ? jobsOf(all).find((e) => e.name === job) : endpointsOf(all).find((e) => e.declaration.route === step.endpoint && e.declaration.method === step.method);
    if (!ext || !runnerUrl) return { found: false, ok: false };
    const run = await invokeEndpoint({ runnerUrl, file: ext.file, bundle: { code: ext.bundle }, declaration: ext.declaration, input: step.input ?? {}, caller: { sub: 'saved-test', ...caller, ...(job ? { role: JOB_ROLE } : {}) }, outbound: { mode: 'mock', approved: [], ...(step.fetch_mocks ? { mocks: step.fetch_mocks } : {}), ...(step.secrets ? { testSecrets: step.secrets } : {}) }, ...(db ? { db } : {}) });
    return { found: true, ok: run.ok, result: run.result, ...(run.problems[0] ? { problem: run.problems[0] } : {}) };
  };
}

export async function loadTests(live: pg.Client): Promise<SavedTest[]> {
  return (await live.query('SELECT name, spec FROM core.saved_tests ORDER BY name')).rows.map((r) => ({ name: r.name as string, ...(r.spec as object) }) as SavedTest);
}

// Submitted tests replace stored ones with the same name. With prune the submission is the whole manifest.
function mergeTests(stored: SavedTest[], submitted: unknown, problems: Problem[], prune = false): { all: SavedTest[]; incoming: SavedTest[]; removedTests: string[] } {
  const list = (submitted as { tests?: unknown } | undefined)?.tests;
  const incoming: SavedTest[] = [];
  if (list !== undefined && !Array.isArray(list)) problems.push(problem('manifest_invalid', 'tests must be an array', 'Send "tests": [{"name":"...","steps":[...]}]', { location: { pointer: '/tests' } }));
  else (list as Array<{ name?: unknown }> | undefined)?.forEach((t, i) => {
    if (typeof t?.name !== 'string' || !/^[a-z0-9_-]+$/.test(t.name)) { problems.push(problem('manifest_invalid', `tests[${i}] needs a "name" (lowercase letters, digits, - or _)`, 'Give each saved test a short name', { location: { pointer: `/tests/${i}/name` } })); return; }
    const parsed = parseSavedTest(t.name, t);
    problems.push(...parsed.problems);
    if (parsed.test) incoming.push(parsed.test);
  });
  const names = new Set(incoming.map((t) => t.name));
  return {
    all: [...(prune ? [] : stored.filter((t) => !names.has(t.name))), ...incoming], incoming,
    removedTests: prune ? stored.filter((t) => !names.has(t.name)).map((t) => t.name) : []
  };
}

// Submitted models replace the stored ones with the same name; every other stored model is kept as is, unless the
// submission is the whole manifest ("prune": true): then a stored model that is missing from it is a drop request,
// which is refused unless the caller accepts it by name.
export function planFromSubmission(applied: ModelSpec[], submitted: unknown, accept: string[] = []): ModelPlan {
  const problems: Problem[] = [];
  const list = (submitted as { models?: unknown } | undefined)?.models;
  const prune = (submitted as { prune?: unknown } | undefined)?.prune === true;
  const incoming: ModelSpec[] = [];
  const sub = submitted as { tests?: unknown; extensions?: unknown } | undefined;
  const hasOther = Array.isArray(sub?.tests) || (!!sub?.extensions && typeof sub.extensions === 'object');
  const testsOnly = (list === undefined || (Array.isArray(list) && !list.length)) && hasOther;
  if (!testsOnly && (!Array.isArray(list) || !list.length)) {
    problems.push(problem('spec_invalid', 'Body must be {"models": [<model spec>, ...], "tests": [...]}', 'Send one or more model specs in the "models" array (format: GET /api/v1/guide, contract/v1/model.schema.json)', { location: { pointer: '/models' } }));
  } else if (Array.isArray(list)) {
    list.forEach((m, i) => {
      if (m && typeof m === 'object' && typeof (m as ModelSpec).name === 'string') incoming.push(m as ModelSpec);
      else problems.push(problem('spec_invalid', `models[${i}] must be an object with a "name"`, 'Each model needs a name matching its table, e.g. {"name":"customer", ...}', { location: { pointer: `/models/${i}` } }));
    });
  }
  const names = new Set(incoming.map((m) => m.name));
  const loaded: LoadedSpec[] = [...(prune ? [] : applied.filter((a) => !names.has(a.name))), ...incoming].map((spec) => ({ file: `models/${spec.name}.json`, spec }));
  const plan = planSpecs(loaded, problems, new Map(applied.map((a) => [a.name, a])), accept, { generate: true });
  return plan;
}

const summarize = (plan: ModelPlan, only: ModelSpec[]): Pick<AdminResult, 'pending' | 'sql' | 'endpoints'> => ({
  pending: plan.chunks.map((c) => c.model), sql: planSql(plan), endpoints: only.flatMap(endpointsFor)
});

// Rows that a destructive change touches, so the caller sees what is at risk before applying.
async function withRows(live: pg.Client, list: Destructive[]): Promise<Destructive[]> {
  const out: Destructive[] = [];
  for (const d of list) {
    const where = d.change === 'drop_field' ? ` WHERE ${qi(d.field as string)} IS NOT NULL` : '';
    try { out.push({ ...d, rows: Number((await live.query(`SELECT count(*) AS n FROM app.${qi(d.model)}${where}`)).rows[0]?.n ?? 0) }); } catch { out.push(d); }
  }
  return out;
}

const extra = (destructive: Destructive[], removed: { extensions: string[]; tests: string[] }): Pick<AdminResult, 'destructive' | 'removed'> => ({
  ...(destructive.length ? { destructive } : {}),
  ...(removed.extensions.length || removed.tests.length ? { removed } : {})
});

export async function planModels(live: pg.Client, submitted: unknown, accept: string[] = [], runnerUrl?: string): Promise<AdminResult> {
  const { plan, incomingExt, removed } = await prepare(live, submitted, accept, runnerUrl);
  const result = { ok: plan.problems.length === 0, problems: plan.problems, ...summarize(plan, plan.problems.length ? [] : plan.specs) };
  return plan.problems.length ? result : { ...result, endpoints: [...result.endpoints, ...extensionEndpoints(incomingExt)], ...extra(await withRows(live, plan.destructive), removed) };
}

async function prepare(live: pg.Client, submitted: unknown, accept: string[], runnerUrl?: string) {
  const applied = await loadApplied(live);
  const prune = (submitted as { prune?: unknown } | undefined)?.prune === true;
  const plan = planFromSubmission(applied, submitted, accept.filter((a) => !a.startsWith('fetch:')));
  const stored = await loadExtensions(live);
  const merged = mergeTests(await loadTests(live), submitted, plan.problems, prune);
  const ext = await mergeExtensions(stored, submitted, runnerUrl, plan.problems, prune);
  for (const e of ext.incomingExt) e.approved = stored.find((s) => s.name === e.name)?.approved ?? [];
  for (const e of ext.allExt) {
    e.approved = approveHosts(e, accept, plan.problems);
    plan.problems.push(...validateAccess(e.declaration, plan.specs, e.file));
    if (runnerUrl) plan.problems.push(...await typecheckExtension(e.source, e.file, plan.specs));
  }
  return { applied, plan, ...merged, ...ext, removed: { extensions: ext.removedExt, tests: merged.removedTests } };
}

// Rebuilds the live state on a scratch database from the stored models, applies the change, then runs the generated
// tests and every saved test of the manifest.
async function verify(applied: ModelSpec[], plan: ModelPlan, tests: SavedTest[], runEndpoint: (db: DbProvider) => EndpointRunner): Promise<{ problems: Problem[]; tests: { passed: number; failed: number }; clone: number }> {
  return withScratch([], async (scratch, t) => {
    if (applied.length) await scratch.client.query(createAll(applied).join('\n'));
    const generated = await verifyPlan(scratch.client, plan);
    if (generated.problems.length || !tests.length) return { problems: generated.problems, tests: generated.tests, clone: t.clone_ms };
    const saved = await runSavedTests(scratch.client, plan.specs, tests, runEndpoint(scratchProvider(scratch.client, plan.specs)));
    return { problems: saved.problems, tests: { passed: generated.tests.passed + saved.passed, failed: saved.problems.length }, clone: t.clone_ms };
  });
}

export async function checkModels(live: pg.Client, submitted: unknown, accept: string[] = [], runnerUrl?: string): Promise<AdminResult> {
  const started = performance.now();
  const { applied, plan, all, allExt, incomingExt, removed } = await prepare(live, submitted, accept, runnerUrl);
  if (plan.problems.length) return { ok: false, problems: plan.problems, ...summarize(plan, []) };
  const { problems, tests, clone } = await verify(applied, plan, all, (db) => endpointRunner(runnerUrl, allExt, db));
  const summary = summarize(plan, plan.specs);
  return { ok: problems.length === 0, problems, ...summary, endpoints: [...summary.endpoints, ...extensionEndpoints(incomingExt)], tests, ...extra(await withRows(live, plan.destructive), removed), timings_ms: { clone, total: Math.round(performance.now() - started) } };
}

// Check first, then apply to the live database in one transaction. A lock serializes concurrent applies.
export async function applyModels(live: pg.Client, submitted: unknown, actor: string, accept: string[] = [], runnerUrl?: string): Promise<AdminResult> {
  const started = performance.now();
  await live.query('SELECT pg_advisory_lock($1, $2)', LOCK);
  try {
    const { applied, plan, all, incoming, allExt, incomingExt, removed } = await prepare(live, submitted, accept, runnerUrl);
    if (plan.problems.length) return { ok: false, problems: plan.problems, ...summarize(plan, []) };
    const { problems, tests, clone } = await verify(applied, plan, all, (db) => endpointRunner(runnerUrl, allExt, db));
    const base = summarize(plan, plan.specs);
    const destructive = await withRows(live, plan.destructive);
    const summary = { ...base, endpoints: [...base.endpoints, ...extensionEndpoints(incomingExt)], ...extra(destructive, removed) };
    if (problems.length) return { ok: false, problems, ...summary, tests };
    const removals = removed.extensions.length + removed.tests.length;
    if (plan.chunks.length || incoming.length || incomingExt.length || removals) {
      try {
        await live.query('BEGIN');
        if (plan.chunks.length) {
          await live.query(plan.chunks.map((c) => c.sql.join('\n')).join('\n'));
          await live.query('INSERT INTO core.model_migrations (models, sql, actor) VALUES ($1, $2, $3)', [plan.chunks.map((c) => c.model), planSql(plan), actor]);
        }
        if (removed.extensions.length) await live.query('DELETE FROM core.extensions WHERE name = ANY($1)', [removed.extensions]);
        if (removed.tests.length) await live.query('DELETE FROM core.saved_tests WHERE name = ANY($1)', [removed.tests]);
        for (const { name, ...spec } of incoming) {
          await live.query('INSERT INTO core.saved_tests (name, spec) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET spec = EXCLUDED.spec, updated_at = now()', [name, JSON.stringify(spec)]);
        }
        for (const e of incomingExt) {
          await live.query(
            `INSERT INTO core.extensions (name, route, method, source, bundle, declaration, approved_fetch) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (name) DO UPDATE SET route = EXCLUDED.route, method = EXCLUDED.method, source = EXCLUDED.source, bundle = EXCLUDED.bundle, declaration = EXCLUDED.declaration, approved_fetch = EXCLUDED.approved_fetch, updated_at = now()`,
            [e.name, isEndpoint(e.declaration) ? e.declaration.route : null, isEndpoint(e.declaration) ? e.declaration.method : null, e.source, e.bundle, JSON.stringify(e.declaration), e.approved ?? []]);
        }
        await live.query('COMMIT');
      } catch (error) {
        await live.query('ROLLBACK');
        return { ok: false, problems: [problem('model_sql_failed', (error as Error).message, 'Nothing was changed. Run check to see the failing model', {})], ...summary, tests };
      }
    }
    return { ok: true, problems: [], ...summary, tests, applied: plan.chunks.length > 0 || incoming.length > 0 || incomingExt.length > 0 || removals > 0, timings_ms: { clone, total: Math.round(performance.now() - started) } };
  } finally {
    await live.query('SELECT pg_advisory_unlock($1, $2)', LOCK);
  }
}

// The current application as manifest files (path -> content): commit them to a repo to keep the app in source control.
export async function exportManifest(live: pg.Client, name = 'app'): Promise<{ files: Record<string, string>; hash: string }> {
  const extensions = Object.fromEntries((await loadExtensions(live)).map((e) => [e.file, e.source]));
  const files = manifestFiles({ name, contract: 1 }, await loadApplied(live), await loadTests(live), extensions);
  return { files, hash: manifestHash(files) };
}
