import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { tryExtension } from './extensions.js';
import { applyModels, checkModels, loadApplied, loadExtensions } from './admin.js';
import { createJobScheduler, listJobs } from './jobs.js';
import { sharedProvider } from './ext-db.js';
import { nextRun, parseSchedule } from './schedule.js';
import { withScratch } from './scratch.js';

const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let runnerUrl = '';

before(async () => {
  child = spawn(process.execPath, ['--permission', '--allow-worker', `--allow-fs-read=${dir}`, '--disable-warning=SecurityWarning', 'server.mjs'], { cwd: dir, env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]!); });
    child.on('exit', (c) => reject(new Error(`runner exited with ${c}`)));
  });
  runnerUrl = `http://127.0.0.1:${port}`;
});
after(() => { child.kill(); });

const ticket = { name: 'ticket', description: 'A ticket', tenancy: 'tenant', fields: { title: { type: 'text', description: 'Title', required: true, minLength: 3 } } };
const job = (schedule = "'1m'", handler = "async (ctx) => { await ctx.db.ticket.create({ title: 'Nightly ' + ctx.caller.role }); return { created: 1 }; }") => `import { defineJob } from '@nexus/sdk';
export default defineJob({ schedule: ${schedule}, summary: 'Creates a ticket', access: { ticket: ['create'] }, handler: ${handler} });
`;
const at = (iso: string) => new Date(iso);

describe('schedules', () => {
  it('parses intervals and cron, UTC', () => {
    const daily = parseSchedule('0 3 * * *').schedule!;
    assert.equal(nextRun(daily, at('2026-12-10T03:00:00Z')).toISOString(), '2026-12-11T03:00:00.000Z');
    assert.equal(nextRun(daily, at('2026-12-10T02:59:30Z')).toISOString(), '2026-12-10T03:00:00.000Z');
    assert.equal(nextRun(parseSchedule('*/15 * * * *').schedule!, at('2026-12-10T10:07:00Z')).toISOString(), '2026-12-10T10:15:00.000Z');
    assert.equal(nextRun(parseSchedule('30 8 * * 1').schedule!, at('2026-12-10T00:00:00Z')).toISOString(), '2026-12-14T08:30:00.000Z');
    assert.equal(nextRun(parseSchedule('0 0 1 * *').schedule!, at('2026-12-10T00:00:00Z')).toISOString(), '2027-01-01T00:00:00.000Z');
    assert.equal(nextRun(parseSchedule('5m').schedule!, at('2026-12-10T10:00:00Z')).toISOString(), '2026-12-10T10:05:00.000Z');
  });

  it('refuses what cannot work, with the reason', () => {
    for (const bad of ['30s', '0m', '31d', '* * * *', '61 * * * *', '* 24 * * *', 'every day']) assert.ok(parseSchedule(bad).error, bad);
    assert.throws(() => nextRun(parseSchedule('0 0 31 2 *').schedule!, new Date()));
  });
});

describe('job declarations', () => {
  it('try runs a job as the integration role and shows what it wrote', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/nightly.ts', source: job("'0 3 * * *'", "(ctx) => ({ role: ctx.caller.role, tenant: ctx.caller.scope })") });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.result, { role: 'integration', tenant: 'sandbox' });
    assert.equal(r.declaration?.kind, 'job');
  });

  it('an invalid schedule is a problem that points at /schedule', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/nightly.ts', source: job("'every night'") });
    assert.equal(r.ok, false);
    assert.equal(r.problems[0]?.code, 'extension_invalid');
    assert.equal(r.problems[0]?.location?.pointer, '/schedule');
    assert.match(r.problems[0]?.hint ?? '', /cron/);
  });

  it('a job with a route (endpoint keys) is rejected by name', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/nightly.ts', source: `import { defineJob } from '@nexus/sdk';\nexport default defineJob({ schedule: '5m', summary: 's', route: '/x', handler: () => 1 } as any);\n` });
    assert.equal(r.problems[0]?.code, 'extension_invalid');
    assert.match(r.problems[0]?.detail ?? '', /route/);
  });
});

describe('the scheduler', () => {
  async function stack(client: pg.Client, source: string, tenants = ['acme', 'globex']) {
    const submission = { models: [ticket], extensions: { 'extensions/nightly.ts': source } };
    const applied = await applyModels(client, submission, 'admin:test', [], runnerUrl);
    assert.ok(applied.ok, JSON.stringify(applied.problems));
    for (const t of tenants) await client.query(`INSERT INTO core.tenants (provider, external_key) VALUES ('dev', $1)`, [t]);
    const specs = await loadApplied(client);
    await client.query('BEGIN');
    return createJobScheduler({
      pool: client as unknown as pg.Pool, loadExtensions: () => loadExtensions(client), runnerUrl, retryDelaysMs: [0, 0, 0], concurrency: 1, log: () => undefined,
      extensionDb: sharedProvider(client, specs, async (c) => ({ sub: c.sub, ...(c.tenantId ? { tenantId: c.tenantId } : {}) }))
    });
  }

  it('runs once per tenant as that tenant, claims each slot once and does not catch up', async () => {
    await withScratch([], async ({ client }) => {
      const scheduler = await stack(client, job());
      const t0 = at('2026-12-10T10:00:00Z');
      assert.deepEqual(await scheduler.tick(t0), [], 'the first tick only sets the clock');
      const runs = await scheduler.tick(at('2026-12-10T10:01:00Z'));
      assert.equal(runs.length, 2);
      assert.ok(runs.every((r) => r.status === 'ok' && r.attempts === 1));
      const rows = (await client.query(`SELECT t.external_key AS tenant, a.title, u.provider, u.sub FROM app.ticket a JOIN core.tenants t ON t.id = a.nexus_tenant_id JOIN core.users u ON u.id = a.nexus_user_id ORDER BY 1`)).rows;
      assert.deepEqual(rows.map((r) => [r.tenant, r.title, r.provider]), [['acme', 'Nightly integration', 'nexus'], ['globex', 'Nightly integration', 'nexus']]);
            assert.ok(rows.every((r) => String(r.sub).startsWith('jobs:')));
      assert.deepEqual(await scheduler.tick(at('2026-12-10T10:01:00Z')), [], 'the same slot is not run twice');
      // A long outage skips the missed slots: one run per tenant, not sixty.
      assert.equal((await scheduler.tick(at('2026-12-10T11:30:00Z'))).length, 2);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM app.ticket')).rows[0].n, 4);
    });
  });

  it('retries a failing run, records the problem, and keeps the history for the admin API', async () => {
    await withScratch([], async ({ client }) => {
      const scheduler = await stack(client, job("'1m'", "(ctx) => { throw ctx.fail('x_upstream', 'The partner is down'); }"), ['acme']);
      await scheduler.tick(at('2026-12-10T10:00:00Z'));
      const [run] = await scheduler.tick(at('2026-12-10T10:01:00Z'));
      assert.equal(run?.status, 'failed');
      assert.equal(run?.attempts, 4);
      const listed = await listJobs(client, { job: 'nightly' });
      assert.equal(listed.jobs[0]?.last_run?.status, 'failed');
      assert.equal(listed.jobs[0]?.tenants, 1);
      assert.equal(listed.runs[0]?.tenant, 'acme');
      assert.equal((listed.runs[0]?.problem as { code: string }).code, 'x_upstream');
      assert.equal(listed.runs[0]?.attempts, 4);
    });
  });

  it('a changed schedule restarts the clock and a removed job stops running', async () => {
    await withScratch([], async ({ client }) => {
      const scheduler = await stack(client, job("'1h'"), ['acme']);
      await scheduler.tick(at('2026-12-10T10:00:00Z'));
      assert.deepEqual(await scheduler.tick(at('2026-12-10T10:30:00Z')), []);
      await client.query('ROLLBACK');
      const applied = await applyModels(client, { models: [ticket], extensions: { 'extensions/nightly.ts': job("'5m'") } }, 'admin:test', [], runnerUrl);
      assert.ok(applied.ok, JSON.stringify(applied.problems));
      await client.query('BEGIN');
      await scheduler.tick(at('2026-12-10T10:30:00Z'));
      assert.equal((await scheduler.tick(at('2026-12-10T10:36:00Z'))).length, 1);
      await client.query('DELETE FROM core.extensions');
      assert.deepEqual(await scheduler.tick(at('2026-12-10T12:00:00Z')), []);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM core.job_state')).rows[0].n, 0);
    });
  });
});

describe('jobs in the manifest', () => {
  it('show up in the plan, and a saved test can run them and check what they wrote', async () => {
    await withScratch([], async ({ client }) => {
      const tests = [{ name: 'nightly-creates-ticket', steps: [
        { method: 'POST', endpoint: '/jobs/nightly', expect: { ok: true, body: { created: 1 } } },
        { method: 'GET', model: 'ticket', expect: { ok: true, rows: 1 } }
      ] }];
      const r = await checkModels(client, { models: [ticket], extensions: { 'extensions/nightly.ts': job("'0 3 * * *'") }, tests }, [], runnerUrl);
      assert.ok(r.ok, JSON.stringify(r.problems));
      const entry = r.endpoints.find((e) => e.method === 'JOB');
      assert.equal(entry?.path, '/jobs/nightly');
      assert.match(entry?.description ?? '', /0 3 \* \* \*/);
    });
  });
});
