import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withScratch } from './scratch.js';
import { applyModels, checkModels } from './admin.js';
import { compileCondition } from './models/access.js';

const note = {
  name: 'note', description: 'A private note', indexes: [['title']],
  fields: { title: { type: 'text', description: 'Title', required: true, examples: ['Milk'] } },
  access: {
    read: 'nexus_user_id = $caller OR EXISTS (SELECT 1 FROM note_share s WHERE s.note = note.id AND s.person = $caller)',
    write: 'nexus_user_id = $caller OR EXISTS (SELECT 1 FROM note_share s WHERE s.note = note.id AND s.person = $caller AND s.can_edit)'
  }
};
const share = {
  name: 'note_share', description: 'A note shared with a user',
  fields: {
    note: { ref: 'note', description: 'The note', required: true, onDelete: 'cascade' },
    person: { ref: 'user', description: 'Who may see it', required: true },
    can_edit: { type: 'boolean', description: 'May edit', default: false }
  },
  access: {
    read: 'nexus_user_id = $caller OR person = $caller',
    write: 'EXISTS (SELECT 1 FROM note n WHERE n.id = note_share.note AND n.nexus_user_id = $caller)'
  }
};

const alice = { user: 'alice' };
const bob = { user: 'bob' };
const carol = { user: 'carol' };

test('access rules: private by default, shared through a pivot table, edit only with can_edit', async () => {
  await withScratch([], async ({ client }) => {
    const steps = [
      { method: 'POST', model: 'note', as: alice, body: { title: 'Secret' }, save: 'n' },
      { method: 'GET', model: 'note', as: alice, expect: { rows: 1 } },
      { method: 'GET', model: 'note', as: bob, expect: { rows: 0 } },
      { method: 'GET', model: 'note', as: carol, expect: { rows: 0 } },
      { method: 'PATCH', model: 'note', as: bob, query: '?id=eq.$n', body: { title: 'x' }, expect: { rows: 0 } },
      { method: 'DELETE', model: 'note', as: bob, query: '?id=eq.$n', expect: { rows: 0 } },
      { method: 'POST', model: 'note_share', as: bob, body: { note: '$n', person: '$user_carol' }, expect: { ok: false } },
      { method: 'POST', model: 'note_share', as: alice, body: { note: '$n', person: '$user_bob' }, save: 's' },
      { method: 'GET', model: 'note', as: bob, expect: { rows: 1 } },
      { method: 'GET', model: 'note', as: carol, expect: { rows: 0 } },
      { method: 'PATCH', model: 'note', as: bob, query: '?id=eq.$n', body: { title: 'x' }, expect: { ok: false } },
      { method: 'DELETE', model: 'note', as: bob, query: '?id=eq.$n', expect: { ok: false } },
      { method: 'PATCH', model: 'note_share', as: alice, query: '?id=eq.$s', body: { can_edit: true } },
      { method: 'PATCH', model: 'note', as: bob, query: '?id=eq.$n', body: { title: 'edited' }, expect: { rows: 1 } },
      { method: 'PATCH', model: 'note_share', as: bob, query: '?id=eq.$s', body: { can_edit: false }, expect: { ok: false } },
      { method: 'DELETE', model: 'note_share', as: alice, query: '?id=eq.$s' },
      { method: 'GET', model: 'note', as: bob, expect: { rows: 0 } },
      { method: 'GET', model: 'note', as: alice, expect: { rows: 1 } },
      { method: 'GET', model: 'note', as: { ...alice, scope: 'other' }, expect: { rows: 0 } }
    ];
    const checked = await checkModels(client, { models: [note, share], tests: [{ name: 'sharing', steps }] });
    assert.ok(checked.ok, JSON.stringify(checked.problems, null, 1));
    const applied = await applyModels(client, { models: [note, share], tests: [{ name: 'sharing', steps }] }, 'admin:test');
    assert.ok(applied.ok && applied.applied, JSON.stringify(applied.problems));
    // widening a rule is caught by the saved tests
    const widened = { ...note, access: { read: 'true', write: note.access.write } };
    const refused = await applyModels(client, { models: [widened, share] }, 'admin:test');
    assert.equal(refused.problems[0]?.code, 'saved_test_failed');
    // an equivalent rule is accepted and rebuilds the view and the write check
    const same = { ...note, access: { read: note.access.read + ' OR false', write: note.access.write } };
    assert.ok((await applyModels(client, { models: [same, share] }, 'admin:test')).ok);
    assert.equal((await client.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'nexus_access_%' AND tgrelid = 'app.note'::regclass`)).rows[0].n, 2);
  });
});

test('access rules: a rule that is not allowed is refused with a hint', () => {
  const own = { name: 'note', description: 'n', fields: { title: { type: 'text', description: 't' } } } as never;
  const lookup = (n: string) => (n === 'note' ? own : undefined);
  const bad = (rule: string) => compileCondition(rule, own, lookup, ['note']);
  assert.ok(bad('pg_sleep(10) IS NULL').issues[0]?.hint.includes('Allowed functions'));
  assert.ok(bad('EXISTS (SELECT 1 FROM note) AND true').issues[0]?.detail.includes('needs an alias'));
  assert.ok(bad('EXISTS (SELECT 1 FROM pg_catalog.pg_user u)').issues.length > 0);
  assert.ok(bad('EXISTS (SELECT 1 FROM nope n)').issues[0]?.hint.length);
  assert.ok(bad('titel = 1').issues[0]?.suggestion === 'title');
  assert.ok(bad('true; DROP TABLE x').issues.length > 0);
  assert.ok(bad('title = $caller::text OR EXISTS (SELECT 1 FROM note n WHERE n.id = 1 LIMIT 1)').issues.length > 0);
  assert.equal(bad('nexus_user_id = $caller').issues.length, 0);
  assert.ok(bad('nexus_user_id = $caller').sql?.includes('authz.current_user_id()'));
});
