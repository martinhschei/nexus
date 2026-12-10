import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokeEndpoint, prepareExtension, tryExtension } from './extensions.js';
import { applyModels, checkModels } from './admin.js';
import { createOutbound, isPrivateAddress } from './outbound.js';
import { decryptSecret, encryptSecret, secretsKey, setSecret, readSecret, listSecrets } from './secrets.js';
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

const source = (fetchHosts = "['api.example.com']") => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint({
  route: '/rate', method: 'GET', role: 'web_user', summary: 'Looks up a rate', fetch: ${fetchHosts}, secrets: ['RATE_KEY'],
  async handler(ctx) {
    const key = await ctx.secret('RATE_KEY');
    const r = await ctx.fetch('https://api.example.com/rate?cur=EUR', { headers: { authorization: 'Bearer ' + key } });
    if (!r.ok) throw ctx.fail('x_upstream', 'The rate service said ' + r.status);
    return { rate: r.json().rate, auth: key };
  }
});
`;

describe('ctx.fetch and ctx.secret', () => {
  it('try answers from mocks and uses a placeholder secret', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/rate.ts', source: source(), fetchMocks: [{ host: 'api.example.com', body: { rate: 1.1 } }] });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.result, { rate: 1.1, auth: 'test-secret-rate_key' });
  });

  it('try never reaches the network: an unmocked call says how to mock it', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/rate.ts', source: source() });
    assert.equal(r.ok, false);
    assert.equal(r.problems[0]?.code, 'fetch_not_mocked');
    assert.match(r.problems[0]?.hint ?? '', /fetch_mocks/);
  });

  it('a host that was not declared is refused with the line to add', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/rate.ts', source: source("['other.example.com']"), fetchMocks: [{ host: 'api.example.com', body: {} }] });
    assert.equal(r.problems[0]?.code, 'permission_denied');
    assert.match(r.problems[0]?.hint ?? '', /fetch: \['api.example.com'\]/);
  });

  it('upstream errors can be turned into endpoint failures', async () => {
    const r = await tryExtension({ runnerUrl, file: 'extensions/rate.ts', source: source(), fetchMocks: [{ host: 'api.example.com', status: 503, body: {} }] });
    assert.equal(r.problems[0]?.code, 'x_upstream');
  });

  it('live calls need an approved host and a stored secret, and send the real secret', async () => {
    const { prepared, declaration } = await prepareExtension(runnerUrl, source(), 'extensions/rate.ts');
    assert.ok(prepared && declaration);
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const live = (approved: string[], secret?: string) => invokeEndpoint({
      runnerUrl, file: 'extensions/rate.ts', bundle: prepared.bundle, declaration, input: {}, caller: { sub: 'u', role: 'web_user', scope: 'acme', tenantId: 't1' },
      outbound: {
        mode: 'live', approved, readSecret: async () => secret,
        transport: async (url, init) => { seen.push({ url: url.href, headers: init.headers }); return { status: 200, ok: true, headers: {}, body: '{"rate":2}' }; }
      }
    });
    assert.equal((await live([], 's3cret')).problems[0]?.code, 'fetch_host_unapproved');
    assert.equal((await live(['api.example.com'])).problems[0]?.code, 'secret_not_set');
    const ok = await live(['api.example.com'], 's3cret');
    assert.deepEqual(ok.result, { rate: 2, auth: 's3cret' });
    assert.equal(seen[0]?.headers.authorization, 'Bearer s3cret');
  });
});

describe('outbound rules', () => {
  const call = (o: Partial<Parameters<typeof createOutbound>[0]> = {}) => createOutbound({ declared: ['api.example.com', '*.cdn.example.com'], approved: ['api.example.com', '*.cdn.example.com'], secrets: [], mode: 'live', transport: async () => ({ status: 200, ok: true, headers: {}, body: 'x' }), ...o });

  it('allows exact and wildcard hosts, only https on the default port, no IPs or credentials', async () => {
    const f = call();
    assert.equal((await f({ kind: 'fetch', url: 'https://api.example.com/a' })).ok, true);
    assert.equal((await f({ kind: 'fetch', url: 'https://img.cdn.example.com/a' })).ok, true);
    assert.equal((await f({ kind: 'fetch', url: 'https://cdn.example.com/a' })).ok, false);
    for (const url of ['http://api.example.com/', 'https://api.example.com:8443/', 'https://u:p@api.example.com/']) {
      const r = await f({ kind: 'fetch', url });
      assert.equal(r.ok, false, url);
    }
    assert.equal((await call({ declared: ['10.0.0.1'], approved: ['10.0.0.1'] })({ kind: 'fetch', url: 'https://10.0.0.1/' })).ok, false);
  });

  it('limits calls per request', async () => {
    const f = call();
    for (let i = 0; i < 5; i++) assert.equal((await f({ kind: 'fetch', url: 'https://api.example.com/' })).ok, true);
    const sixth = await f({ kind: 'fetch', url: 'https://api.example.com/' });
    assert.equal(sixth.ok === false && sixth.error.code, 'limit_exceeded');
  });

  it('classifies private addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.equal(isPrivateAddress(a), true, a);
    for (const a of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPrivateAddress(a), false, a);
  });
});

describe('secret storage', () => {
  it('encrypts per name, never stores plaintext, and is listed by name only', async () => {
    const key = secretsKey({ JWT_SECRET: 'x'.repeat(32) });
    const blob = encryptSecret(key, 'A_KEY', 'hunter2');
    assert.ok(!blob.toString('utf8').includes('hunter2'));
    assert.equal(decryptSecret(key, 'A_KEY', blob), 'hunter2');
    assert.throws(() => decryptSecret(key, 'B_KEY', blob), 'bound to its name');
    await withScratch([], async ({ client }) => {
      const tenant = (await client.query(`INSERT INTO core.tenants (provider, external_key) VALUES ('dev', 'acme') RETURNING id`)).rows[0].id as string;
      await setSecret(client, key, tenant, 'A_KEY', 'hunter2');
      await setSecret(client, key, tenant, 'A_KEY', 'hunter3');
      assert.equal(await readSecret(client, key, tenant, 'A_KEY'), 'hunter3');
      assert.deepEqual((await listSecrets(client, tenant)).map((s) => s.name), ['A_KEY']);
      const raw = (await client.query('SELECT ciphertext FROM core.secrets')).rows[0].ciphertext as Buffer;
      assert.ok(!raw.toString('utf8').includes('hunter3'));
    });
  });
});

describe('approving hosts', () => {
  it('apply is refused until a human accepts the host, then it is stored and shown in the plan', async () => {
    await withScratch([], async ({ client }) => {
      const submission = { models: [], extensions: { 'extensions/rate.ts': source() } };
      const refused = await applyModels(client, submission, 'admin:test', [], runnerUrl);
      assert.equal(refused.ok, false);
      assert.equal(refused.problems[0]?.code, 'fetch_host_unapproved');
      assert.match(refused.problems[0]?.hint ?? '', /fetch:api\.example\.com/);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM core.extensions')).rows[0].n, 0);

      const checked = await checkModels(client, submission, ['fetch:api.example.com'], runnerUrl);
      assert.ok(checked.ok, JSON.stringify(checked.problems));
      const endpoint = checked.endpoints.find((e) => e.path.endsWith('/rate')) as { fetch?: string[]; fetch_approved?: boolean } | undefined;
      assert.deepEqual(endpoint?.fetch, ['api.example.com']);

      const applied = await applyModels(client, submission, 'admin:test', ['fetch:api.example.com'], runnerUrl);
      assert.ok(applied.ok, JSON.stringify(applied.problems));
      assert.deepEqual((await client.query('SELECT approved_fetch FROM core.extensions')).rows[0].approved_fetch, ['api.example.com']);

      // Approval is remembered; re-applying the same code needs no accept, a new host does.
      assert.ok((await applyModels(client, submission, 'admin:test', [], runnerUrl)).ok);
      const wider = { models: [], extensions: { 'extensions/rate.ts': source("['api.example.com', 'evil.example.org']") } };
      const widened = await applyModels(client, wider, 'admin:test', [], runnerUrl);
      assert.equal(widened.ok, false);
      assert.match(widened.problems[0]?.detail ?? '', /evil\.example\.org/);
      assert.doesNotMatch(widened.problems[0]?.detail ?? '', /api\.example\.com/);
    });
  });

  it('a saved test uses the step mocks and passes without any approval', async () => {
    await withScratch([], async ({ client }) => {
      const tests = [{ name: 'rate', steps: [{ method: 'GET', endpoint: '/rate', fetch_mocks: [{ host: 'api.example.com', body: { rate: 3 } }], expect: { ok: true, body: { rate: 3 } } }] }];
      const r = await checkModels(client, { models: [], extensions: { 'extensions/rate.ts': source() }, tests }, ['fetch:api.example.com'], runnerUrl);
      assert.ok(r.ok, JSON.stringify(r.problems));
    });
  });
});
