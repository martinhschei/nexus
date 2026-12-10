import { readFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { Ajv, type ErrorObject } from 'ajv';
import { didYouMean, problem, type FieldError, type Problem, type ProblemCode } from './problem.js';
import { createOutbound, type FetchMock, type OutboundCall, type OutboundOptions } from './outbound.js';
import { OPERATIONS, type Access, type DbCall, type DbProvider, type DbReply, type DbSession, type DbWrite, type EmittedEvent } from './ext-db.js';
import type { ModelSpec } from './models/spec.js';
import { typecheckExtension } from './typecheck.js';
import { nextRun, parseSchedule } from './schedule.js';

// Extension code, from source to a checked run: bundle (esbuild, SDK baked in) -> inspect in the runner (the modeler
// never executes user code) -> validate the declaration and the input -> invoke in the runner -> validate the output.
// Every failure becomes a problem that names the file and line and says what to change.
const SDK = fileURLToPath(new URL('../sdk/index.ts', import.meta.url));
const SCHEMA = fileURLToPath(new URL('../contract/v1/extension.schema.json', import.meta.url));
const ROLES = ['web_user', 'integration', 'service'];

interface DeclarationBase {
  summary: string;
  description?: string;
  timeoutMs?: number;
  access?: Access;
  emits?: string[];
  fetch?: string[];
  secrets?: string[];
}
export interface EndpointDeclaration extends DeclarationBase {
  kind: 'endpoint';
  route: string;
  method: string;
  role: string | string[];
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
}
// A job runs on a timer, once per tenant, as that tenant's job identity (role integration).
export interface JobDeclaration extends DeclarationBase { kind: 'job'; schedule: string }
export type Declaration = EndpointDeclaration | JobDeclaration;
export const isEndpoint = (d: Declaration): d is EndpointDeclaration => d.kind === 'endpoint';
export const isJob = (d: Declaration): d is JobDeclaration => d.kind === 'job';
export const JOB_ROLE = 'integration';
export interface LogEntry { message: string; data?: unknown }
export interface Caller { sub: string; role: string; scope?: string; tenantId?: string }

export interface TryExtensionResult {
  ok: boolean;
  problems: Problem[];
  result?: unknown;
  logs: LogEntry[];
  duration_ms: number;
  declaration?: Declaration;
  as: { role: string; scope?: string };
  db?: { operations: number; writes: DbWrite[]; events: EmittedEvent[]; rolled_back: boolean };
}

export interface Bundle { code: string; map?: SourceMap }
interface RunnerError { kind: string; message?: string; name?: string; stack?: string; code?: string; detail?: string; hint?: string; field?: string; status?: number }
interface RunnerReply { ok: boolean; declaration?: Declaration; result?: unknown; error?: RunnerError; logs?: LogEntry[]; duration_ms?: number }

const ajv = new Ajv({ allErrors: true, strict: false });
const declarationValidators = new Map<string, ReturnType<Ajv['compile']>>();
const SCHEMA_KINDS = ['endpoint', 'job'];
async function getDeclarationValidator(kind: string) {
  if (!declarationValidators.size) {
    const schema = JSON.parse(await readFile(SCHEMA, 'utf8')) as { definitions: Record<string, object> } & Record<string, unknown>;
    for (const k of SCHEMA_KINDS) declarationValidators.set(k, ajv.compile({ $ref: `#/definitions/${k}`, definitions: schema.definitions }));
  }
  return { validate: declarationValidators.get(kind) as ReturnType<Ajv['compile']>, properties: Object.keys(((JSON.parse(await readFile(SCHEMA, 'utf8')) as { definitions: Record<string, { properties: object }> }).definitions[kind] as { properties: object }).properties) };
}

// Only the SDK may be imported: no npm packages, no relative files, no Node built-ins.
const onlySdk: Plugin = {
  name: 'only-sdk',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point') return undefined;
      if (args.path === '@nexus/sdk') return { path: SDK };
      if (args.importer === SDK) return undefined;
      return { errors: [{ text: `Cannot import "${args.path}": extensions may only import from "@nexus/sdk"`, detail: 'Put everything the endpoint needs in this one file' }] };
    });
  }
};

export async function bundleExtension(source: string, file: string): Promise<{ bundle?: Bundle; problems: Problem[] }> {
  try {
    const out = await build({
      stdin: { contents: source, sourcefile: file, loader: 'ts', resolveDir: fileURLToPath(new URL('../sdk/', import.meta.url)) },
      bundle: true, write: false, outfile: 'bundle.js', format: 'esm', platform: 'neutral', target: 'es2022', sourcemap: 'external', logLevel: 'silent', plugins: [onlySdk]
    });
    const js = out.outputFiles.find((f) => f.path.endsWith('.js'));
    const map = out.outputFiles.find((f) => f.path.endsWith('.map'));
    if (!js || !map) return { problems: [problem('extension_invalid', 'The bundler produced no output', 'Check the file is valid TypeScript', { location: { file } })] };
    return { bundle: { code: js.text, map: new SourceMap(JSON.parse(map.text)) }, problems: [] };
  } catch (e) {
    const errors = (e as { errors?: { text: string; detail?: string; location?: { line: number; column: number; lineText: string } | null }[] }).errors ?? [];
    if (!errors.length) return { problems: [problem('extension_invalid', String((e as Error).message), 'Check the file is valid TypeScript', { location: { file } })] };
    return {
      problems: errors.map((err) => problem('extension_invalid', err.text, typeof err.detail === 'string' && err.detail ? err.detail : 'Fix the syntax at the line shown',
        { location: { file, ...(err.location ? { line: err.location.line } : {}) }, ...(err.location ? { context: { line_text: err.location.lineText.trim(), column: err.location.column } } : {}) }))
    };
  }
}

async function callRunner(runnerUrl: string, path: '/inspect' | '/invoke', body: unknown): Promise<RunnerReply> {
  try {
    const res = await fetch(`${runnerUrl}${path}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    return await res.json() as RunnerReply;
  } catch (e) {
    return { ok: false, error: { kind: 'runner_unavailable', message: `The extension runner is unreachable: ${(e as Error).message}` } };
  }
}

// /invoke is an NDJSON stream: the runner relays every ctx.db / ctx.tx call of the code as a line, the handler answers it
// (the runner never touches the database) and posts the answer back, until the final result line arrives.
type DbHandler = (call: DbCall | OutboundCall) => Promise<DbReply>;
async function invokeRunner(runnerUrl: string, body: unknown, timeoutMs: number, onDb?: DbHandler): Promise<RunnerReply> {
  const unreachable = (e: unknown): RunnerReply => ({ ok: false, error: { kind: 'runner_unavailable', message: `The extension runner is unreachable: ${(e as Error).message}` } });
  try {
    const res = await fetch(`${runnerUrl}/invoke`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs + 5000) });
    if (!res.body) return unreachable(new Error('empty response'));
    const decoder = new TextDecoder();
    let buffer = '';
    let invocation = '';
    let final: RunnerReply | undefined;
    let chain: Promise<unknown> = Promise.resolve();
    const unavailable: DbReply = { ok: false, error: { code: 'x_not_available', detail: 'Database access is not configured for this call', hint: 'Run it through a Nexus that has a database for extensions' } };
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { t: string; invocation?: string; id?: number; call?: DbCall } & RunnerReply;
        if (message.t === 'start') invocation = message.invocation ?? '';
        else if (message.t === 'result') { const { t: _t, ...reply } = message; final = reply; }
        else if (message.t === 'db') {
          chain = chain.then(async () => {
            const answer = onDb ? await onDb(message.call as DbCall | OutboundCall).catch((e: Error): DbReply => ({ ok: false, error: { code: 'x_db_error', detail: e.message, hint: 'Retry; if it persists report it' } })) : unavailable;
            await fetch(`${runnerUrl}/reply/${invocation}`, { method: 'POST', body: JSON.stringify({ id: message.id, ...answer }), signal: AbortSignal.timeout(10000) }).catch(() => undefined);
          });
        }
      }
    }
    await chain;
    return final ?? unreachable(new Error('the runner closed the stream without a result'));
  } catch (e) {
    return unreachable(e);
  }
}

// Frames of the bundled code look like `data:text/javascript;base64,<code>:LINE:COL`; map them back to the TypeScript file.
function sourceFrames(stack: string | undefined, bundle: Bundle, file: string): { frames: string[]; line?: number } {
  const frames: string[] = [];
  let first: number | undefined;
  for (const raw of (stack ?? '').split('\n').slice(1)) {
    const m = /data:text\/javascript;base64,[A-Za-z0-9+/=]+:(\d+):(\d+)/.exec(raw);
    if (!m) { if (/^\s*at /.test(raw) && !/node:internal/.test(raw)) frames.push(raw.trim().replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/g, 'bundle')); continue; }
    const entry = bundle.map?.findEntry(Number(m[1]) - 1, Number(m[2]) - 1);
    const original = entry && 'originalLine' in entry ? entry : undefined;
    if (!original || /sdk[\\/]index\.ts$/.test(original.originalSource)) continue;
    first ??= original.originalLine + 1;
    frames.push(`${raw.trim().replace(/\(.*\)$/, '').trim()} (${file}:${original.originalLine + 1}:${original.originalColumn + 1})`);
  }
  return { frames: frames.slice(0, 6), ...(first ? { line: first } : {}) };
}

const fieldName = (e: ErrorObject): string => {
  const missing = e.keyword === 'required' ? String((e.params as { missingProperty?: string }).missingProperty) : undefined;
  const base = e.instancePath.replace(/^\//, '').replace(/\//g, '.');
  return missing ? (base ? `${base}.${missing}` : missing) : base || '(root)';
};

function toFieldErrors(errors: ErrorObject[] | null | undefined, candidates: string[] = []): FieldError[] {
  return (errors ?? []).map((e): FieldError => {
    const field = fieldName(e);
    const extra = e.keyword === 'additionalProperty' || e.keyword === 'additionalProperties' ? String((e.params as { additionalProperty?: string }).additionalProperty) : undefined;
    const suggestion = extra ? didYouMean(extra, candidates) : undefined;
    const hint = e.keyword === 'required' ? `Provide ${field}`
      : extra ? (suggestion ? `Unknown property "${extra}"; did you mean "${suggestion}"?` : `Remove "${extra}"${candidates.length ? `; allowed: ${candidates.join(', ')}` : ''}`)
        : e.keyword === 'enum' ? `Use one of: ${((e.params as { allowedValues?: unknown[] }).allowedValues ?? []).join(', ')}`
          : e.keyword === 'type' ? `Use a ${String((e.params as { type?: unknown }).type)}` : undefined;
    return { field: extra ?? field, rule: e.keyword, message: `${extra ? `${field}: "${extra}"` : field} ${e.message ?? 'is invalid'}`, expected: e.params, ...(hint ? { hint } : {}) };
  });
}

export async function validateDeclaration(declaration: Declaration, file: string): Promise<Problem[]> {
  const kind = (declaration as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !SCHEMA_KINDS.includes(kind)) {
    return [problem('extension_invalid', `kind must be "endpoint" or "job", not ${JSON.stringify(kind)}`, 'Use defineEndpoint({...}) for an HTTP endpoint or defineJob({...}) for a scheduled job', { location: { file, pointer: '/kind' } })];
  }
  const { validate, properties } = await getDeclarationValidator(kind);
  const problems: Problem[] = [];
  if (!validate(declaration)) {
    const errors = toFieldErrors(validate.errors, properties);
    problems.push(problem('extension_invalid', `The ${kind} declaration is invalid: ${errors.map((e) => e.message).join('; ')}`, errors.find((e) => e.hint)?.hint ?? 'See contract/v1/extension.schema.json', { location: { file }, errors }));
  }
  if (isJob(declaration) && typeof declaration.schedule === 'string') {
    const parsed = parseSchedule(declaration.schedule);
    let error = parsed.error;
    if (parsed.schedule) { try { nextRun(parsed.schedule, new Date()); } catch (e) { error = (e as Error).message; } }
    if (error) problems.push(problem('extension_invalid', `schedule "${declaration.schedule}": ${error}`, "Use an interval ('5m', '2h', '1d') or a UTC cron expression such as '0 3 * * *' (daily at 03:00) or '*/15 * * * *'", { location: { file, pointer: '/schedule' } }));
  }
  for (const key of ['input', 'output'] as const) {
    const schema = isEndpoint(declaration) ? declaration[key] : undefined;
    if (!schema) continue;
    try { ajv.compile(schema); } catch (e) {
      problems.push(problem('extension_invalid', `The ${key} schema is not a valid JSON Schema: ${(e as Error).message}`, `Fix the ${key} schema (JSON Schema draft-07)`, { location: { file, pointer: `/${key}` } }));
    }
  }
  return problems;
}

const FAIL_STATUS: Record<string, number> = { validation_failed: 422, conflict: 409, permission_denied: 403, not_found: 404 };
const KNOWN: readonly string[] = ['validation_failed', 'conflict', 'permission_denied', 'not_found'];

// The handler stopped itself with ctx.fail(code, detail): its own code and hint go straight to the caller.
function handlerFailure(error: RunnerError): Problem {
  const code = String(error.code ?? 'x_failed');
  if (KNOWN.includes(code)) {
    return problem(code as ProblemCode, String(error.detail ?? ''), error.hint ?? 'See the detail', { ...(error.field ? { location: { field: error.field } } : {}) });
  }
  return { code, title: 'The endpoint rejected the request', detail: String(error.detail ?? ''), hint: error.hint ?? 'See the detail', status: error.status ?? FAIL_STATUS[code] ?? 422, ...(error.field ? { location: { field: error.field } } : {}) };
}

function runtimeFailure(error: RunnerError, bundle: Bundle, file: string, logs: LogEntry[], input: unknown, caller: { role: string; scope?: string }): Problem {
  const base = { context: { kind: error.kind, input, as: caller, logs } };
  if (error.kind === 'fail') return { ...handlerFailure(error), context: base.context };
  if (error.kind === 'timeout') return problem('extension_timeout', error.message ?? 'Timed out', 'Remove unbounded loops or slow work, or raise timeoutMs (maximum 10000) in the declaration', { location: { file }, context: base.context });
  if (error.kind === 'throw') {
    const { frames, line } = sourceFrames(error.stack, bundle, file);
    return problem('extension_failed', `${error.name ?? 'Error'}: ${error.message ?? ''}`, `Fix the handler${line ? ` at ${file}:${line}` : ''}; use ctx.log or console.log to see values, then try again`, { location: { file, ...(line ? { line } : {}) }, context: { ...base.context, stack: frames } });
  }
  if (error.kind === 'memory') return problem('extension_failed', error.message ?? 'Out of memory', 'Process less data per call (the limit is 128 MB); page through rows instead of loading all of them', { location: { file }, context: base.context });
  if (error.kind === 'crash') return problem('extension_failed', error.message ?? 'The handler ended without returning', 'Make sure the handler returns a value or a promise that settles; do not call process.exit', { location: { file }, context: base.context });
  if (error.kind === 'bad_output') return problem('extension_output_invalid', error.message ?? 'Bad output', 'Return JSON-serialisable data (objects, arrays, strings, numbers, booleans, null) of at most 1 MiB', { location: { file }, context: base.context });
  return problem('extension_failed', error.message ?? `Runner error: ${error.kind}`, error.kind === 'busy' || error.kind === 'runner_unavailable' ? 'Retry shortly; if it persists, check that the runner service is running' : 'Report this with the request', { location: { file }, context: base.context });
}

export interface PreparedExtension { bundle: Bundle; declaration: Declaration }

// Source -> bundle -> declaration, validated. The handler is never run here (the runner only loads the file).
export async function prepareExtension(runnerUrl: string, source: string, file: string): Promise<{ prepared?: PreparedExtension; declaration?: Declaration; problems: Problem[] }> {
  const { bundle, problems: bundleProblems } = await bundleExtension(source, file);
  if (!bundle) return { problems: bundleProblems };
  const inspected = await callRunner(runnerUrl, '/inspect', { code: bundle.code });
  if (!inspected.ok || !inspected.declaration) {
    const err = inspected.error ?? { kind: 'runner_error' };
    if (err.kind === 'invalid_code' || err.kind === 'throw') {
      const { frames, line } = sourceFrames(err.stack, bundle, file);
      return { problems: [problem('extension_invalid', `The file failed when loaded: ${err.message ?? ''}`, 'Fix the error at the top level of the file; the handler is not run while inspecting', { location: { file, ...(line ? { line } : {}) }, context: { stack: frames } })] };
    }
    if (err.kind === 'invalid_declaration') return { problems: [problem('extension_invalid', err.message ?? 'No endpoint declared', 'Default-export the result of defineEndpoint({ route, method, role, summary, handler }) or defineJob({ schedule, summary, handler }) from "@nexus/sdk"', { location: { file } })] };
    return { problems: [runtimeFailure(err, bundle, file, [], {}, { role: 'web_user' })] };
  }
  const declaration = inspected.declaration;
  const declared = await validateDeclaration(declaration, file);
  return declared.length ? { declaration, problems: declared } : { prepared: { bundle, declaration }, declaration, problems: [] };
}

export const declaredRoles = (d: Declaration): string[] => (isJob(d) ? [JOB_ROLE] : Array.isArray(d.role) ? d.role : [d.role]);
export const extensionPath = (d: EndpointDeclaration): string => `/api/v1/x${d.route}`;

const coercingAjv = new Ajv({ allErrors: true, strict: false, coerceTypes: true });

export interface InvokeOptions { runnerUrl: string; file: string; bundle: Bundle; declaration: Declaration; input: unknown; caller: Caller; db?: DbProvider; dryRun?: boolean; requestId?: string; outbound?: OutboundContext }
// How ctx.fetch and ctx.secret behave: live (approved hosts, real secrets) or mock (try and saved tests).
export type OutboundContext = Pick<OutboundOptions, 'mode' | 'approved' | 'mocks' | 'testSecrets' | 'readSecret' | 'transport'>
export interface InvokeResult { ok: boolean; problems: Problem[]; result?: unknown; logs: LogEntry[]; duration_ms: number; db?: { operations: number; writes: DbWrite[]; events: EmittedEvent[]; rolled_back: boolean } }

// What the endpoint declared it may touch, or a hint on how to declare it.
const hasAccess = (d: Declaration): boolean => Object.values(d.access ?? {}).some((ops) => ops.length > 0) || !!d.emits?.length;

// access names real models and real operations; checked on every plan/check so a removed model cannot leave a stale grant.
export function validateAccess(declaration: Declaration, specs: ModelSpec[], file: string): Problem[] {
  const problems: Problem[] = [];
  const emits = declaration.emits;
  if (emits !== undefined) {
    const bad = !Array.isArray(emits) ? 'emits must be a list of event names' : emits.find((e) => typeof e !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(e) || e.length > 40);
    if (bad !== undefined) problems.push(problem('extension_invalid', typeof bad === 'string' && Array.isArray(emits) ? `"${bad}" is not a valid event name` : String(bad), "Event names look like order.shipped (lower case, a dot, at most 40 characters): emits: ['order.shipped']", { location: { file, pointer: '/emits' } }));
  }
  const access = declaration.access;
  if (access === undefined) return problems;
  if (!access || typeof access !== 'object' || Array.isArray(access)) return [...problems, problem('extension_invalid', 'access must be an object of model -> operations', "Use access: { ticket: ['read', 'update'] }", { location: { file, pointer: '/access' } })];
  for (const [model, ops] of Object.entries(access)) {
    const pointer = `/access/${model}`;
    if (!specs.some((s) => s.name === model)) {
      const suggestion = didYouMean(model, specs.map((s) => s.name));
      problems.push(problem('extension_invalid', `access names unknown model "${model}"`, suggestion ? `Did you mean "${suggestion}"?` : `Known models: ${specs.map((s) => s.name).join(', ') || '(none yet)'}`, { location: { file, pointer }, ...(suggestion ? { suggestion } : {}) }));
      continue;
    }
    const list = Array.isArray(ops) ? ops : [];
    const unknown = list.filter((o) => !(OPERATIONS as readonly string[]).includes(o));
    if (!Array.isArray(ops) || !list.length || unknown.length) {
      const suggestion = unknown.length ? didYouMean(String(unknown[0]), [...OPERATIONS]) : undefined;
      problems.push(problem('extension_invalid', `access.${model} must list operations from: ${OPERATIONS.join(', ')}`, suggestion ? `Did you mean "${suggestion}"?` : `Use access: { ${model}: ['read'] }`, { location: { file, pointer }, ...(suggestion ? { suggestion } : {}) }));
    }
  }
  return problems;
}

// One checked call: role, input schema, run in the runner, output schema. Used by try, saved tests and the live route.
export async function invokeEndpoint(o: InvokeOptions): Promise<InvokeResult> {
  const { declaration, file, caller } = o;
  const as = { role: caller.role, ...(caller.scope ? { scope: caller.scope } : {}) };
  const early = (problems: Problem[]): InvokeResult => ({ ok: false, problems, logs: [], duration_ms: 0 });
  const roles = declaredRoles(declaration);
  if (!roles.includes(caller.role)) {
    const what = isEndpoint(declaration) ? `${declaration.method} ${extensionPath(declaration)}` : `job ${file}`;
    return early([problem('permission_denied', `${what} allows ${roles.join(', ')}, not ${caller.role}`, isEndpoint(declaration) ? `Call it with a token for one of: ${roles.join(', ')}, or add "${caller.role}" to the declared role list` : 'Jobs always run as the tenant job identity (role integration)', { location: { file, pointer: '/role' } })]);
  }
  let input = o.input;
  if (isEndpoint(declaration) && declaration.input) {
    input = structuredClone(input);
    const validate = (declaration.method === 'GET' ? coercingAjv : ajv).compile(declaration.input);
    if (!validate(input)) {
      const errors = toFieldErrors(validate.errors, Object.keys((declaration.input.properties as Record<string, unknown> | undefined) ?? {}));
      return early([problem('validation_failed', `The input does not match the declared input schema: ${errors.map((e) => e.message).join('; ')}`, errors.find((e) => e.hint)?.hint ?? 'Send input that matches the declared schema', { errors, context: { input: o.input, as } })]);
    }
  }
  const timeoutMs = declaration.timeoutMs ?? 2000;
  // One database transaction per invocation, opened as the caller: committed only if the handler returns a valid result.
  let session: DbSession | undefined;
  if (o.db && hasAccess(declaration)) {
    try {
      session = await o.db.open(caller, { access: declaration.access ?? {}, ...(declaration.emits ? { emits: declaration.emits } : {}), timeoutMs, source: isEndpoint(declaration) ? `extension:${declaration.route}` : `job:${file.replace(/^extensions\/|\.ts$/g, '')}`, ...(o.requestId ? { requestId: o.requestId } : {}), ...(o.dryRun ? { dryRun: true } : {}) });
    } catch (e) {
      return early([dbOpenFailure(e as { code?: string; message: string }, file, as)]);
    }
  }
  const noAccess: DbReply = { ok: false, error: { code: 'permission_denied', status: 403, detail: 'This endpoint did not declare database access', hint: "Add access to defineEndpoint, e.g. access: { ticket: ['read'] } (operations: read, create, update, delete), then check again" } };
  const noDb: DbReply = { ok: false, error: { code: 'x_not_available', detail: 'Database access is not configured for this call', hint: 'Run it through a Nexus that has a database for extensions' } };
  const outbound = createOutbound({ declared: declaration.fetch ?? [], secrets: declaration.secrets ?? [], ...(caller.tenantId ? { tenantId: caller.tenantId } : {}), ...(o.outbound ?? { mode: 'mock' as const, approved: [] }) });
  const dbHandler: DbHandler | undefined = o.db ? (call) => (session ? session.call(call as DbCall) : Promise.resolve(noAccess)) : undefined;
  const onDb: DbHandler = (call) => (call.kind === 'fetch' || call.kind === 'secret' ? outbound(call) : dbHandler ? dbHandler(call) : Promise.resolve(noDb));
  let outcome: InvokeResult;
  try {
    outcome = await finishInvoke(await invokeRunner(o.runnerUrl, { code: o.bundle.code, input, caller, ...(declaration.timeoutMs ? { timeoutMs: declaration.timeoutMs } : {}) }, timeoutMs, onDb), o, input, as);
  } catch (e) {
    await session?.finish(false).catch(() => undefined);
    throw e;
  }
  if (session) {
    try { await session.finish(outcome.ok); } catch (e) {
      return { ...outcome, ok: false, problems: [problem('extension_failed', `The database transaction could not be completed: ${(e as Error).message}`, 'Nothing was saved. Retry; if it persists, the write conflicts with another change', { location: { file }, context: { as } })] };
    }
    outcome = { ...outcome, db: { operations: session.operations, writes: [...session.writes], events: [...session.events], rolled_back: !outcome.ok || !!o.dryRun } };
  }
  return outcome;
}

function dbOpenFailure(e: { code?: string; message: string }, file: string, as: { role: string; scope?: string }): Problem {
  const denied = e.code === 'PT401' || e.code === 'PT403' || e.code === '42501';
  return problem(denied ? 'permission_denied' : 'extension_failed', `Could not open the database for this call: ${e.message}`, denied ? 'The caller has no right to use data (check the token role and tenant)' : 'Retry shortly; if it persists, check the database service', { location: { file }, context: { as } });
}

function finishInvoke(reply: RunnerReply, o: InvokeOptions, input: unknown, as: { role: string; scope?: string }): InvokeResult {
  const { declaration, file } = o;
  const logs = reply.logs ?? [];
  const duration_ms = reply.duration_ms ?? 0;
  if (!reply.ok) return { ok: false, problems: [runtimeFailure(reply.error ?? { kind: 'runner_error' }, o.bundle, file, logs, input, as)], logs, duration_ms };
  if (isEndpoint(declaration) && declaration.output) {
    const validate = ajv.compile(declaration.output);
    if (!validate(reply.result)) {
      const errors = toFieldErrors(validate.errors, Object.keys((declaration.output.properties as Record<string, unknown> | undefined) ?? {}));
      return { ok: false, problems: [problem('extension_output_invalid', `The handler returned data that does not match the declared output schema: ${errors.map((e) => e.message).join('; ')}`, errors.find((e) => e.hint)?.hint ?? 'Return what the output schema describes, or correct the schema', { location: { file, pointer: '/output' }, errors, context: { result: reply.result, input, as, logs } })], result: reply.result, logs, duration_ms };
    }
  }
  return { ok: true, problems: [], result: reply.result, logs, duration_ms };
}

export interface TryExtensionOptions {
  runnerUrl: string;
  file: string;
  source: string;
  input?: unknown;
  as?: { role?: string; scope?: string };
  db?: DbProvider;
  specs?: ModelSpec[];
  fetchMocks?: FetchMock[];
  secrets?: Record<string, string>;
}

// `nexus try` for extensions: runs UNSAVED source once and reports everything an agent needs to fix it.
export async function tryExtension(options: TryExtensionOptions): Promise<TryExtensionResult> {
  const { runnerUrl, file, source } = options;
  const input = options.input ?? {};
  const early = (problems: Problem[], extra: Partial<TryExtensionResult> = {}): TryExtensionResult => ({ ok: false, problems, logs: [], duration_ms: 0, as: { role: options.as?.role ?? 'web_user' }, ...extra });

  const { prepared, declaration, problems } = await prepareExtension(runnerUrl, source, file);
  if (!prepared || !declaration) return early(problems, declaration ? { declaration } : {});
  if (options.specs) {
    const typeProblems = await typecheckExtension(source, file, options.specs);
    if (typeProblems.length) return early(typeProblems, { declaration });
  }
  const roles = declaredRoles(declaration);
  const role = options.as?.role ?? roles[0] ?? 'web_user';
  const scope = role === 'service' ? options.as?.scope : options.as?.scope ?? 'sandbox';
  const as = { role, ...(scope ? { scope } : {}) };
  if (!ROLES.includes(role)) return early([problem('validation_failed', `Unknown role "${role}"`, `Use one of: ${ROLES.join(', ')}`, { ...(didYouMean(role, ROLES) ? { suggestion: didYouMean(role, ROLES) as string } : {}) })], { declaration, as });

  const run = await invokeEndpoint({ runnerUrl, file, bundle: prepared.bundle, declaration, input, caller: { sub: 'try-user', ...as }, outbound: { mode: 'mock', approved: [], ...(options.fetchMocks ? { mocks: options.fetchMocks } : {}), ...(options.secrets ? { testSecrets: options.secrets } : {}) }, ...(options.db ? { db: options.db, dryRun: true } : {}) });
  return { ...run, declaration, as };
}
