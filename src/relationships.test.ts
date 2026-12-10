import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withScratch } from './scratch.js';
import { checkModels } from './admin.js';

const alice = { user: 'alice' };
const other = { user: 'alice', scope: 'other' };

const name = { type: 'text', description: 'Name', required: true, examples: ['x'] };
const model = (n: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ name: n, description: `${n} model`, fields, ...extra });

async function run(models: unknown[], steps: unknown[]): Promise<void> {
  await withScratch([], async ({ client }) => {
    const checked = await checkModels(client, { models: models as never, tests: [{ name: 'relationships', steps }] as never });
    assert.ok(checked.ok, JSON.stringify(checked.problems, null, 1));
  });
}

test('tree: roots, children, deeper levels and a cross-tenant parent', async () => {
  const category = model('category', { name, parent: { ref: 'category', description: 'Parent', onDelete: 'set null' } });
  await run([category], [
    { method: 'POST', model: 'category', as: alice, body: { name: 'root' }, save: 'root' },
    { method: 'POST', model: 'category', as: alice, body: { name: 'kid', parent: '$root' }, save: 'kid' },
    { method: 'POST', model: 'category', as: alice, body: { name: 'grandkid', parent: '$kid' } },
    { method: 'GET', model: 'category', as: alice, expect: { rows: 3 } },
    { method: 'GET', model: 'category', as: alice, query: '?parent=eq.$root', expect: { rows: 1 } },
    { method: 'GET', model: 'category', as: alice, query: '?parent=eq.$kid', expect: { rows: 1 } },
    { method: 'POST', model: 'category', as: other, body: { name: 'intruder', parent: '$root' }, expect: { ok: false } }
  ]);
});

test('onDelete on a self reference: set null keeps children as roots, cascade removes the subtree, restrict refuses', async () => {
  const tree = (n: string, onDelete: string) => model(n, { name, parent: { ref: n, description: 'Parent', onDelete } });
  const steps = (n: string, afterDelete: unknown[]) => [
    { method: 'POST', model: n, as: alice, body: { name: 'root' }, save: `${n}_root` },
    { method: 'POST', model: n, as: alice, body: { name: 'kid', parent: `$${n}_root` } },
    { method: 'DELETE', model: n, as: alice, query: `?id=eq.$${n}_root`, ...(n === 'tree_restrict' ? { expect: { ok: false } } : {}) },
    ...afterDelete
  ];
  await run([tree('tree_null', 'set null'), tree('tree_cascade', 'cascade'), tree('tree_restrict', 'restrict')], [
    ...steps('tree_null', [{ method: 'GET', model: 'tree_null', as: alice, expect: { rows: 1 } }]),
    ...steps('tree_cascade', [{ method: 'GET', model: 'tree_cascade', as: alice, expect: { rows: 0 } }]),
    ...steps('tree_restrict', [{ method: 'GET', model: 'tree_restrict', as: alice, expect: { rows: 2 } }])
  ]);
});

test('one-to-many: restrict blocks deleting a parent with children, cascade removes them, set null keeps them', async () => {
  const cases = [
    { n: 'o_restrict', onDelete: 'restrict', expectDelete: { ok: false }, rows: 2 },
    { n: 'o_cascade', onDelete: 'cascade', expectDelete: {}, rows: 0 },
    { n: 'o_setnull', onDelete: 'set null', expectDelete: {}, rows: 2 }
  ];
  const models = cases.flatMap((c) => [
    model(c.n, { name }),
    model(`${c.n}_item`, { name, owner: { ref: c.n, description: 'Parent', required: c.onDelete !== 'set null', onDelete: c.onDelete } })
  ]);
  const steps = cases.flatMap((c) => [
    { method: 'POST', model: c.n, as: alice, body: { name: 'p' }, save: `${c.n}_p` },
    { method: 'POST', model: `${c.n}_item`, as: alice, body: { name: 'c1', owner: `$${c.n}_p` } },
    { method: 'POST', model: `${c.n}_item`, as: alice, body: { name: 'c2', owner: `$${c.n}_p` } },
    { method: 'GET', model: `${c.n}_item`, as: alice, query: `?owner=eq.$${c.n}_p`, expect: { rows: 2 } },
    { method: 'DELETE', model: c.n, as: alice, query: `?id=eq.$${c.n}_p`, expect: c.expectDelete },
    { method: 'GET', model: `${c.n}_item`, as: alice, expect: { rows: c.rows } }
  ]);
  await run(models, steps);
});

test('one-to-one: a unique ref allows one row per parent', async () => {
  const post = model('post', { title: name });
  const profile = model('profile', { post: { ref: 'post', description: 'Post', required: true, unique: true }, bio: { type: 'text', description: 'Bio', examples: ['b'] } });
  await run([post, profile], [
    { method: 'POST', model: 'post', as: alice, body: { title: 'a' }, save: 'a' },
    { method: 'POST', model: 'post', as: alice, body: { title: 'b' }, save: 'b' },
    { method: 'POST', model: 'profile', as: alice, body: { post: '$a', bio: '1' } },
    { method: 'POST', model: 'profile', as: alice, body: { post: '$a', bio: '2' }, expect: { ok: false, code: 'conflict' } },
    { method: 'POST', model: 'profile', as: alice, body: { post: '$b', bio: '3' } }
  ]);
});

test('many-to-many: a junction with a composite unique, cascade on both sides', async () => {
  const post = model('post', { title: name });
  const tag = model('tag', { name });
  const link = model('post_tag', {
    post: { ref: 'post', description: 'Post', required: true, onDelete: 'cascade' },
    tag: { ref: 'tag', description: 'Tag', required: true, onDelete: 'cascade' }
  }, { unique: [['post', 'tag']] });
  await run([post, tag, link], [
    { method: 'POST', model: 'post', as: alice, body: { title: 'p1' }, save: 'p1' },
    { method: 'POST', model: 'post', as: alice, body: { title: 'p2' }, save: 'p2' },
    { method: 'POST', model: 'tag', as: alice, body: { name: 't1' }, save: 't1' },
    { method: 'POST', model: 'post_tag', as: alice, body: { post: '$p1', tag: '$t1' } },
    { method: 'POST', model: 'post_tag', as: alice, body: { post: '$p2', tag: '$t1' } },
    { method: 'POST', model: 'post_tag', as: alice, body: { post: '$p1', tag: '$t1' }, expect: { ok: false, code: 'conflict' } },
    { method: 'GET', model: 'post_tag', as: alice, query: '?tag=eq.$t1', expect: { rows: 2 } },
    { method: 'GET', model: 'post_tag', as: alice, query: '?post=eq.$p1', expect: { rows: 1 } },
    { method: 'DELETE', model: 'post', as: alice, query: '?id=eq.$p1' },
    { method: 'GET', model: 'post_tag', as: alice, expect: { rows: 1 } },
    { method: 'DELETE', model: 'tag', as: alice, query: '?id=eq.$t1' },
    { method: 'GET', model: 'post_tag', as: alice, expect: { rows: 0 } }
  ]);
});
