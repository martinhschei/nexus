import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCheck } from './cli.js';
import { didYouMean } from './problem.js';
import { createScratch } from './scratch.js';

// Needs a PostgreSQL superuser, e.g. NEXUS_ADMIN_URL=postgres://postgres:pw@localhost:5434/postgres
const skip = process.env.NEXUS_ADMIN_URL ? false : 'NEXUS_ADMIN_URL not set';

describe('didYouMean', () => {
  it('suggests the closest name', () => assert.equal(didYouMean('titel', ['title', 'status']), 'title'));
  it('stays quiet when nothing is close', () => assert.equal(didYouMean('zzzzzz', ['title', 'status']), undefined));
});

describe('scratch databases', { skip }, () => {
  it('clones the framework into isolated databases and drops them', async () => {
    const a = await createScratch();
    const b = await createScratch();
    try {
      await a.scratch.client.query('CREATE TABLE app.only_in_a (id int)');
      const seen = (c: typeof a) => c.scratch.client.query(`SELECT to_regclass('app.only_in_a') AS t`).then((r) => r.rows[0].t);
      assert.equal(await seen(a), 'app.only_in_a');
      assert.equal(await seen(b), null);
      assert.equal((await b.scratch.client.query(`SELECT count(*)::int AS n FROM core.migrations WHERE track = 'framework'`)).rows[0].n >= 1, true);
    } finally {
      await a.scratch.drop();
      await b.scratch.drop();
    }
  });

  it('clones quickly once the template exists', async () => {
    await (await createScratch()).scratch.drop(); // warm the template
    const { scratch, timings } = await createScratch();
    await scratch.drop();
    assert.ok(timings.clone_ms < 1000, `clone took ${timings.clone_ms} ms`);
  });
});

describe('nexus check', { skip }, () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nexus-proj-'));
    await mkdir(join(dir, 'migrations'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it('passes for a valid project', async () => {
    await writeFile(join(dir, 'migrations', '001_orders.sql'), 'CREATE TABLE app.orders (id bigint PRIMARY KEY);');
    const result = await runCheck(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.applied, ['project/001_orders.sql']);
  });

  it('reports a structured problem with a hint for broken SQL', async () => {
    await writeFile(join(dir, 'migrations', '002_bad.sql'), 'CREATE TABLE app.t (id int); SELECT nope();');
    const result = await runCheck(dir);
    assert.equal(result.ok, false);
    assert.equal(result.problems[0]?.code, 'migration_failed');
    assert.match(result.problems[0]?.detail ?? '', /002_bad\.sql/);
    assert.ok(result.problems[0]?.hint);
  });

  it('reports a missing project directory', async () => {
    assert.equal((await runCheck(join(dir, 'nope'))).problems[0]?.code, 'project_not_found');
  });
});
