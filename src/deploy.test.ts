import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { withScratch } from './scratch.js';
import { applyModels, checkModels, exportManifest, loadExtensions, planModels } from './admin.js';
import { createGateway } from './gateway.js';
import { signJwt } from './token.js';
import { tryExtension } from './extensions.js';
import { buildGuide } from './agent-surface.js';

// Deploy path for extensions: check/apply through the admin engine, saved endpoint tests, export, and the live route.
const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let runnerUrl = '';
const SECRET = 'test-secret-test-secret-test-secret';

before(async () => {
  child = spawn(process.execPath, ['--permission', '--allow-worker', `--allow-fs-read=${dir}`, '--disable-warning=SecurityWarning', 'server.mjs'], { cwd: dir, env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]!); });
    child.on('exit', (c) => reject(new Error(`runner exited with ${c}`)));
  });
  runnerUrl = `http://127.0.0.1:${port}`;
});
after(() => { child.kill(); });

const source = (route = '/hello') => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint<{ name: string }, { greeting: string }>({
  route: '${route}', method: 'GET', role: ['web_user'], summary: 'Greets',
  input: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, times: { type: 'integer' } } },
  output: { type: 'object', required: ['greeting'], properties: { greeting: { type: 'string' } } },
  handler: (ctx, { name }) => {
    if (name === 'root') throw ctx.fail('x_reserved', 'Reserved', { hint: 'Pick another name' });
    return { greeting: 'Hello ' + name + ' from ' + ctx.caller.scope };
  }
});`;

const hello = { endpoint: '/hello', method: 'GET', input: { name: 'Ann' }, expect: { ok: true, body: { greeting: 'Hello Ann from sandbox' } } };

describe('extension deploy', () => {
  it('plans, checks (running saved endpoint tests), applies, and exports the source', async () => {
    await withScratch([], async ({ client }) => {
      const files = { 'extensions/hello.ts': source() };
      const plan = await planModels(client, { extensions: files }, [], runnerUrl);
      assert.ok(plan.ok, JSON.stringify(plan.problems));
      assert.ok(plan.endpoints.some((e) => e.method === 'GET' && e.path === '/api/v1/x/hello'));

      const wrong = await checkModels(client, { extensions: files, tests: [{ name: 'hello', steps: [{ ...hello, expect: { ok: true, body: { greeting: 'nope' } } }] }] }, [], runnerUrl);
      assert.equal(wrong.ok, false);
      assert.equal(wrong.problems[0]?.code, 'saved_test_failed');
      assert.deepEqual((wrong.problems[0]?.context as { actual?: unknown }).actual, { greeting: 'Hello Ann from sandbox' });

      const rejected = await checkModels(client, { extensions: files, tests: [{ name: 'root', steps: [{ endpoint: '/hello', method: 'GET', input: { name: 'root' }, expect: { ok: false, code: 'x_reserved' } }, hello] }] }, [], runnerUrl);
      assert.ok(rejected.ok, JSON.stringify(rejected.problems));

      const applied = await applyModels(client, { extensions: files, tests: [{ name: 'hello', steps: [hello] }] }, 'admin:test', [], runnerUrl);
      assert.ok(applied.ok && applied.applied, JSON.stringify(applied.problems));
      assert.equal((await loadExtensions(client)).length, 1);
      assert.equal((await exportManifest(client)).files['extensions/hello.ts'], files['extensions/hello.ts']);
      assert.ok((await applyModels(client, { extensions: files }, 'admin:test', [], runnerUrl)).ok, 'stored saved tests still pass');
    });
  });

  it('refuses a bad file, a duplicate route and a missing runner, naming the file', async () => {
    await withScratch([], async ({ client }) => {
      const bad = await checkModels(client, { extensions: { 'extensions/x.ts': 'export default 1;' } }, [], runnerUrl);
      assert.equal(bad.problems[0]?.code, 'extension_invalid');
      assert.equal(bad.problems[0]?.location?.file, 'extensions/x.ts');
      const badName = await checkModels(client, { extensions: { 'extensions/Bad Name.ts': source() } }, [], runnerUrl);
      assert.equal(badName.problems[0]?.code, 'manifest_invalid');
      const dup = await checkModels(client, { extensions: { 'extensions/a.ts': source(), 'extensions/b.ts': source() } }, [], runnerUrl);
      assert.match(dup.problems[0]?.detail ?? '', /both serve GET \/hello/);
      const noRunner = await checkModels(client, { extensions: { 'extensions/a.ts': source() } });
      assert.equal(noRunner.problems[0]?.code, 'extension_failed');
      const missing = await checkModels(client, { extensions: { 'extensions/a.ts': source() }, tests: [{ name: 't', steps: [{ endpoint: '/nope', method: 'GET', input: {} }] }] }, [], runnerUrl);
      assert.match(missing.problems[0]?.detail ?? '', /no extension serves GET \/nope/);
    });
  });

  it('the example in the guide runs as written', async () => {
    const guide = buildGuide([], 'http://nexus.test', true);
    const code = /```ts\n([\s\S]*?)```/.exec(guide)?.[1] ?? '';
    const ok = await tryExtension({ runnerUrl, file: 'extensions/hello.ts', source: code, input: { name: 'Ada' } });
    assert.ok(ok.ok, JSON.stringify(ok.problems));
    assert.deepEqual(ok.result, { message: 'Hello Ada' });
    const rejected = await tryExtension({ runnerUrl, file: 'extensions/hello.ts', source: code, input: { name: 'root' } });
    assert.equal(rejected.problems[0]?.code, 'x_name_reserved');
  });

  it('plans and checks tests-and-extensions submissions that send an empty models list', async () => {
    await withScratch([], async ({ client }) => {
      const r = await checkModels(client, { models: [], extensions: { 'extensions/hello.ts': source() } }, [], runnerUrl);
      assert.ok(r.ok, JSON.stringify(r.problems));
    });
  });

  it('serves the stored extension on /api/v1/x with auth, validation and clean errors', async () => {
    await withScratch([], async ({ client }) => {
      await applyModels(client, { extensions: { 'extensions/hello.ts': source() } }, 'admin:test', [], runnerUrl);
      const gateway = createGateway({ postgrestUrl: 'http://127.0.0.1:1', jwtSecret: SECRET, development: true, runnerUrl, loadSpecs: async () => [], loadExtensions: () => loadExtensions(client) });
      await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
      const token = (role: string) => signJwt({ sub: 'u1', role, scope_identifier: 'acme' }, SECRET);
      const call = (path: string, role = 'web_user', method = 'GET') => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token(role)}` } });
      try {
        const ok = await call('/api/v1/x/hello?name=Ann');
        assert.equal(ok.status, 200);
        assert.deepEqual(await ok.json(), { greeting: 'Hello Ann from acme' });

        const invalid = await call('/api/v1/x/hello');
        assert.equal(invalid.status, 422);
        assert.equal(((await invalid.json()) as { code: string }).code, 'validation_failed');

        const rejected = (await (await call('/api/v1/x/hello?name=root')).json()) as { code: string; hint: string; context?: unknown };
        assert.equal(rejected.code, 'x_reserved');
        assert.equal(rejected.context, undefined);

        const denied = await call('/api/v1/x/hello?name=Ann', 'integration');
        assert.equal(denied.status, 403);
        assert.equal((await fetch(`${base}/api/v1/x/hello?name=Ann`)).status, 401);

        const wrongMethod = await call('/api/v1/x/hello', 'web_user', 'POST');
        assert.equal(wrongMethod.status, 405);
        const unknown = (await (await call('/api/v1/x/helo?name=Ann')).json()) as { code: string; suggestion?: string };
        assert.equal(unknown.code, 'not_found');
        assert.equal(unknown.suggestion, '/api/v1/x/hello');

        const openapi = (await (await fetch(`${base}/api/v1/openapi.json`)).json()) as { paths: Record<string, unknown> };
        assert.ok(openapi.paths['/api/v1/x/hello']);
        assert.match(await (await fetch(`${base}/api/v1/guide`)).text(), /Deployed custom endpoints[\s\S]*\/api\/v1\/x\/hello/);
        assert.match(await (await fetch(`${base}/api/v1/sdk.ts`)).text(), /defineEndpoint/);
      } finally {
        gateway.close();
      }
    });
  });
});
