import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withScratch } from './scratch.js';
import { planProject } from './models/plan.js';
import { translatePgError } from './translate.js';
import { CATALOG } from './problem.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const customer = {
  name: 'customer', description: 'A customer', tenancy: 'tenant',
  fields: {
    name: { type: 'text', description: 'Name', required: true },
    email: { type: 'email', description: 'Email', unique: true },
    tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' },
    age: { type: 'integer', description: 'Age', min: 0 }
  }
};
const invoice = { name: 'invoice', description: 'Invoice', tenancy: 'tenant', fields: { customer: { ref: 'customer', description: 'Customer', required: true } } };

test('database errors become problems naming the field, rule and fix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-tr-'));
  await mkdir(join(root, 'models'));
  await writeFile(join(root, 'models', 'customer.json'), JSON.stringify(customer));
  await writeFile(join(root, 'models', 'invoice.json'), JSON.stringify(invoice));
  try {
    const plan = await planProject(root);
    await withScratch([], async ({ client }) => {
      await client.query('BEGIN');
      const tenant = (await client.query("INSERT INTO core.tenants (provider, external_key) VALUES ('t', 't1'), ('t', 't2') RETURNING id")).rows[0].id as string;
      const other = (await client.query("SELECT id FROM core.tenants WHERE external_key = 't2'")).rows[0].id as string;
      const user = (await client.query("INSERT INTO core.users (provider, sub, tenant_id) VALUES ('t', 'u', $1) RETURNING id", [tenant])).rows[0].id as string;
      for (const c of plan.chunks) await client.query(c.sql.join('\n'));
      const fail = async (sql: string, params: unknown[] = []) => {
        await client.query('SAVEPOINT s');
        await client.query('SET LOCAL ROLE web_user');
        await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'web_user', sub: user, nexus_tenant_id: tenant })]);
        try { await client.query(sql, params); } catch (error) { return translatePgError(error, plan.specs, 'customer'); } finally { await client.query('ROLLBACK TO s; RESET ROLE'); }
        throw new Error('expected failure');
      };
      const ins = (cols: string, vals: string) => `INSERT INTO api.customer (${cols}) VALUES (${vals})`;
      const missing = await fail(ins('email', "'a@b.co'"));
      assert.equal(missing.code, 'validation_failed');
      assert.equal(missing.errors?.[0]?.field, 'name');

      const badTier = await fail(ins('name, tier', "'x', 'gold'"));
      assert.equal(badTier.errors?.[0]?.rule, 'enum');
      assert.match(badTier.hint, /free, pro/);

      const badEmail = await fail(ins('name, email', "'x', 'nope'"));
      assert.equal(badEmail.errors?.[0]?.field, 'email');

      const neg = await fail(ins('name, age', "'x', -1"));
      assert.equal(neg.errors?.[0]?.rule, 'min');

      const type = await fail(ins('name, age', "'x', 'abc'"));
      assert.equal(type.code, 'validation_failed');

      await client.query("INSERT INTO app.customer (nexus_tenant_id, nexus_user_id, name, email) VALUES ($1, $2, 'a', 'dup@x.io')", [tenant, user]);
      const dup = await fail("INSERT INTO api.customer (name, email) VALUES ('b', 'dup@x.io')");
      assert.equal(dup.code, 'conflict');
      assert.equal(dup.errors?.[0]?.field, 'email');

      const ref = await fail('INSERT INTO api.invoice (customer) VALUES (99999)');
      assert.equal(ref.code, 'reference_invalid');
      assert.equal(ref.errors?.[0]?.field, 'customer');

      const forged = await fail(`INSERT INTO api.customer (nexus_tenant_id, name) VALUES ('${other}', 'x')`);
      assert.equal(forged.code, 'permission_denied');

      const typo = await fail('INSERT INTO api.customer (nmae) VALUES (1)');
      assert.equal(typo.suggestion, 'name');
      await client.query('ROLLBACK');
    });
  } finally { await rm(root, { recursive: true }); }
});

test('every catalog code has a title, status and fix hint', () => {
  for (const [code, entry] of Object.entries(CATALOG)) {
    assert.ok(entry.title && entry.fix && entry.status >= 400, code);
  }
});
