import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createScratch, type Scratch } from './scratch.js';
import { createAll } from './models/plan.js';
import { diffModel } from './models/diff.js';
import { normalize, validateSpec, type ModelSpec } from './models/spec.js';
import { attempt, identity, runModelTests } from './models/tests.js';
import { runSavedTests, type SavedTest } from './manifest.js';
import { predictEvents } from './stream.js';

// The stream trigger writes one outbox row per room in the same transaction; a rollback leaves nothing.
let scratch: Scratch;

const specs: ModelSpec[] = ([
  { name: 'project', description: 'A project', fields: { title: { type: 'text', description: 'Title' } }, stream: { rooms: [{ self: true }, { tenant: true }] } },
  { name: 'task', description: 'A task', fields: { project: { ref: 'project', required: true, description: 'Parent' }, assignee: { ref: 'user', description: 'Assignee' }, title: { type: 'text', description: 'Title' } }, stream: { rooms: [{ ref: 'project' }, { user: 'assignee' }] } },
  { name: 'price', description: 'A price', tenancy: 'global', fields: { value: { type: 'decimal', description: 'Value' } }, stream: { rooms: [{ self: true }], events: ['update'] } }
] as unknown as ModelSpec[]).map(normalize);

before(async () => {
  scratch = (await createScratch()).scratch;
  await scratch.client.query(createAll(specs).join('\n'));
});
after(async () => { await scratch.drop(); });

const outbox = async () => (await scratch.client.query('SELECT room, model, row_id::int, op FROM events.outbox ORDER BY id')).rows;

describe('stream outbox', () => {
  it('writes one row per room, ids only', async () => {
    await scratch.client.query('BEGIN');
    const p = await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.project (title) VALUES ('P') RETURNING id`);
    assert.equal(p.error, undefined, JSON.stringify(p.error));
    const pid = p.rows[0]!.id as number;
    const who = (await scratch.client.query(`SELECT id FROM core.users LIMIT 1`)).rows[0].id as string;
    const t = await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.task (project, assignee, title) VALUES ($1, $2, 'T')`, [pid, who]);
    assert.equal(t.error, undefined);
    const rows = await outbox();
    assert.deepEqual(rows.filter((r) => r.model === 'project').map((r) => r.room).sort(), [`project:${pid}`, 'tenant']);
    assert.deepEqual(rows.filter((r) => r.model === 'task').map((r) => r.room).sort(), [`project:${pid}`, `user:${who}`].sort());
    assert.ok(rows.every((r) => r.op === 'create'));
    await scratch.client.query('ROLLBACK');
    assert.deepEqual(await outbox(), [], 'a rollback leaves no events');
  });

  it('a row that changes room is a delete in the old room and an update in the new', async () => {
    await scratch.client.query('BEGIN');
    const a = (await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.project (title) VALUES ('A') RETURNING id`)).rows[0]!.id as number;
    const b = (await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.project (title) VALUES ('B') RETURNING id`)).rows[0]!.id as number;
    const t = (await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.task (project, title) VALUES ($1, 'T') RETURNING id`, [a])).rows[0]!.id as number;
    await scratch.client.query('DELETE FROM events.outbox');
    await attempt(scratch.client, 'web_user', 'acme', `UPDATE api.task SET project = $1 WHERE id = $2`, [b, t]);
    assert.deepEqual(await outbox(), [{ room: `project:${b}`, model: 'task', row_id: Number(t), op: 'update' }, { room: `project:${a}`, model: 'task', row_id: Number(t), op: 'delete' }]);
    await scratch.client.query('DELETE FROM events.outbox');
    await attempt(scratch.client, 'web_user', 'acme', `DELETE FROM api.task WHERE id = $1`, [t]);
    assert.deepEqual(await outbox(), [{ room: `project:${b}`, model: 'task', row_id: Number(t), op: 'delete' }]);
    await scratch.client.query('ROLLBACK');
  });

  it('streams only the declared events, and global models have no tenant', async () => {
    await scratch.client.query('BEGIN');
    const who = (await identity(scratch.client, 'web_user', 'acme')).sub;
    const id = (await scratch.client.query(`INSERT INTO app.price (nexus_user_id, value) VALUES ($1, 1) RETURNING id`, [who])).rows[0].id as number;
    assert.deepEqual(await outbox(), []);
    await scratch.client.query(`UPDATE app.price SET value = 2 WHERE id = $1`, [id]);
    const row = (await scratch.client.query('SELECT room, tenant_id FROM events.outbox')).rows;
    assert.deepEqual(row, [{ room: `price:${id}`, tenant_id: null }]);
    await scratch.client.query('ROLLBACK');
  });

  it('request roles cannot read the outbox', async () => {
    await scratch.client.query('BEGIN');
    const r = await attempt(scratch.client, 'web_user', 'acme', 'SELECT * FROM events.outbox');
    await scratch.client.query('ROLLBACK');
    assert.ok(r.error);
  });
});

describe('stream tests and try', () => {
  it('generated tests cover streamed models', async () => {
    const r = await runModelTests(scratch.client, specs);
    assert.deepEqual(r.problems.map((p) => p.detail), []);
  });

  it('saved tests can expect events, and report differences', async () => {
    const tests = [{ name: 'events', as: { role: 'web_user', scope: 'acme' }, steps: [
      { method: 'POST', model: 'project', body: { title: 'P' }, save: 'p', expect: { events: [{ room: 'tenant', type: 'project.created' }, { room: 'project:$p', type: 'project.created' }] } }
    ] }, { name: 'wrong', as: { role: 'web_user', scope: 'acme' }, steps: [
      { method: 'POST', model: 'project', body: { title: 'P' }, expect: { events: [{ room: 'tenant', type: 'project.created' }] } }
    ] }] as unknown as SavedTest[];
    const r = await runSavedTests(scratch.client, specs, tests);
    assert.equal(r.problems.length, 1, JSON.stringify(r.problems.map((p) => p.detail)));
    assert.match(r.problems[0]!.detail, /wrong.*stream events differ/s);
  });

  it('predicts the events of a write from the returned rows', () => {
    const task = specs.find((s) => s.name === 'task') as ModelSpec;
    assert.deepEqual(predictEvents(task, 'POST', [{ id: 5, project: 7, assignee: 'u1' }]), [{ room: 'project:7', type: 'task.created' }, { room: 'user:u1', type: 'task.created' }]);
    assert.deepEqual(predictEvents(task, 'GET', [{ id: 5, project: 7 }]), []);
    assert.deepEqual(predictEvents(specs.find((s) => s.name === 'price') as ModelSpec, 'POST', [{ id: 1 }]), []);
  });
});

describe('stream validation', () => {
  const models = new Map(specs.map((s) => [s.name, s]));
  const check = (stream: unknown, extra: Partial<ModelSpec> = {}) => validateSpec({ name: 'note', description: 'n', fields: { project: { ref: 'project', required: true, description: 'p' }, optional: { ref: 'project', description: 'o' }, who: { ref: 'user', description: 'w' }, title: { type: 'text', description: 't' } }, stream, ...extra }, 'models/note.json', models).map((p) => p.detail);

  it('accepts valid rooms', () => assert.deepEqual(check({ rooms: [{ ref: 'project' }, { self: true }, { tenant: true }, { user: 'who' }] }), []));
  it('explains mistakes', () => {
    assert.match(check({ rooms: [{ ref: 'nope' }] })[0]!, /unknown field/);
    assert.match(check({ rooms: [{ ref: 'title' }] })[0]!, /not a reference/);
    assert.match(check({ rooms: [{ ref: 'optional' }] })[0]!, /must be required/);
    assert.match(check({ rooms: [{ user: 'project' }] })[0]!, /ref": "user"/);
    assert.match(validateSpec({ name: 'quote', description: 'q', tenancy: 'global', fields: { title: { type: 'text', description: 't' } }, stream: { rooms: [{ tenant: true }] } }, 'models/quote.json', models)[0]!.detail, /global models have no tenant room/);
    assert.match(check({ rooms: [] })[0]!, /non-empty/);
    assert.match(check({ rooms: [{ self: true }, { self: true }] })[0]!, /duplicate/);
  });
});

describe('stream diff', () => {
  it('adding or removing stream is a safe change', async () => {
    const base = { name: 'thing', description: 'd', fields: { title: { type: 'text', description: 't' } } } as unknown as ModelSpec;
    const withStream = { ...base, stream: { rooms: [{ self: true }] } } as ModelSpec;
    const lookup = () => undefined;
    const add = diffModel(normalize(base), normalize(withStream), lookup);
    assert.deepEqual(add.problems, []);
    assert.ok(add.sql.join('\n').includes('CREATE TRIGGER nexus_stream'));
    const remove = diffModel(normalize(withStream), normalize(base), lookup);
    assert.deepEqual(remove.problems, []);
    assert.ok(remove.sql.join('\n').includes('DROP TRIGGER IF EXISTS nexus_stream'));
  });
});
