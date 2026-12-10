import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { problem, fromError, type Problem } from './problem.js';
import { withScratch } from './scratch.js';
import type { Track } from './migrate.js';
import { endpointsFor, planProject, planSql, writePlan, type Endpoint, type ModelPlan } from './models/plan.js';
import { verifyPlan } from './models/verify.js';
import { runUp, runDown, runStatus, devToken } from './up.js';
import { runInit, resolveUrl, resolveToken } from './init.js';

// nexus plan      [--project <dir>] [--json]            show the SQL and REST endpoints a spec change would produce
// nexus generate  [--name <label>] [--accept <m,..>] [--dry-run]   write the migration and snapshots (after verifying on a scratch DB)
// nexus check     [--project <dir>] [--json]            validate specs, apply everything to a scratch DB, run generated tests
export interface CheckResult {
  ok: boolean;
  problems: Problem[];
  applied: string[];
  models: string[];
  endpoints: Endpoint[];
  tests: { passed: number; failed: number };
  timings_ms: { template: number; clone: number; project: number; total: number };
}

const emptyResult = (problems: Problem[], total = 0): CheckResult => ({
  ok: false, problems, applied: [], models: [], endpoints: [], tests: { passed: 0, failed: 0 },
  timings_ms: { template: 0, clone: 0, project: 0, total }
});

function projectTracks(root: string): Track[] {
  const dir = join(root, 'migrations');
  return existsSync(dir) ? [{ name: 'project', dir }] : [];
}

// Applies the project's migrations plus any not-yet-generated model SQL to a scratch DB, then runs the generated tests.
async function evaluate(root: string, plan: ModelPlan, started: number): Promise<CheckResult> {
  try {
    return await withScratch(projectTracks(root), async (scratch, t, applied) => {
      const { problems, tests } = await verifyPlan(scratch.client, plan);
      return {
        ok: problems.length === 0, problems, applied,
        models: plan.specs.map((s) => s.name), endpoints: plan.endpoints, tests,
        timings_ms: { template: t.template_ms, clone: t.clone_ms, project: t.project_ms, total: Math.round(performance.now() - started) }
      };
    });  } catch (error) {
    return emptyResult([fromError(error)], Math.round(performance.now() - started));
  }
}

const missing = (root: string): Problem[] =>
  existsSync(root) ? [] : [problem('project_not_found', `${root} does not exist`, 'Run from the project repo or pass --project <dir>')];

export async function runCheck(projectDir: string): Promise<CheckResult> {
  const started = performance.now();
  const root = resolve(projectDir);
  if (missing(root).length) return emptyResult(missing(root));
  const plan = await planProject(root);
  if (plan.problems.length) return emptyResult(plan.problems, Math.round(performance.now() - started));
  const result = await evaluate(root, plan, started);
  if (plan.chunks.length) {
    result.problems.push(problem('models_not_generated', `models changed without a migration: ${plan.chunks.map((c) => c.model).join(', ')}`, 'Run `nexus generate`, review the SQL, and commit the migration and snapshot'));
    result.ok = false;
  }
  return result;
}

export interface GenerateResult { ok: boolean; problems: Problem[]; migration?: string; sql: string; notes: string[]; dryRun: boolean }

export async function runGenerate(projectDir: string, options: { name?: string; accept?: string[]; dryRun?: boolean } = {}): Promise<GenerateResult> {
  const root = resolve(projectDir);
  const dryRun = options.dryRun ?? false;
  if (missing(root).length) return { ok: false, problems: missing(root), sql: '', notes: [], dryRun };
  const plan = await planProject(root, options.accept ?? []);
  if (plan.problems.length) return { ok: false, problems: plan.problems, sql: '', notes: plan.notes, dryRun };
  const verified = await evaluate(root, plan, performance.now());
  if (!verified.ok) return { ok: false, problems: verified.problems, sql: planSql(plan), notes: plan.notes, dryRun };
  const migration = dryRun ? undefined : await writePlan(root, plan, options.name);
  return { ok: true, problems: [], ...(migration ? { migration } : {}), sql: planSql(plan), notes: plan.notes, dryRun };
}

export async function runPlan(projectDir: string): Promise<{ ok: boolean; problems: Problem[]; sql: string; endpoints: Endpoint[]; pending: string[] }> {
  const root = resolve(projectDir);
  if (missing(root).length) return { ok: false, problems: missing(root), sql: '', endpoints: [], pending: [] };
  const plan = await planProject(root);
  const endpoints = plan.problems.length ? [] : plan.specs.flatMap(endpointsFor);
  return { ok: plan.problems.length === 0, problems: plan.problems, sql: planSql(plan), endpoints, pending: plan.chunks.map((c) => c.model) };
}

const renderProblem = (p: Problem): string =>
  `${p.code}: ${p.detail}\n  hint: ${p.hint}${p.suggestion ? `\n  did you mean: ${p.suggestion}` : ''}${p.location ? `\n  where: ${Object.entries(p.location).map(([k, v]) => `${k}=${String(v)}`).join(' ')}` : ''}${p.context ? `\n  context: ${JSON.stringify(p.context)}` : ''}`;

function renderEndpoints(endpoints: Endpoint[]): string {
  return endpoints.map((e) => `${e.method.padEnd(6)} ${e.path}  [${e.roles.join(', ')}]\n         ${e.description}${e.columns && e.method !== 'GET' ? `\n         writable: ${e.columns.join(', ')}` : ''}`).join('\n');
}

const option = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  const value = i >= 0 ? args[i + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
};

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  const json = args.includes('--json');
  const project = option(args, 'project') ?? '.';
  const print = (data: unknown, text: string) => console.log(json ? JSON.stringify(data, null, 2) : text);

  if (command === 'check') {
    const r = await runCheck(project);
    print(r, r.ok ? `ok: ${r.models.length} model(s), ${r.tests.passed} generated test(s) passed (${r.timings_ms.total} ms)` : r.problems.map(renderProblem).join('\n'));
    return r.ok ? 0 : 1;
  }
  if (command === 'plan') {
    const r = await runPlan(project);
    print(r, r.ok
      ? `${r.pending.length ? `Pending SQL for: ${r.pending.join(', ')}\n\n${r.sql}` : 'No pending model changes.'}\nEndpoints:\n${renderEndpoints(r.endpoints) || '(none)'}`
      : r.problems.map(renderProblem).join('\n'));
    return r.ok ? 0 : 1;
  }
  if (command === 'generate') {
    const name = option(args, 'name');
    const r = await runGenerate(project, { ...(name ? { name } : {}), accept: option(args, 'accept')?.split(',') ?? [], dryRun: args.includes('--dry-run') });
    print(r, r.ok
      ? `${r.notes.join('\n')}${r.dryRun ? `\n${r.sql}` : r.migration ? `\nWrote migrations/${r.migration}` : '\nNothing to generate.'}`
      : r.problems.map(renderProblem).join('\n'));
    return r.ok ? 0 : 1;
  }
  if (command === 'push' || command === 'pull') {
    const dir = args[0] && !args[0].startsWith('--') ? args[0] : '.';
    const url = await resolveUrl(option(args, 'url'), dir);
    const token = await resolveToken(option(args, 'token'), url, dir);
    const { pushManifest, pullManifest } = await import('./remote.js');
    if (command === 'pull') {
      const files = await pullManifest(dir, url, token);
      print({ ok: true, files }, `Wrote ${files.length} file(s) to ${dir}`);
      return 0;
    }
    const mode = (option(args, 'mode') ?? 'check') as 'plan' | 'check' | 'apply';
    const accept = (option(args, 'accept') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const r = await pushManifest(dir, url, token, mode, args.includes('--force'), accept);
    const risk = (r.destructive ?? []).map((d) => `\n  destructive: ${d.detail}${d.rows !== undefined ? ` (${d.rows} row(s))` : ''}`).join('');
    const gone = r.removed ? `\n  removed: ${[...r.removed.extensions.map((e) => `endpoint ${e}`), ...r.removed.tests.map((t) => `test ${t}`)].join(', ')}` : '';
    print(r, r.ok ? `${mode} ok: ${r.pending.length ? `changes for ${r.pending.join(', ')}` : 'no model changes'}${r.tests ? `, ${r.tests.passed} test(s) passed` : ''}${risk}${gone}` : r.problems.map(renderProblem).join('\n'));
    return r.ok ? 0 : 1;
  }
  if (command === 'try') {
    const file = option(args, 'file');
    if (!file) { console.error('Usage: nexus try --file extensions/<name>.ts [--input <json> | --input-file <path>] [--as <role>[:<scope>]] [--mocks-file <path>] --url <service> --token <admin token>'); return 2; }
    const url = await resolveUrl(option(args, 'url'));
    const token = await resolveToken(option(args, 'token'), url);
    const inputFile = option(args, 'input-file');
    const rawInput = inputFile ? await readFile(inputFile, 'utf8') : option(args, 'input') ?? '{}';
    let input: unknown;
    try { input = JSON.parse(rawInput); } catch { console.error('--input must be valid JSON (in PowerShell prefer --input-file <path>)'); return 2; }
    const mocksFile = option(args, 'mocks-file');
    let mocks: { fetch_mocks?: unknown[]; secrets?: Record<string, string> } = {};
    if (mocksFile) { try { mocks = JSON.parse(await readFile(mocksFile, 'utf8')); } catch { console.error('--mocks-file must be a JSON file like {\"fetch_mocks\":[{\"host\":\"api.example.com\",\"status\":200,\"body\":{}}],\"secrets\":{}}'); return 2; } }
    const [role, scope] = (option(args, 'as') ?? '').split(':');
    const { tryExtensionRemote } = await import('./remote.js');
    const r = await tryExtensionRemote(file, url, token, input, { ...(role ? { role } : {}), ...(scope ? { scope } : {}) }, mocks);
    const logs = r.logs.map((l) => `  log: ${l.message}${l.data !== undefined ? ` ${JSON.stringify(l.data)}` : ''}`).join('\n');
    print(r, r.ok ? `ok as ${r.as.role}${r.as.scope ? `:${r.as.scope}` : ''} (${r.duration_ms} ms)\nresult: ${JSON.stringify(r.result)}${logs ? `\n${logs}` : ''}` : `${r.problems.map(renderProblem).join('\n')}${logs ? `\n${logs}` : ''}`);
    return r.ok ? 0 : 1;
  }
  if (command === 'up') {
    const r = await runUp();
    print(r, r.message);
    return r.ok ? 0 : 1;
  }
  if (command === 'down') return runDown(args.includes('--wipe'));
  if (command === 'status') {
    const r = await runStatus();
    print(r, r.running ? `Nexus is running at ${r.url}` : 'Nexus is not running. Start it with `nexus up`.');
    return r.running ? 0 : 1;
  }
  if (command === 'token') {
    const url = await resolveUrl(option(args, 'url'));
    const token = await devToken(url, option(args, 'role') ?? 'admin');
    if (!token) { console.error(`No development token from ${url}. Is Nexus running (nexus up) and in development mode?`); return 1; }
    console.log(token);
    return 0;
  }
  if (command === 'init') {
    const target = args[0] && !args[0].startsWith('--') ? args[0] : undefined;
    if (!target) { console.error('Usage: nexus init <folder> [--url <service>]'); return 2; }
    const url = option(args, 'url');
    const r = await runInit(target, url ? { url } : {});
    print(r, r.message);
    return r.ok ? 0 : 1;
  }
  console.error('Usage: nexus up | down [--wipe] | status | token | init <folder>\n       nexus <plan|generate|check> [--project <dir>] [--json]\n       nexus push|pull <manifest-dir> --url <service> --token <admin token> [--mode plan|check|apply] [--accept model,model.field] [--force]\n       nexus try --file extensions/<name>.ts [--input <json> | --input-file <path>] [--as <role>[:<scope>]] [--mocks-file <path>] --url <service> --token <admin token>');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
