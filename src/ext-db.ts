import type pg from 'pg';
import { didYouMean } from './problem.js';
import { isTenant, qi } from './models/compile.js';
import { STANDARD_COLUMNS, type ModelSpec } from './models/spec.js';
import { identity } from './models/tests.js';
import { translatePgError } from './translate.js';

// Database access for extensions (ctx.db / ctx.tx). The code never gets a connection: it sends operations, Nexus runs
// them in Postgres AS THE CALLER (same role, same tenant and user claims, same api views and grants as the data API)
// and only for the models and operations the extension declared in `access`. Everything is parameterised SQL built
// here from validated names; there is no raw SQL path.
export const OPERATIONS = ['read', 'create', 'update', 'delete'] as const;
export type Operation = (typeof OPERATIONS)[number];
export type Access = Record<string, Operation[]>;

const METHOD_OPERATION: Record<string, Operation> = { list: 'read', get: 'read', count: 'read', create: 'create', update: 'update', remove: 'delete' };
const MAX_OPERATIONS = 200;
const MAX_RESULT_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const ROLES = ['web_user', 'integration', 'service'];
const CONDITION_OPERATORS: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

export type DbCall =
  | { kind: 'op'; model: string; method: string; args: unknown[] }
  | { kind: 'emit'; room: string; type: string; data?: unknown }
  | { kind: 'tx'; action: 'begin' | 'commit' | 'rollback' };
export interface DbFailure { code: string; detail: string; hint?: string; field?: string; status?: number }
export type DbReply = { ok: true; value: unknown } | { ok: false; error: DbFailure };
export interface DbWrite { model: string; operation: 'create' | 'update' | 'delete'; id: unknown }
export interface EmittedEvent { room: string; type: string }
export interface SessionCaller { sub: string; role: string; scope?: string; tenantId?: string }

export interface DbSession {
  call(call: DbCall): Promise<DbReply>;
  /** Ends the invocation's transaction. Rolled back when `commit` is false or the session is a dry run. */
  finish(commit: boolean): Promise<void>;
  readonly writes: DbWrite[];
  readonly events: EmittedEvent[];
  readonly operations: number;
}
export interface OpenOptions { access: Access; emits?: string[]; timeoutMs: number; dryRun?: boolean; requestId?: string; source?: string }
export interface DbProvider { open(caller: SessionCaller, options: OpenOptions): Promise<DbSession> }

const fail = (code: string, detail: string, hint?: string, extra: Partial<DbFailure> = {}): DbReply => ({ ok: false, error: { code, detail, ...(hint ? { hint } : {}), ...extra } });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function columnsOf(spec: ModelSpec): string[] {
  return [...STANDARD_COLUMNS.filter((c) => c !== 'nexus_tenant_id' || isTenant(spec)), ...Object.keys(spec.fields)];
}
function writableOf(spec: ModelSpec): string[] { return [...Object.keys(spec.fields), 'external_id']; }

// Unknown field names get a "did you mean" like everywhere else.
function checkColumn(name: string, allowed: string[], where: string): DbReply | undefined {
  if (allowed.includes(name)) return undefined;
  const suggestion = didYouMean(name, allowed);
  return fail('validation_failed', `Unknown field "${name}" in ${where}`, suggestion ? `Did you mean "${suggestion}"?` : `Fields: ${allowed.join(', ')}`, { field: name });
}

interface Built { sql: string; params: unknown[] }

function buildWhere(spec: ModelSpec, where: unknown, params: unknown[]): { sql: string } | DbReply {
  if (where === undefined || where === null) return { sql: '' };
  if (!isObject(where)) return fail('validation_failed', 'where must be an object of field -> condition', 'Use {status: "open"} or {amount: {gte: 10}}');
  const allowed = columnsOf(spec);
  const parts: string[] = [];
  for (const [field, condition] of Object.entries(where)) {
    const bad = checkColumn(field, allowed, `where on ${spec.name}`);
    if (bad) return bad;
    const col = qi(field);
    if (!isObject(condition)) {
      if (condition === null) { parts.push(`${col} IS NULL`); continue; }
      params.push(condition); parts.push(`${col} = $${params.length}`); continue;
    }
    for (const [op, value] of Object.entries(condition)) {
      if (op in CONDITION_OPERATORS) {
        if (value === null) { parts.push(`${col} ${op === 'eq' ? 'IS' : op === 'neq' ? 'IS NOT' : '<>'} NULL`); continue; }
        params.push(value); parts.push(`${col} ${CONDITION_OPERATORS[op]} $${params.length}`);
      } else if (op === 'in') {
        if (!Array.isArray(value)) return fail('validation_failed', `where.${field}.in must be an array`, 'Use {in: ["open", "closed"]}', { field });
        params.push(value); parts.push(`${col} = ANY($${params.length})`);
      } else if (op === 'like') {
        if (typeof value !== 'string') return fail('validation_failed', `where.${field}.like must be a string`, 'Use {like: "Ann%"}', { field });
        params.push(value); parts.push(`${col}::text LIKE $${params.length}`);
      } else if (op === 'is_null') {
        parts.push(`${col} IS ${value === false ? 'NOT ' : ''}NULL`);
      } else {
        const suggestion = didYouMean(op, [...Object.keys(CONDITION_OPERATORS), 'in', 'like', 'is_null']);
        return fail('validation_failed', `Unknown operator "${op}" on ${field}`, suggestion ? `Did you mean "${suggestion}"?` : 'Operators: eq, neq, gt, gte, lt, lte, in, like, is_null', { field });
      }
    }
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '' };
}

function buildOrder(spec: ModelSpec, order: unknown): { sql: string } | DbReply {
  if (order === undefined) return { sql: ' ORDER BY "id"' };
  if (typeof order !== 'string') return fail('validation_failed', 'order must be a string like "created_at.desc,title"', 'Use "field" or "field.desc"; comma-separate several');
  const allowed = columnsOf(spec);
  const parts: string[] = [];
  for (const item of order.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [field = '', direction = 'asc', extra] = item.split('.');
    const bad = checkColumn(field, allowed, `order on ${spec.name}`);
    if (bad) return bad;
    if (extra !== undefined || !['asc', 'desc'].includes(direction)) return fail('validation_failed', `Cannot order by "${item}"`, 'Use "field", "field.asc" or "field.desc"');
    parts.push(`${qi(field)} ${direction.toUpperCase()}`);
  }
  return { sql: parts.length ? ` ORDER BY ${parts.join(', ')}` : ' ORDER BY "id"' };
}

function buildValues(spec: ModelSpec, values: unknown, what: string): { cols: string[]; vals: unknown[] } | DbReply {
  if (!isObject(values) || !Object.keys(values).length) return fail('validation_failed', `${what} needs an object with at least one field`, `Fields: ${writableOf(spec).join(', ')}`);
  const allowed = writableOf(spec);
  const cols = Object.keys(values);
  for (const c of cols) {
    if ((STANDARD_COLUMNS as readonly string[]).includes(c) && c !== 'external_id') {
      return fail('validation_failed', `${c} is set by Nexus and cannot be written`, `Remove ${c}; ${c === 'nexus_tenant_id' ? 'the tenant comes from the caller' : c === 'nexus_user_id' ? 'the creator is the caller' : 'it is managed automatically'}`, { field: c });
    }
    const bad = checkColumn(c, allowed, `${what} on ${spec.name}`);
    if (bad) return bad;
  }
  // json columns take any JSON value, so arrays must not be turned into Postgres arrays by the driver.
  const vals = cols.map((c) => (spec.fields[c]?.type === 'json' && values[c] !== null ? JSON.stringify(values[c]) : values[c]));
  return { cols, vals };
}

const isReply = (v: unknown): v is DbReply => isObject(v) && 'ok' in v;

function build(spec: ModelSpec, method: string, args: unknown[]): Built | DbReply {
  const view = `api.${qi(spec.name)}`;
  const params: unknown[] = [];
  switch (method) {
    case 'list': {
      const options = args[0] ?? {};
      if (!isObject(options)) return fail('validation_failed', 'list(options) takes an object: {where, order, limit, offset}');
      const w = buildWhere(spec, options.where, params); if (isReply(w)) return w;
      const o = buildOrder(spec, options.order); if (isReply(o)) return o;
      const limit = options.limit === undefined ? DEFAULT_LIMIT : Number(options.limit);
      const offset = options.offset === undefined ? 0 : Number(options.offset);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return fail('validation_failed', `limit must be an integer from 1 to ${MAX_LIMIT}`, `Page through rows with limit and offset (default ${DEFAULT_LIMIT})`, { field: 'limit' });
      if (!Number.isInteger(offset) || offset < 0) return fail('validation_failed', 'offset must be an integer of 0 or more', undefined, { field: 'offset' });
      return { sql: `SELECT * FROM ${view}${w.sql}${o.sql} LIMIT ${limit} OFFSET ${offset}`, params };
    }
    case 'count': {
      const w = buildWhere(spec, args[0], params); if (isReply(w)) return w;
      return { sql: `SELECT count(*)::int AS n FROM ${view}${w.sql}`, params };
    }
    case 'get': {
      if (args[0] === undefined || args[0] === null || isObject(args[0])) return fail('validation_failed', 'get(id) needs the id of the row', 'Pass the id, e.g. ctx.db.ticket.get(ticket.id)');
      return { sql: `SELECT * FROM ${view} WHERE "id" = $1`, params: [args[0]] };
    }
    case 'create': {
      const v = buildValues(spec, args[0], 'create'); if (isReply(v)) return v;
      return { sql: `INSERT INTO ${view} (${v.cols.map(qi).join(', ')}) VALUES (${v.cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, params: v.vals };
    }
    case 'update': {
      if (args[0] === undefined || args[0] === null || isObject(args[0])) return fail('validation_failed', 'update(id, patch) needs the id of the row first');
      const v = buildValues(spec, args[1], 'update'); if (isReply(v)) return v;
      return { sql: `UPDATE ${view} SET ${v.cols.map((c, i) => `${qi(c)} = $${i + 1}`).join(', ')} WHERE "id" = $${v.cols.length + 1} RETURNING *`, params: [...v.vals, args[0]] };
    }
    case 'remove': {
      if (args[0] === undefined || args[0] === null || isObject(args[0])) return fail('validation_failed', 'remove(id) needs the id of the row');
      return { sql: `DELETE FROM ${view} WHERE "id" = $1 RETURNING "id"`, params: [args[0]] };
    }
    default: return fail('validation_failed', `ctx.db.${spec.name}.${method} does not exist`, `Methods: ${Object.keys(METHOD_OPERATION).join(', ')}`);
  }
}

export interface SessionInput {
  client: pg.Client;
  /** Shared client already inside a transaction (saved tests, try): the invocation is a savepoint instead of BEGIN/COMMIT. */
  nested: boolean;
  specs: ModelSpec[];
  caller: SessionCaller & { sub: string };
  access: Access;
  emits?: string[];
  requestId?: string;
  timeoutMs: number;
  dryRun: boolean;
  source?: string;
  release?: () => void;
}

export async function openSession(input: SessionInput): Promise<DbSession> {
  const { client, specs, caller, access } = input;
  if (!ROLES.includes(caller.role)) throw new Error(`Unknown role ${caller.role}`);
  const claims = JSON.stringify({ role: caller.role, sub: caller.sub, ...(caller.tenantId ? { nexus_tenant_id: caller.tenantId } : {}), ...(input.requestId ? { request_id: input.requestId } : {}), source: input.source ?? 'extension' });
  const writes: DbWrite[] = [];
  const events: EmittedEvent[] = [];
  const marks: Array<{ writes: number; events: number }> = [];
  let operations = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let finished = false;

  try {
    await client.query(input.nested ? 'SAVEPOINT nx_invocation' : 'BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${Math.max(100, Math.floor(input.timeoutMs))}`);
    await client.query(`SET LOCAL ROLE ${caller.role}`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [claims]);
    await client.query('SELECT api.request_context()');
  } catch (error) {
    await end(false, true);
    throw error;
  }

  async function end(commit: boolean, quiet = false): Promise<void> {
    if (finished) return;
    finished = true;
    try {
      await client.query('RESET ROLE').catch(() => undefined);
      if (input.nested) await client.query(commit ? 'RELEASE SAVEPOINT nx_invocation' : 'ROLLBACK TO SAVEPOINT nx_invocation; RELEASE SAVEPOINT nx_invocation');
      else await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
      if (!quiet) throw error;
    } finally {
      input.release?.();
    }
  }

  // ctx.emit: only events the endpoint declared, only into rooms the caller can read, always inside the caller's tenant.
  async function emit(call: Extract<DbCall, { kind: 'emit' }>): Promise<DbReply> {
    const { room, type, data } = call;
    if (!input.emits?.includes(type)) {
      return fail('permission_denied', `This endpoint did not declare the event "${String(type)}"`, `Add emits: ['${String(type)}'] to defineEndpoint, then check again`, { status: 403 });
    }
    if (typeof room !== 'string' || !/^(tenant|user:[0-9a-f-]{36}|[a-z][a-z0-9_]*:[0-9]{1,18})$/.test(room)) {
      return fail('validation_failed', `"${String(room)}" is not a room name`, 'Rooms look like project:7, tenant or user:<user id>');
    }
    if (data !== undefined && !isObject(data)) return fail('validation_failed', 'ctx.emit data must be an object', 'ctx.emit("project:7", "task.completed", { title })');
    if (++operations > MAX_OPERATIONS) return fail('x_db_limit', `More than ${MAX_OPERATIONS} database operations in one call`, 'Emit fewer events per call');
    await client.query('SAVEPOINT nx_op');
    try {
      let readable: boolean;
      if (room === 'tenant') readable = !!caller.tenantId;
      else if (room.startsWith('user:')) readable = (await client.query('SELECT 1 FROM api.users WHERE id = $1', [room.slice(5)])).rowCount === 1;
      else {
        const [model, id] = room.split(':') as [string, string];
        if (!specs.some((s) => s.name === model)) {
          await client.query('RELEASE SAVEPOINT nx_op');
          return fail('not_found', `No such room: ${room}`, `Known models: ${specs.map((s) => s.name).join(', ') || '(none)'}`);
        }
        readable = (await client.query(`SELECT 1 FROM api.${qi(model)} WHERE "id" = $1`, [id])).rowCount === 1;
      }
      if (!readable) {
        await client.query('RELEASE SAVEPOINT nx_op');
        return fail('not_found', `No such room: ${room}`, 'The caller must be able to read the row the room names (a missing or invisible row looks the same)', { status: 404 });
      }
      await client.query('SELECT events.emit_event($1, $2, $3::jsonb)', [room, type, JSON.stringify(data ?? {})]);
      await client.query('RELEASE SAVEPOINT nx_op');
      events.push({ room, type });
      return { ok: true, value: null };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT nx_op');
      await client.query('RELEASE SAVEPOINT nx_op');
      return fail('validation_failed', `Could not emit "${type}": ${(error as Error).message}`, 'Event names look like order.shipped; rooms look like project:7');
    }
  }

  async function run(call: DbCall): Promise<DbReply> {
    if (call.kind === 'tx') {
      if (call.action === 'begin') { marks.push({ writes: writes.length, events: events.length }); await client.query(`SAVEPOINT nx_tx_${marks.length}`); return { ok: true, value: null }; }
      if (!marks.length) return fail('validation_failed', 'ctx.tx ended without being started');
      const depth = marks.length;
      const mark = marks.pop() as { writes: number; events: number };
      if (call.action === 'commit') await client.query(`RELEASE SAVEPOINT nx_tx_${depth}`);
      else { await client.query(`ROLLBACK TO SAVEPOINT nx_tx_${depth}`); await client.query(`RELEASE SAVEPOINT nx_tx_${depth}`); writes.length = mark.writes; events.length = mark.events; }
      return { ok: true, value: null };
    }
    if (call.kind === 'emit') return emit(call);
    const { model, method } = call;
    const spec = specs.find((s) => s.name === model);
    if (!spec) {
      const suggestion = didYouMean(model, specs.map((s) => s.name));
      return fail('not_found', `Unknown model "${model}"`, suggestion ? `Did you mean "${suggestion}"?` : `Known models: ${specs.map((s) => s.name).join(', ') || '(none)'}`);
    }
    const operation = METHOD_OPERATION[method];
    if (!operation) return fail('validation_failed', `ctx.db.${model}.${method} does not exist`, `Methods: ${Object.keys(METHOD_OPERATION).join(', ')}`);
    const granted = access[model];
    if (!granted?.includes(operation)) {
      return fail('permission_denied', `This endpoint did not declare ${operation} access to ${model}`,
        `Add access: { ${model}: [${[...new Set([...(granted ?? []), operation])].map((o) => `'${o}'`).join(', ')}] } to defineEndpoint, then check again`, { status: 403 });
    }
    if (++operations > MAX_OPERATIONS) return fail('x_db_limit', `More than ${MAX_OPERATIONS} database operations in one call`, 'Do the work in fewer, larger queries (filters, limit/offset) instead of looping row by row');
    const built = build(spec, method, call.args);
    if (isReply(built)) return built;
    await client.query('SAVEPOINT nx_op');
    try {
      const result = await client.query(built.sql, built.params);
      // Reads are audited with the ids that were returned and the names of the filters, never the values.
      if (method === 'list' || method === 'get') {
        const where = isObject(call.args[0]) && isObject((call.args[0] as Record<string, unknown>).where) ? Object.keys((call.args[0] as { where: object }).where) : [];
        await client.query('SELECT audit.record_read($1, $2::bigint[], $3::jsonb)', [model, result.rows.map((r) => (r as { id: unknown }).id), JSON.stringify({ op: method, ...(where.length ? { filters: where } : {}) })]);
      }
      await client.query('RELEASE SAVEPOINT nx_op');
      let value: unknown;
      if (method === 'list') value = result.rows;
      else if (method === 'count') value = (result.rows[0] as { n: number }).n;
      else if (method === 'get') value = result.rows[0] ?? null;
      else {
        if (!result.rows.length) return fail('not_found', `No ${model} with id ${String(call.args[0])}`, `It may not exist, or it belongs to another tenant (invisible to the caller). Use list to find ids`, { status: 404 });
        writes.push({ model, operation: operation as DbWrite['operation'], id: (result.rows[0] as { id: unknown }).id });
        value = method === 'remove' ? null : result.rows[0];
      }
      const size = JSON.stringify(value ?? null).length;
      if (size > MAX_RESULT_BYTES) return fail('x_db_limit', `The result is larger than ${MAX_RESULT_BYTES} bytes`, 'Select fewer rows: use where and a smaller limit, and page with offset');
      return { ok: true, value };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT nx_op');
      await client.query('RELEASE SAVEPOINT nx_op');
      const p = translatePgError(error, specs, model, { as: { role: caller.role, ...(caller.scope ? { scope: caller.scope } : {}) } });
      const field = p.errors?.[0]?.field;
      return { ok: false, error: { code: p.code, detail: p.detail, hint: p.hint, ...(field && field !== 'unknown' ? { field } : {}), ...(p.status ? { status: p.status } : {}) } };
    }
  }

  return {
    // Operations of one invocation run strictly one after the other, in the order the code issued them.
    call: (call) => { const next = queue.then(() => (finished ? fail('x_db_closed', 'The database session has ended') : run(call))); queue = next.catch(() => undefined); return next; },
    async finish(commit) { await queue; await end(commit && !input.dryRun); },
    writes,
    events,
    get operations() { return operations; }
  };
}

// A provider over one shared client that is already inside a transaction (scratch databases for saved tests and try).
// `identify` turns the plain tenant key of a test into the Nexus ids a real request would carry.
export function sharedProvider(client: pg.Client, specs: ModelSpec[], identify: (caller: SessionCaller) => Promise<{ sub: string; tenantId?: string }>): DbProvider {
  return {
    async open(caller, options) {
      const who = await identify(caller);
      return openSession({ client, nested: true, specs, caller: { ...caller, ...who }, access: options.access, ...(options.emits ? { emits: options.emits } : {}), timeoutMs: options.timeoutMs, dryRun: options.dryRun ?? false, ...(options.requestId ? { requestId: options.requestId } : {}), ...(options.source ? { source: options.source } : {}) });
    }
  };
}

// Saved tests and `try` run on a scratch database: tenant keys become real tenant and user rows there.
export function scratchProvider(client: pg.Client, specs: ModelSpec[]): DbProvider {
  return sharedProvider(client, specs, async (caller) => {
    const who = await identity(client, caller.role as 'web_user' | 'integration' | 'service', caller.role === 'service' ? null : caller.scope ?? 'sandbox');
    return { sub: who.sub, ...(who.nexus_tenant_id ? { tenantId: who.nexus_tenant_id } : {}) };
  });
}

// A provider for the gateway: one pooled connection per invocation, committed or rolled back with it.
export function pooledProvider(pool: pg.Pool, loadSpecs: () => Promise<ModelSpec[]>): DbProvider {
  return {
    async open(caller, options) {
      const specs = await loadSpecs();
      const client = await pool.connect();
      return openSession({ client: client as unknown as pg.Client, nested: false, specs, caller, access: options.access, ...(options.emits ? { emits: options.emits } : {}), timeoutMs: options.timeoutMs, dryRun: options.dryRun ?? false, ...(options.requestId ? { requestId: options.requestId } : {}), ...(options.source ? { source: options.source } : {}), release: () => client.release() });
    }
  };
}
