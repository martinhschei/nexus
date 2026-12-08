import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokeEndpoint, prepareExtension } from './extensions.js';
import { scratchProvider } from './ext-db.js';
import { createScratch, type Scratch } from './scratch.js';
import { createAll } from './models/plan.js';
import { normalize, type ModelSpec } from './models/spec.js';

// Writes are audited by a trigger, reads by the extension bridge; sensitive values never reach the audit table.
const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let runnerUrl = '';
let scratch: Scratch;

const specs: ModelSpec[] = [
  { name: 'person', description: 'A person', tenancy: 'tenant', fields: { name: { type: 'text', description: 'Name' }, ssn: { type: 'text', description: 'National id', classification: 'sensitive' } } },
  { name: 'vault', description: 'Everything here is sensitive', tenancy: 'tenant', classification: 'sensitive', fields: { note: { type: 'text', description: 'Note' } } }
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

const source = (handler: string) => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint({ route: '/audited', method: 'POST', role: ['web_user'], summary: 'test', access: { person: ['read', 'create', 'update', 'delete'], vault: ['create'] },
  handler: ${handler}
});`;

async function run(handler: string, requestId: string) {
  const { prepared, problems } = await prepareExtension(runnerUrl, source(handler), 'extensions/audited.ts');
  assert.ok(prepared, JSON.stringify(problems));
  return invokeEndpoint({ runnerUrl, file: 'extensions/audited.ts', bundle: prepared.bundle, declaration: prepared.declaration, input: {}, caller: { sub: 'x', role: 'web_user', scope: 'acme' }, db: scratchProvider(scratch.client, specs), requestId });
}

const events = async (requestId: string) => (await scratch.client.query('SELECT * FROM audit.events WHERE request_id = $1 ORDER BY id', [requestId])).rows;

describe('audit trail', () => {
  it('records create, read, update and delete with who, where and what changed', async () => {
    const r = await run(`async (ctx) => {
      const p = await ctx.db.person.create({ name: 'Ann', ssn: '123-45-6789' });
      await ctx.db.person.list({ where: { name: 'Ann' } });
      await ctx.db.person.update(p.id, { name: 'Anna', ssn: '987-65-4321' });
      await ctx.db.person.remove(p.id);
      return p.id;
    }`, 'req-1');
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const rows = await events('req-1');
    assert.deepEqual(rows.map((e) => e.action), ['create', 'read', 'update', 'delete']);
    for (const e of rows) {
      assert.equal(e.source, 'extension:/audited');
      assert.equal(e.model, 'person');
      assert.ok(e.tenant_id && e.user_id);
    }
    assert.equal(rows[0].changes.new.name, 'Ann');
    assert.deepEqual(rows[1].meta.filters, ['name']);
    assert.deepEqual(rows[1].meta.ids, [Number(r.result)]);
    // Only changed fields are stored for an update.
    assert.deepEqual(Object.keys(rows[2].changes.new).sort(), ['name', 'ssn']);
    assert.equal(rows[2].changes.old.name, 'Ann');
    assert.equal(rows[3].changes.old.name, 'Anna');
  });

  it('never stores sensitive values, whether the field or the whole model is sensitive', async () => {
    const r = await run(`async (ctx) => {
      const p = await ctx.db.person.create({ name: 'Bob', ssn: 'TOP-SECRET-1' });
      await ctx.db.person.update(p.id, { ssn: 'TOP-SECRET-2' });
      await ctx.db.vault.create({ note: 'TOP-SECRET-3' });
      return null;
    }`, 'req-2');
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const rows = await events('req-2');
    assert.equal(rows.length, 3);
    assert.ok(!JSON.stringify(rows).includes('TOP-SECRET'), 'no secret in the audit table');
    assert.equal(rows[0].changes.new.ssn, '***');
    assert.equal(rows[1].changes.new.ssn, '***');
    assert.equal(rows[2].changes.new.note, '***');
  });

  it('leaves nothing behind when the call is rolled back', async () => {
    const r = await run(`async (ctx) => { await ctx.db.person.create({ name: 'Ghost' }); throw new Error('boom'); }`, 'req-3');
    assert.equal(r.ok, false);
    assert.equal((await events('req-3')).length, 0);
  });

  it('is append-only', async () => {
    await scratch.client.query('SAVEPOINT a');
    await assert.rejects(scratch.client.query(`UPDATE audit.events SET model = 'x'`), /append-only/);
    await scratch.client.query('ROLLBACK TO SAVEPOINT a');
    await assert.rejects(scratch.client.query('DELETE FROM audit.events'), /append-only/);
    await scratch.client.query('ROLLBACK TO SAVEPOINT a');
  });
});
