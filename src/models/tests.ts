import type pg from 'pg';
import { problem, type Problem } from '../problem.js';
import { fieldColumns, isTenant, qi } from './compile.js';
import { USER_REF, normalize, type FieldSpec, type ModelSpec } from './spec.js';

// Tenancy and grant tests generated for every model, run inside one transaction that is rolled back.
// They exercise the real view, grants and constraints as the real request roles.
export interface ModelTestResult { passed: number; problems: Problem[] }

export type Role = 'web_user' | 'integration' | 'service';
export interface Outcome { rows: Array<Record<string, unknown>>; rowCount: number; error?: { code?: string; message: string; constraint?: string; column?: string; detail?: string } }

// Tests and saved tests name tenants by a plain key; this creates the tenant and a user for that key (as the
// superuser, before the role switch) so the request carries real Nexus ids.
export async function identity(client: pg.Client, role: Role, scope: string | null, user?: string): Promise<{ sub: string; nexus_tenant_id?: string }> {
  let tenant: string | undefined;
  if (scope) {
    tenant = (await client.query(`INSERT INTO core.tenants (provider, external_key) VALUES ('test', $1) ON CONFLICT (provider, external_key) DO UPDATE SET external_key = EXCLUDED.external_key RETURNING id`, [scope])).rows[0].id as string;
  }
  const sub = (await client.query(`INSERT INTO core.users (provider, sub, tenant_id) VALUES ('test', $1, $2) ON CONFLICT (provider, sub) DO UPDATE SET tenant_id = EXCLUDED.tenant_id RETURNING id`, [`${role}:${scope ?? '-'}${user ? `:${user}` : ''}`, tenant ?? null])).rows[0].id as string;
  return { sub, ...(tenant ? { nexus_tenant_id: tenant } : {}) };
}

export async function attempt(client: pg.Client, role: Role, scope: string | null, sql: string, params: unknown[] = [], user?: string): Promise<Outcome> {
  await client.query('SAVEPOINT t');
  try {
    const who = await identity(client, role, scope, user);
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role, ...who })]);
    const result = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT t');
    await client.query('RESET ROLE');
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT t');
    await client.query('RESET ROLE');
    const e = error as NonNullable<Outcome['error']>;
    return { rows: [], rowCount: 0, error: { ...(e.code ? { code: e.code } : {}), message: e.message, ...(e.constraint ? { constraint: e.constraint } : {}), ...(e.column ? { column: e.column } : {}), ...(e.detail ? { detail: e.detail } : {}) } };
  }
}

function sampleValue(f: FieldSpec): unknown {
  if (f.examples?.length) return f.examples[0];
  if (f.default !== undefined) return f.default;
  switch (f.type) {
    case 'integer':
    case 'decimal': {
      const low = f.min ?? 1;
      return f.max !== undefined && low > f.max ? f.max : low;
    }
    case 'boolean': return true;
    case 'date': return '2026-01-01';
    case 'timestamp': return '2026-01-01T00:00:00Z';
    case 'email': return 'user@example.test';
    case 'url': return 'https://example.test';
    case 'json': return {};
    case 'enum': return f.values?.[0];
    default: {
      const min = f.minLength ?? 1;
      const text = 'sample'.padEnd(min, 'x');
      return f.maxLength !== undefined ? text.slice(0, f.maxLength) : text;
    }
  }
}

let sequence = 0;
// Unique fields need a different value per inserted row; pattern/enum fields are left to the author's examples.
function uniqueSample(f: FieldSpec, value: unknown): unknown {
  const n = ++sequence;
  if (f.pattern !== undefined || f.type === 'enum' || f.type === 'boolean') return value;
  if (f.type === 'integer' || f.type === 'decimal') return typeof value === 'number' ? value + n : value;
  if (f.type === 'email') return `u${n}@example.test`;
  if (f.type === 'url') return `https://example.test/${n}`;
  if (f.type === 'text' || f.type === undefined) {
    const text = `${String(value)}${n}`;
    return f.maxLength !== undefined ? `${String(value).slice(0, Math.max(0, f.maxLength - String(n).length))}${n}` : text;
  }
  return value;
}

export interface EmittedEvent { room: string; type: string; model: string; row_id: number; tenant_id: string | null }
const PAST: Record<string, string> = { create: 'created', update: 'updated', delete: 'deleted' };

// Stream events written to the outbox after `afterId` in the current transaction (readable by the modeler role).
export async function outboxMark(client: pg.Client): Promise<number> {
  return Number((await client.query('SELECT coalesce(max(id), 0)::float8 AS m FROM events.outbox')).rows[0].m);
}
export async function outboxSince(client: pg.Client, afterId: number): Promise<EmittedEvent[]> {
  const r = await client.query('SELECT room, model, op, type, row_id::float8 AS row_id, tenant_id FROM events.outbox WHERE id > $1 ORDER BY id', [afterId]);
  return r.rows.map((x) => ({ room: x.room as string, type: x.op === 'event' ? (x.type as string) : `${x.model}.${PAST[x.op as string]}`, model: x.model as string, row_id: Number(x.row_id), tenant_id: (x.tenant_id as string | null) ?? null }));
}

export async function runModelTests(client: pg.Client, specsRaw: ModelSpec[]): Promise<ModelTestResult> {
  const specs = new Map(specsRaw.map((s) => [s.name, normalize(s)]));
  const result: ModelTestResult = { passed: 0, problems: [] };
  const parents = new Map<string, number>();

  const fail = (model: string, test: string, message: string, hint: string) =>
    result.problems.push(problem('generated_test_failed', `${model}: ${test}: ${message}`, hint, { location: { file: `models/${model}.json`, model }, context: { test } }));
  const FRAMEWORK = 'This checks a framework guarantee. Do not work around it; describe the problem instead of changing framework files';

  // Inserts one valid row through the API view and returns its id (parents are created first, once per tenant).
  async function insertSample(spec: ModelSpec, scope: string, overrides: Record<string, unknown> = {}, stack: string[] = []): Promise<{ id?: number; error?: string }> {
    const role: Role = isTenant(spec) ? 'web_user' : 'service';
    const values: Record<string, unknown> = {};
    for (const [field, f] of Object.entries(spec.fields)) {
      if (field in overrides) { values[field] = overrides[field]; continue; }
      if (f.ref === USER_REF) { values[field] = (await identity(client, 'web_user', scope)).sub; continue; }
      if (f.ref !== undefined) {
        const parent = specs.get(f.ref);
        // Self-references and cycles are left empty; the field must be optional for the sample to be valid.
        if (!parent || parent.name === spec.name || stack.includes(parent.name)) continue;
        const memo = `${parent.name}:${isTenant(parent) ? scope : '*'}`;
        if (!parents.has(memo)) {
          const made = await insertSample(parent, scope, {}, [...stack, spec.name]);
          if (made.error) return { error: `needed a ${parent.name} row first: ${made.error}` };
          parents.set(memo, made.id as number);
        }
        values[field] = parents.get(memo);
      } else {
        const sample = sampleValue(f);
        const isUnique = f.unique || (spec.unique ?? []).some((cols) => cols.includes(field));
        values[field] = f.type === 'json' ? JSON.stringify(sample) : isUnique ? uniqueSample(f, sample) : sample;
      }
    }
    const cols = Object.keys(values);
    const out = await attempt(client, role, scope, `INSERT INTO api.${qi(spec.name)} (${cols.map(qi).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, cols.map((c) => values[c]));
    return out.error ? { error: out.error.message } : { id: Number(out.rows[0]?.id) };
  }

  const check = (model: string, test: string, ok: boolean, message: string, hint = FRAMEWORK) => (ok ? void result.passed++ : fail(model, test, message, hint));

  await client.query('BEGIN');
  try {
    for (const spec of specs.values()) {
      const m = spec.name;
      const v = `api.${qi(m)}`;
      const insertHint = 'Make the sample row valid: add "examples" (first one is used) or a "default" to the failing field';
      if (isTenant(spec)) {
        const mark = await outboxMark(client);
        const a = await insertSample(spec, 'tenant-a');
        if (a.error || a.id === undefined) { fail(m, 'insert as tenant A', a.error ?? 'no id returned', insertHint); continue; }
        result.passed++;
        if (spec.stream) {
          const events = (await outboxSince(client, mark)).filter((e) => e.model === m && e.row_id === a.id && e.type === `${m}.created`);
          const tenantA = (await client.query("SELECT id FROM core.tenants WHERE provider = 'test' AND external_key = 'tenant-a'")).rows[0].id as string;
          const want = (spec.stream.events ?? ['create']).includes('create') ? spec.stream.rooms.length : 0;
          check(m, 'a streamed write emits one event per room, in the same transaction', events.length === want, `expected ${want} stream event(s) for the new row, got ${events.length}`, 'The stream trigger is attached by Nexus; do not work around it, describe the problem');
          check(m, 'stream events carry the tenant of the write', events.every((e) => e.tenant_id === tenantA), 'an event was written for the wrong tenant');
        }
        const b = await insertSample(spec, 'tenant-b');
        if (b.error || b.id === undefined) { fail(m, 'insert as tenant B', b.error ?? 'no id returned', insertHint); continue; }
        result.passed++;

        const seenA = await attempt(client, 'web_user', 'tenant-a', `SELECT id FROM ${v}`);
        check(m, 'tenant sees only its own rows', seenA.rows.some((r) => Number(r.id) === a.id) && !seenA.rows.some((r) => Number(r.id) === b.id), `tenant A saw ${seenA.rows.length} row(s) and must see its own row but not tenant B's`);
        const upd = await attempt(client, 'web_user', 'tenant-b', `UPDATE ${v} SET external_id = 'x' WHERE id = $1`, [a.id]);
        check(m, 'tenant cannot update another tenant', !upd.error && upd.rowCount === 0, `tenant B updated ${upd.rowCount} of tenant A's rows`);
        const del = await attempt(client, 'web_user', 'tenant-b', `DELETE FROM ${v} WHERE id = $1`, [a.id]);
        check(m, 'tenant cannot delete another tenant', !del.error && del.rowCount === 0, `tenant B deleted ${del.rowCount} of tenant A's rows`);
        const tenantB = (await client.query("SELECT id FROM core.tenants WHERE provider = 'test' AND external_key = 'tenant-b'")).rows[0].id as string;
        const forge = await attempt(client, 'web_user', 'tenant-a', `INSERT INTO ${v} (nexus_tenant_id, ${fieldColumns(spec).map(qi).join(', ')}) SELECT '${tenantB}'::uuid, ${fieldColumns(spec).map(qi).join(', ')} FROM ${v} WHERE id = $1`, [a.id]);
        check(m, 'tenant cannot choose the tenant', forge.error?.code === '42501', `expected permission denied (42501), got ${forge.error?.code ?? 'success'}`);
        const setId = await attempt(client, 'web_user', 'tenant-a', `UPDATE ${v} SET id = id + 1000 WHERE id = $1`, [a.id]);
        check(m, 'id is not writable', ['42501', '428C9'].includes(setId.error?.code ?? ''), `expected permission denied (42501) or generated-column refusal (428C9), got ${setId.error?.code ?? 'success'}`);
        const all = await attempt(client, 'service', null, `SELECT id FROM ${v}`);
        check(m, 'service sees all tenants', all.rows.length >= 2, `service saw ${all.rows.length} row(s), expected at least 2`);

        for (const [field, f] of Object.entries(spec.fields)) {
          if (f.ref === USER_REF) {
            const other = (await identity(client, 'web_user', 'tenant-a')).sub;
            const cross = await insertSample(spec, 'tenant-b', { [field]: other });
            check(m, `cross-tenant user reference via ${field} is rejected`, cross.error !== undefined, 'tenant B could reference a user of tenant A');
            continue;
          }
          const target = f.ref !== undefined ? specs.get(f.ref) : undefined;
          if (!target || !isTenant(target)) continue;
          const foreign = target.name === m ? a.id : parents.get(`${target.name}:tenant-a`);
          if (foreign === undefined) continue;
          const cross = await insertSample(spec, 'tenant-b', { [field]: foreign });
          check(m, `cross-tenant reference via ${field} is rejected`, cross.error !== undefined, `tenant B could reference tenant A's ${target.name} row`);
        }
      } else {
        const made = await insertSample(spec, 'tenant-a');
        if (made.error) { fail(m, 'service creates shared row', made.error, insertHint); continue; }
        result.passed++;
        const read = await attempt(client, 'web_user', 'tenant-a', `SELECT id FROM ${v}`);
        check(m, 'tenants can read shared rows', read.rows.length >= 1, 'a tenant could not read the shared row');
        const write = await attempt(client, 'web_user', 'tenant-a', `DELETE FROM ${v}`);
        check(m, 'tenants cannot write shared rows', write.error?.code === '42501', `expected permission denied (42501), got ${write.error?.code ?? 'success'}`);
      }
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return result;
}
