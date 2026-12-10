import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck, runGenerate, runPlan } from '../cli.js';

const customer = (extra: Record<string, unknown> = {}) => ({
  name: 'customer', description: 'A customer', tenancy: 'tenant',
  fields: { name: { type: 'text', description: 'Name', required: true, examples: ['Acme'] }, ...extra }
});
const invoice = {
  name: 'invoice', description: 'An invoice', tenancy: 'tenant',
  fields: { customer: { ref: 'customer', description: 'Customer', required: true }, amount: { type: 'integer', description: 'Cents', min: 0, default: 0 } }
};
const rate = {
  name: 'rate', description: 'Shared exchange rate', tenancy: 'global',
  fields: { code: { type: 'text', description: 'Currency', required: true, unique: true, examples: ['EUR'] } }
};

async function project(models: Record<string, unknown>[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-proj-'));
  await mkdir(join(root, 'models'));
  await Promise.all(models.map((m) => writeFile(join(root, 'models', `${(m as { name: string }).name}.json`), JSON.stringify(m))));
  return root;
}

test('validation reports every problem with a hint and a did-you-mean', async () => {
  const root = await project([{ ...customer(), tenancy: 'tennant', fields: { x: { type: 'txt', description: 'x' } } }]);
  try {
    const r = await runCheck(root);
    assert.equal(r.ok, false);
    assert.ok(r.problems.every((p) => p.code === 'spec_invalid' && p.hint));
    assert.ok(r.problems.some((p) => p.suggestion));
  } finally { await rm(root, { recursive: true }); }
});

test('generate -> check passes with tenant, ref and global models', async () => {
  const root = await project([customer(), invoice, rate]);
  try {
    assert.equal((await runCheck(root)).problems[0]?.code, 'models_not_generated');
    const plan = await runPlan(root);
    assert.ok(plan.endpoints.some((e) => e.method === 'POST' && e.path.endsWith('/invoice')));
    const g = await runGenerate(root);
    assert.ok(g.ok, JSON.stringify(g.problems));
    const r = await runCheck(root);
    assert.ok(r.ok, JSON.stringify(r.problems));
    assert.ok(r.tests.passed > 10);
  } finally { await rm(root, { recursive: true }); }
});

test('adding a field yields a working migration; removing one is refused', async () => {
  const root = await project([customer()]);
  try {
    assert.ok((await runGenerate(root)).ok);
    await writeFile(join(root, 'models', 'customer.json'), JSON.stringify(customer({ tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' } })));
    assert.ok((await runGenerate(root, { name: 'tier' })).ok);
    assert.ok((await runCheck(root)).ok);
    await writeFile(join(root, 'models', 'customer.json'), JSON.stringify(customer()));
    const refused = await runGenerate(root);
    assert.equal(refused.problems[0]?.code, 'model_change_refused');
  } finally { await rm(root, { recursive: true }); }
});

test('an invalid regex pattern is reported against the model file', async () => {
  const root = await project([customer({ code: { type: 'text', description: 'Code', pattern: '([' } })]);
  try {
    const r = await runCheck(root);
    assert.ok(r.problems.some((p) => p.code === 'model_sql_failed' || p.code === 'spec_invalid'));
  } finally { await rm(root, { recursive: true }); }
});

test('a ref to "user" passes generated tests incl. cross-tenant rejection, and is refused on global models', async () => {
  const note = { name: 'note_share', description: 'A note shared with a person', tenancy: 'tenant', fields: { person: { ref: 'user', description: 'Person it is shared with', required: true } } };
  const root = await project([note]);
  try {
    assert.ok((await runGenerate(root)).ok);
    const r = await runCheck(root);
    assert.ok(r.ok, JSON.stringify(r.problems));
  } finally { await rm(root, { recursive: true }); }

  const bad = await project([{ ...note, name: 'pin', tenancy: 'global' }]);
  try {
    const r = await runPlan(bad);
    assert.ok(JSON.stringify(r).includes('global model cannot reference users'));
  } finally { await rm(bad, { recursive: true }); }
});

test('a model may reference itself (tree) and still passes generated tests', async () => {
  const category = { name: 'category', description: 'A category tree', tenancy: 'tenant', fields: { name: { type: 'text', description: 'Name', required: true, examples: ['Root'] }, parent: { ref: 'category', description: 'Parent category', onDelete: 'set null' } } };
  const root = await project([category]);
  try {
    assert.ok((await runGenerate(root)).ok);
    const r = await runCheck(root);
    assert.ok(r.ok, JSON.stringify(r.problems));
  } finally { await rm(root, { recursive: true }); }
});