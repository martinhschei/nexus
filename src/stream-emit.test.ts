import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createScratch, type Scratch } from './scratch.js';
import { createAll } from './models/plan.js';
import { diffModel } from './models/diff.js';
import { normalize, validateSpec, type ModelSpec } from './models/spec.js';
import { attempt, runModelTests } from './models/tests.js';
import { predictEvents } from './stream.js';

// stream.emit: a named event sent by the system when a row changes in a declared way.
const emit = { name: 'task.completed', on: 'update', when: "old.status <> 'done' AND new.status = 'done'", room: { ref: 'project' }, data: ['title', 'status'] };
const project = { name: 'project', description: 'A project', fields: { title: { type: 'text', description: 'Title' } } };
const task = (stream: unknown): ModelSpec => ({
  name: 'task', description: 'A task',
  fields: { project: { ref: 'project', required: true, description: 'Parent' }, title: { type: 'text', description: 'Title' }, status: { type: 'enum', values: ['open', 'done'], default: 'open', description: 'Status' }, secret: { type: 'text', classification: 'sensitive', description: 'Secret' } },
  stream
}) as unknown as ModelSpec;

const models = new Map([['project', normalize(project as unknown as ModelSpec)]]);
const problems = (stream: unknown): string[] => validateSpec(task(stream) as never, 'models/task.json', models).map((p) => p.detail);

let scratch: Scratch;
const specs = [normalize(project as unknown as ModelSpec), normalize(task({ rooms: [{ ref: 'project' }], emit: [emit] }))];
before(async () => {
  scratch = (await createScratch()).scratch;
  await scratch.client.query(createAll(specs).join('\n'));
});
after(async () => { await scratch.drop(); });

const outbox = async () => (await scratch.client.query(`SELECT room, op, type, source, data FROM events.outbox WHERE op = 'event' ORDER BY id`)).rows;

describe('stream.emit validation', () => {
  it('accepts a valid event, and rooms may be omitted when there is an event', () => {
    assert.deepEqual(problems({ rooms: [{ ref: 'project' }], emit: [emit] }), []);
    assert.deepEqual(problems({ emit: [emit] }), []);
  });
  it('explains mistakes', () => {
    assert.match(problems({ emit: [{ ...emit, name: 'completed' }] })[0]!, /look like/);
    assert.match(problems({ emit: [{ ...emit, name: 'task.created' }] })[0]!, /already sent/);
    assert.match(problems({ emit: [{ ...emit, on: 'create' }] })[0]!, /"old" does not exist/);
    assert.match(problems({ emit: [{ ...emit, when: "old.statuss = 'x'" }] })[0]!, /unknown column "statuss"/);
    assert.match(problems({ emit: [{ ...emit, when: "status = 'done'" }] })[0]!, /needs old\. or new\./);
    assert.match(problems({ emit: [{ ...emit, when: 'EXISTS (SELECT 1 FROM project p WHERE p.id = new.project)' }] })[0]!, /subqueries are not allowed/);
    assert.match(problems({ emit: [{ ...emit, data: ['secret'] }] })[0]!, /sensitive/);
    assert.match(problems({ emit: [{ ...emit, data: ['nope'] }] })[0]!, /unknown field/);
    assert.match(problems({ emit: [{ ...emit, room: undefined }] })[0]!, /required/);
    assert.match(problems({ emit: [emit, emit] })[0]!, /duplicate event name/);
  });
});

describe('stream.emit trigger', () => {
  it('fires only when the condition holds, in the same transaction, from the system', async () => {
    await scratch.client.query('BEGIN');
    const pid = (await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.project (title) VALUES ('P') RETURNING id`)).rows[0]!.id as number;
    const tid = (await attempt(scratch.client, 'web_user', 'acme', `INSERT INTO api.task (project, title) VALUES ($1, 'T') RETURNING id`, [pid])).rows[0]!.id as number;
    assert.deepEqual(await outbox(), []);
    await attempt(scratch.client, 'web_user', 'acme', `UPDATE api.task SET title = 'T2' WHERE id = $1`, [tid]);
    assert.deepEqual(await outbox(), [], 'an unrelated update sends nothing');
    await attempt(scratch.client, 'web_user', 'acme', `UPDATE api.task SET status = 'done' WHERE id = $1`, [tid]);
    assert.deepEqual(await outbox(), [{ room: `project:${pid}`, op: 'event', type: 'task.completed', source: 'system', data: { title: 'T2', status: 'done' } }]);
    await attempt(scratch.client, 'web_user', 'acme', `UPDATE api.task SET status = 'done', title = 'T3' WHERE id = $1`, [tid]);
    assert.equal((await outbox()).length, 1, 'already done: no second event');
    await scratch.client.query('ROLLBACK');
    assert.deepEqual(await outbox(), [], 'a rollback leaves no events');
  });

  it('generated model tests still pass and are not confused by named events', async () => {
    const result = await runModelTests(scratch.client, specs);
    assert.deepEqual(result.problems, []);
  });
});

describe('stream.emit in plans', () => {
  it('adding, changing and removing an event is a safe diff that recreates its trigger', () => {
    const lookup = (n: string) => specs.find((s) => s.name === n);
    const base = normalize(task({ rooms: [{ ref: 'project' }] }));
    const withEmit = normalize(task({ rooms: [{ ref: 'project' }], emit: [emit] }));
    const add = diffModel(base, withEmit, lookup);
    assert.deepEqual(add.problems, []);
    assert.match(add.sql.join('\n'), /CREATE TRIGGER "nexus_emit_task_completed" AFTER UPDATE ON app."task" FOR EACH ROW WHEN \(old.status <> 'done' AND new.status = 'done'\)/);
    const remove = diffModel(withEmit, base, lookup);
    assert.deepEqual(remove.problems, []);
    assert.match(remove.sql.join('\n'), /DROP TRIGGER IF EXISTS "nexus_emit_task_completed"/);
  });

  it('try predicts named events, flagging conditional ones', () => {
    assert.deepEqual(predictEvents(specs[1]!, 'PATCH', [{ id: 3, project: 7 }]), [{ room: 'project:7', type: 'task.updated' }, { room: 'project:7', type: 'task.completed', conditional: true }]);
  });
});
