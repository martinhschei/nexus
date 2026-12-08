import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withScratch } from './scratch.js';
import { applyModels, checkModels, planModels } from './admin.js';

const customer = (extra: Record<string, unknown> = {}) => ({
  name: 'customer', description: 'A customer',
  fields: { name: { type: 'text', description: 'Name', required: true, examples: ['Acme'] }, ...extra }
});
const invoice = { name: 'invoice', description: 'An invoice', fields: { customer: { ref: 'customer', description: 'Customer', required: true } } };

test('admin: plan shows SQL and endpoints, check verifies, apply changes the live database', async () => {
  await withScratch([], async ({ client }) => {
    const plan = await planModels(client, { models: [customer(), invoice] });
    assert.ok(plan.ok);
    assert.deepEqual(plan.pending, ['customer', 'invoice']);
    assert.ok(plan.endpoints.some((e) => e.method === 'POST' && e.path.endsWith('/invoice')));
    assert.equal((await client.query(`SELECT to_regclass('api.customer') AS t`)).rows[0].t, null);

    const checked = await checkModels(client, { models: [customer(), invoice] });
    assert.ok(checked.ok, JSON.stringify(checked.problems));
    assert.ok((checked.tests?.passed ?? 0) > 5);
    assert.equal((await client.query(`SELECT to_regclass('api.customer') AS t`)).rows[0].t, null, 'check must not touch the live database');

    const applied = await applyModels(client, { models: [customer(), invoice] }, 'admin:test');
    assert.ok(applied.ok && applied.applied, JSON.stringify(applied.problems));
    assert.ok((await client.query(`SELECT to_regclass('api.invoice') AS t`)).rows[0].t);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM core.models')).rows[0].n, 2);
    assert.equal((await client.query('SELECT actor FROM core.model_migrations')).rows[0].actor, 'admin:test');

    const again = await applyModels(client, { models: [customer()] }, 'admin:test');
    assert.ok(again.ok && !again.applied, 'unchanged submission is a no-op');
  });
});

test('admin: changing a stored model is checked against the replayed live state', async () => {
  await withScratch([], async ({ client }) => {
    await applyModels(client, { models: [customer(), invoice] }, 'admin:test');
    const tier = customer({ tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' } });
    const changed = await applyModels(client, { models: [tier] }, 'admin:test');
    assert.ok(changed.ok && changed.applied, JSON.stringify(changed.problems));
    assert.ok((await client.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'customer' AND column_name = 'tier'`)).rowCount);

    const removal = await applyModels(client, { models: [customer()] }, 'admin:test');
    assert.equal(removal.ok, false);
    assert.equal(removal.problems[0]?.code, 'model_change_refused');
  });
});

test('admin: destructive changes are refused until accepted by name; loosening needs no accept', async () => {
  await withScratch([], async ({ client }) => {
    const tier = customer({ tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' } });
    await applyModels(client, { models: [tier, invoice] }, 'admin:test');

    const refused = await applyModels(client, { models: [customer(), invoice] }, 'admin:test');
    assert.equal(refused.ok, false);
    assert.ok(refused.problems[0]?.hint?.includes('"customer.tier"'), JSON.stringify(refused.problems));

    const accepted = await applyModels(client, { models: [customer(), invoice] }, 'admin:test', ['customer.tier']);
    assert.ok(accepted.ok && accepted.applied, JSON.stringify(accepted.problems));
    assert.equal(accepted.destructive?.[0]?.change, 'drop_field');
    assert.equal((await client.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'customer' AND column_name = 'tier'`)).rowCount, 0);

    const loose = customer({ name: { type: 'text', description: 'Name', examples: ['Acme'] } });
    const loosened = await applyModels(client, { models: [loose, invoice] }, 'admin:test');
    assert.ok(loosened.ok && loosened.applied, JSON.stringify(loosened.problems));

    const tight = await applyModels(client, { models: [customer(), invoice] }, 'admin:test');
    assert.equal(tight.ok, false, 'optional to required needs accept');
    const tightened = await applyModels(client, { models: [customer(), invoice] }, 'admin:test', ['customer.name']);
    assert.ok(tightened.ok, JSON.stringify(tightened.problems));
  });
});

test('admin: prune drops a model only when accepted, and removes saved tests missing from the manifest', async () => {
  await withScratch([], async ({ client }) => {
    const other = { name: 'note', description: 'A note', fields: { body: { type: 'text', description: 'Body', required: true, examples: ['hi'] } } };
    await applyModels(client, { models: [customer(), other] }, 'admin:test');
    const refused = await applyModels(client, { models: [customer()], prune: true }, 'admin:test');
    assert.equal(refused.ok, false);
    assert.ok(refused.problems[0]?.hint?.includes('"note"'));
    const done = await applyModels(client, { models: [customer()], prune: true }, 'admin:test', ['note']);
    assert.ok(done.ok && done.applied, JSON.stringify(done.problems));
    assert.equal((await client.query(`SELECT to_regclass('app.note') AS t`)).rows[0].t, null);
    assert.equal((await client.query(`SELECT count(*)::int AS n FROM core.models WHERE name = 'note'`)).rows[0].n, 0);
  });
});

test('admin: unique and indexes may use nexus_user_id (one row per user)', async () => {
  await withScratch([], async ({ client }) => {
    const receipt = { name: 'receipt', description: 'A read receipt', fields: { todo: { ref: 'customer', description: 'Todo', required: true } }, unique: [['todo', 'nexus_user_id']], indexes: [['nexus_user_id']] };
    const applied = await applyModels(client, { models: [customer(), receipt] }, 'admin:test');
    assert.ok(applied.ok && applied.applied, JSON.stringify(applied.problems));
  });
});

test('admin: invalid submissions return hinted problems and change nothing', async () => {
  await withScratch([], async ({ client }) => {
    const wrongShape = await planModels(client, { nope: 1 });
    assert.equal(wrongShape.problems[0]?.code, 'spec_invalid');
    const typo = await applyModels(client, { models: [{ ...customer(), fields: { x: { type: 'txt', description: 'x' } } }] }, 'admin:test');
    assert.equal(typo.ok, false);
    assert.ok(typo.problems.some((p) => p.suggestion === 'text'));
    assert.equal((await client.query('SELECT count(*)::int AS n FROM core.models')).rows[0].n, 0);
  });
});

test('manifest: saved tests are checked, stored, exported, and the export rebuilds the app on a fresh service', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { exportManifest } = await import('./admin.js');
  const { loadManifest, writeManifest } = await import('./manifest.js');
  const tier = customer({ tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' } });
  const tests = [
    { name: 'customers', description: 'create and list', steps: [
      { method: 'POST', model: 'customer', body: { name: 'Acme' }, expect: { ok: true } },
      { method: 'GET', model: 'customer', expect: { rows: 1 } },
      { method: 'POST', model: 'customer', body: { name: 'X', tier: 'gold' }, expect: { ok: false, code: 'validation_failed', field: 'tier' } }
    ] },
    { name: 'tenants', as: { scope: 'other' }, steps: [{ method: 'GET', model: 'customer', expect: { rows: 0 } }] }
  ];
  const dir = await mkdtemp(join(tmpdir(), 'nexus-manifest-'));
  try {
    await withScratch([], async ({ client }) => {
      const wrong = await checkModels(client, { models: [tier], tests: [{ name: 'bad', steps: [{ method: 'POST', model: 'customer', body: { name: 'A', tier: 'gold' } }] }] });
      assert.equal(wrong.ok, false);
      assert.equal(wrong.problems[0]?.code, 'saved_test_failed');
      const where = wrong.problems[0] as unknown as { location: { file: string; step: number; model: string }; context: { request: { body: { tier: string } }; as: { role: string }; expected: unknown; actual: { ok: boolean; code: string } } };
      assert.deepEqual({ file: where.location.file, step: where.location.step, model: where.location.model }, { file: 'tests/bad.json', step: 0, model: 'customer' });
      assert.equal(where.context.request.body.tier, 'gold');
      assert.equal(where.context.as.role, 'web_user');
      assert.deepEqual(where.context.expected, { ok: true });
      assert.equal(where.context.actual.code, 'validation_failed');

      const applied = await applyModels(client, { models: [tier], tests }, 'admin:test');
      assert.ok(applied.ok, JSON.stringify(applied.problems));
      const files = (await exportManifest(client, 'crm')).files;
      assert.deepEqual(Object.keys(files).sort(), ['models/customer.json', 'nexus.manifest.json', 'tests/customers.json', 'tests/tenants.json']);
      await writeManifest(dir, files);
    });
    const loaded = await loadManifest(dir);
    assert.deepEqual(loaded.problems, []);
    await withScratch([], async ({ client }) => {
      const rebuilt = await applyModels(client, { models: loaded.models.map((m) => m.spec), tests: loaded.tests }, 'admin:test');
      assert.ok(rebuilt.ok && rebuilt.applied, JSON.stringify(rebuilt.problems));
      assert.equal((await client.query('SELECT count(*)::int AS n FROM core.saved_tests')).rows[0].n, 2);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('saved tests: a step can act as another tenant and reuse rows saved by earlier steps', async () => {
  await withScratch([], async ({ client }) => {
    const child = { name: 'child', description: 'A child', fields: { parent: { ref: 'customer', description: 'Parent', required: true }, label: { type: 'text', description: 'Label', required: true } } };
    const steps = [
      { method: 'POST', model: 'customer', body: { name: 'Acme' }, save: 'c' },
      { method: 'POST', model: 'child', body: { parent: '$c', label: 'for $c.name' }, expect: { ok: true } },
      { method: 'GET', model: 'child', expect: { rows: 1 } },
      { method: 'GET', model: 'child', as: { scope: 'other' }, expect: { rows: 0 } }
    ];
    const ok = await checkModels(client, { models: [customer(), child], tests: [{ name: 'chain', steps }] });
    assert.ok(ok.ok, JSON.stringify(ok.problems));

    const wrong = await checkModels(client, { models: [customer(), child], tests: [{ name: 'chain', steps: [steps[0], { method: 'GET', model: 'child', as: { scope: 'other' }, expect: { rows: 1 } }] }] });
    assert.equal(wrong.problems[0]?.code, 'saved_test_failed');
    assert.match(String(wrong.problems[0]?.hint), /tenant "other"/);

    const missing = await checkModels(client, { models: [customer(), child], tests: [{ name: 'chain', steps: [{ method: 'POST', model: 'child', body: { parent: '$nope', label: 'x' } }] }] });
    assert.match(String(missing.problems[0]?.detail ?? missing.problems[0]?.title), /unknown reference \$nope/);
  });
});

test('manifest export carries a content hash that changes when the app changes', async () => {
  const { exportManifest } = await import('./admin.js');
  await withScratch([], async ({ client }) => {
    const empty = await exportManifest(client);
    await applyModels(client, { models: [customer()] }, 'admin:test');
    const one = await exportManifest(client, 'renamed');
    assert.notEqual(empty.hash, one.hash);
    assert.equal((await exportManifest(client, 'other-name')).hash, one.hash, 'the app name is not part of the hash');
  });
});
