import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokeEndpoint, prepareExtension, tryExtension, validateAccess, type Declaration } from './extensions.js';
import { scratchProvider } from './ext-db.js';
import { createScratch, type Scratch } from './scratch.js';
import { createAll } from './models/plan.js';
import { normalize, type ModelSpec } from './models/spec.js';

// The real runner and a real scratch database: extensions read and write as the caller, inside their declared access.
const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let runnerUrl = '';
let scratch: Scratch;

const specs: ModelSpec[] = [
  { name: 'ticket', description: 'A ticket', tenancy: 'tenant', fields: { title: { type: 'text', description: 'Title', required: true, minLength: 3 }, status: { type: 'enum', values: ['open', 'closed'], default: 'open', description: 'State' }, meta: { type: 'json', description: 'Extra' } } },
  { name: 'secret', description: 'Not for extensions', tenancy: 'tenant', fields: { value: { type: 'text', description: 'Value' } } }
].map((s) => normalize(s as unknown as ModelSpec));

before(async () => {
  child = spawn(process.execPath, ['--permission', '--allow-worker', `--allow-fs-read=${dir}`, '--disable-warning=SecurityWarning', 'server.mjs'], { cwd: dir, env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]!); });
    child.on('exit', (c) => reject(new Error(`runner exited with ${c}`)));
  });
  runnerUrl = `http://127.0.0.1:${port}`;
  scratch = (await createScratch()).scratch;
  await scratch.client.query(createAll(specs).join('\n'));
  await scratch.client.query('BEGIN');
});
after(async () => { child.kill(); await scratch.client.query('ROLLBACK').catch(() => undefined); await scratch.drop(); });

const source = (access: string, handler: string) => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint({ route: '/t', method: 'POST', role: ['web_user', 'integration', 'service'], summary: 'test',${access ? ` access: ${access},` : ''}
  handler: ${handler}
});`;

// Runs the endpoint and keeps its writes (like a live call) unless it fails.
async function call(access: string, handler: string, as: { role?: string; scope?: string } = { scope: 'acme' }, dryRun = false) {
  const { prepared, problems } = await prepareExtension(runnerUrl, source(access, handler), 'extensions/t.ts');
  assert.ok(prepared, JSON.stringify(problems));
  const role = as.role ?? 'web_user';
  return invokeEndpoint({ runnerUrl, file: 'extensions/t.ts', bundle: prepared.bundle, declaration: prepared.declaration, input: {}, caller: { sub: 'x', role, ...(role === 'service' ? {} : { scope: as.scope ?? 'acme' }) }, db: scratchProvider(scratch.client, specs), dryRun });
}

const TICKETS = "{ ticket: ['read', 'create', 'update', 'delete'] }";

describe('extension database access', () => {
  it('creates, reads, updates, counts and removes rows as the caller', async () => {
    const r = await call(TICKETS, `async (ctx) => {
      const t = await ctx.db.ticket.create({ title: 'Printer', meta: { a: [1, 2] } });
      const found = await ctx.db.ticket.get(t.id);
      const updated = await ctx.db.ticket.update(t.id, { status: 'closed' });
      const listed = await ctx.db.ticket.list({ where: { status: { in: ['closed'] } }, order: 'created_at.desc', limit: 5 });
      const n = await ctx.db.ticket.count({ title: { like: 'Pri%' } });
      await ctx.db.ticket.remove(t.id);
      return { creator: t.nexus_user_id !== null, tenantSet: !!t.nexus_tenant_id, found: found.title, status: updated.status, listed: listed.length, n, meta: found.meta, after: await ctx.db.ticket.count() };
    }`);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.result, { creator: true, tenantSet: true, found: 'Printer', status: 'closed', listed: 1, n: 1, meta: { a: [1, 2] }, after: 0 });
    assert.equal(r.db?.writes.length, 3);
  });

  it('never shows or changes another tenant\'s rows', async () => {
    const made = await call(TICKETS, "async (ctx) => (await ctx.db.ticket.create({ title: 'Acme only' })).id");
    assert.equal(made.ok, true, JSON.stringify(made.problems));
    const id = made.result as string;
    const other = { scope: 'globex' };
    const seen = await call(TICKETS, 'async (ctx) => ({ n: await ctx.db.ticket.count(), one: await ctx.db.ticket.get(' + JSON.stringify(id) + ') })', other);
    assert.deepEqual(seen.result, { n: 0, one: null });
    const update = await call(TICKETS, `async (ctx) => ctx.db.ticket.update(${JSON.stringify(id)}, { title: 'Hijacked' })`, other);
    assert.equal(update.problems[0]?.code, 'not_found');
    const remove = await call(TICKETS, `async (ctx) => ctx.db.ticket.remove(${JSON.stringify(id)})`, other);
    assert.equal(remove.problems[0]?.code, 'not_found');
    const mine = await call(TICKETS, `async (ctx) => (await ctx.db.ticket.get(${JSON.stringify(id)})).title`);
    assert.equal(mine.result, 'Acme only');
    const service = await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()', { role: 'service' });
    assert.ok((service.result as number) >= 1, 'service sees every tenant');
  });

  it('denies models and operations that were not declared, with the line to add', async () => {
    const none = await call('', 'async (ctx) => ctx.db.ticket.list()');
    assert.equal(none.problems[0]?.code, 'permission_denied');
    assert.match(none.problems[0]?.hint ?? '', /access/);
    const readOnly = await call("{ ticket: ['read'] }", "async (ctx) => ctx.db.ticket.create({ title: 'Nope!' })");
    assert.equal(readOnly.problems[0]?.code, 'permission_denied');
    assert.match(readOnly.problems[0]?.hint ?? '', /'read', 'create'/);
    const other = await call(TICKETS, 'async (ctx) => ctx.db.secret.list()');
    assert.equal(other.problems[0]?.code, 'permission_denied');
    assert.match(other.problems[0]?.detail ?? '', /secret/);
    const unknown = await call(TICKETS, 'async (ctx) => ctx.db.tickets.list()');
    assert.equal(unknown.problems[0]?.code, 'not_found');
    assert.match(unknown.problems[0]?.hint ?? '', /ticket/);
  });

  it('cannot write Nexus-managed columns or inject SQL through names and values', async () => {
    const forged = await call(TICKETS, "async (ctx) => ctx.db.ticket.create({ title: 'Forged', nexus_tenant_id: '00000000-0000-0000-0000-000000000000' })");
    assert.equal(forged.problems[0]?.code, 'validation_failed');
    assert.match(forged.problems[0]?.detail ?? '', /nexus_tenant_id/);
    const name = await call(TICKETS, `async (ctx) => ctx.db.ticket.list({ where: { 'id" OR 1=1 --': 1 } })`);
    assert.equal(name.problems[0]?.code, 'validation_failed');
    const value = await call(TICKETS, `async (ctx) => { await ctx.db.ticket.create({ title: "x'); DROP TABLE app.ticket; --" }); return ctx.db.ticket.count({ title: { like: "x'%" } }); }`);
    assert.equal(value.result, 1);
    const still = await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()');
    assert.ok((still.result as number) >= 1);
  });

  it('turns constraint failures into the same problems as the data API', async () => {
    const r = await call(TICKETS, "async (ctx) => ctx.db.ticket.create({ title: 'x' })");
    assert.equal(r.ok, false);
    assert.equal(r.problems[0]?.code, 'validation_failed');
    assert.match(r.problems[0]?.detail ?? '', /title/);
  });

  it('is one transaction: a failing handler undoes its writes, ctx.tx undoes only its part', async () => {
    const before = ((await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()')).result as number);
    const failed = await call(TICKETS, "async (ctx) => { await ctx.db.ticket.create({ title: 'Doomed' }); throw new Error('boom'); }");
    assert.equal(failed.ok, false);
    assert.equal(failed.db?.rolled_back, true);
    assert.equal(((await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()')).result as number), before);

    const partial = await call(TICKETS, `async (ctx) => {
      await ctx.db.ticket.create({ title: 'Kept' });
      try { await ctx.tx(async ({ db }) => { await db.ticket.create({ title: 'Undone' }); throw new Error('inner'); }); } catch { /* recovered */ }
      return ctx.db.ticket.count({ title: { in: ['Kept', 'Undone'] } });
    }`);
    assert.equal(partial.result, 1);
  });

  it('a dry run (try) reports the writes and keeps nothing', async () => {
    const before = ((await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()')).result as number);
    const r = await call(TICKETS, "async (ctx) => (await ctx.db.ticket.create({ title: 'Try me' })).id", { scope: 'acme' }, true);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.db?.rolled_back, true);
    assert.deepEqual(r.db?.writes.map((w) => `${w.operation} ${w.model}`), ['create ticket']);
    assert.equal(((await call(TICKETS, 'async (ctx) => ctx.db.ticket.count()')).result as number), before);
  });

  it('try runs on a scratch copy and reports operations', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/t.ts', source: source(TICKETS, "async (ctx) => ctx.db.ticket.create({ title: 'Sandboxed' })"), db: scratchProvider(scratch.client, specs) });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.db?.operations, 1);
    assert.equal(r.db?.rolled_back, true);
  });

  it('check rejects access that names unknown models or operations, with a suggestion', () => {
    const base = { kind: 'endpoint', route: '/t', method: 'POST', role: 'web_user', summary: 's' } as Declaration;
    const unknown = validateAccess({ ...base, access: { tickt: ['read'] } }, specs, 'extensions/t.ts');
    assert.equal(unknown[0]?.suggestion, 'ticket');
    const op = validateAccess({ ...base, access: { ticket: ['reed' as 'read'] } }, specs, 'extensions/t.ts');
    assert.equal(op[0]?.suggestion, 'read');
    assert.deepEqual(validateAccess({ ...base, access: { ticket: ['read'] } }, specs, 'extensions/t.ts'), []);
  });

  it('ctx.emit publishes declared events into rooms the caller can read, in the caller\'s tenant', async () => {
    const decl = "{ ticket: ['create'] }, emits: ['ticket.flagged']";
    const made = await call(decl, `async (ctx) => { const t = await ctx.db.ticket.create({ title: 'Flag me' }); await ctx.emit('ticket:' + t.id, 'ticket.flagged', { by: 'x' }); await ctx.emit('tenant', 'ticket.flagged'); return t.id; }`);
    assert.equal(made.ok, true, JSON.stringify(made.problems));
    assert.deepEqual(made.db?.events.map((e) => e.type), ['ticket.flagged', 'ticket.flagged']);
    const id = made.result as string;
    const { rows } = await scratch.client.query("SELECT room, type, source, data FROM events.outbox WHERE op = 'event' AND type = 'ticket.flagged' AND room = $1", ['ticket:' + id]);
    assert.deepEqual(rows[0], { room: 'ticket:' + id, type: 'ticket.flagged', source: 'extension', data: { by: 'x' } });
    const foreign = await call(decl, `async (ctx) => ctx.emit('ticket:' + ${JSON.stringify(id)}, 'ticket.flagged', {})`, { scope: 'globex' });
    assert.equal(foreign.problems[0]?.code, 'not_found');
    const undeclared = await call(decl, "async (ctx) => ctx.emit('tenant', 'ticket.other', {})");
    assert.equal(undeclared.problems[0]?.code, 'permission_denied');
    assert.match(undeclared.problems[0]?.hint ?? '', /emits/);
    const dry = await call(decl, "async (ctx) => ctx.emit('tenant', 'ticket.flagged', {})", { scope: 'acme' }, true);
    assert.equal(dry.db?.rolled_back, true);
  });

  it('check rejects malformed emits names', () => {
    const base = { kind: 'endpoint', route: '/t', method: 'POST', role: 'web_user', summary: 's' } as Declaration;
    assert.equal(validateAccess({ ...base, emits: ['Shipped'] }, specs, 'extensions/t.ts').length, 1);
    assert.deepEqual(validateAccess({ ...base, emits: ['order.shipped'] }, specs, 'extensions/t.ts'), []);
  });
});
