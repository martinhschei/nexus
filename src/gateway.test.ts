import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway } from './gateway.js';
import { signJwt, verifyJwt } from './token.js';
import type { ModelSpec } from './models/spec.js';

const SECRET = 'test-secret-test-secret-test-secret';
const spec: ModelSpec = { name: 'customer', description: 'c', tenancy: 'tenant', fields: { name: { type: 'text', description: 'n' }, tier: { type: 'enum', values: ['free', 'pro'], description: 't' } } };

let upstream: http.Server;
let reply: { status: number; body: unknown } = { status: 200, body: [] };
let seen: { method?: string; url?: string; prefer?: string } = {};
let gateway: http.Server;
let dev: http.Server;
let base = '';
let prod: http.Server;
let prodBase = '';
let devBase = '';

const listen = (server: http.Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

before(async () => {
  upstream = http.createServer((req, res) => {
    seen = { method: req.method, url: req.url, prefer: req.headers.prefer as string };
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  const upstreamUrl = await listen(upstream);
  const make = (development: boolean) => createGateway({ postgrestUrl: upstreamUrl, jwtSecret: SECRET, development, loadSpecs: async () => [spec] });
  gateway = make(true);
  dev = make(true);
  base = await listen(gateway);
  devBase = await listen(dev);
  prod = make(false);
  prodBase = await listen(prod);
});
after(() => { for (const s of [upstream, gateway, dev, prod]) s.close(); });

const token = () => signJwt({ sub: 'u', role: 'web_user', scope_identifier: 't1' }, SECRET);
const auth = () => ({ authorization: `Bearer ${token()}` });

test('jwt: valid tokens verify, tampered and expired ones do not', () => {
  assert.equal(verifyJwt(token(), SECRET)?.role, 'web_user');
  assert.equal(verifyJwt(token() + 'x', SECRET), undefined);
  assert.equal(verifyJwt(signJwt({}, SECRET, 1, Date.now() - 5000), SECRET), undefined);
});

test('requests without a token get an unauthorized problem with a hint', async () => {
  const res = await fetch(`${base}/api/v1/data/customer`);
  const body = await res.json() as { code: string; hint: string; request_id: string };
  assert.equal(res.status, 401);
  assert.equal(body.code, 'unauthorized');
  assert.ok(body.hint && body.request_id);
});

test('dev tokens exist only in development mode', async () => {
  assert.equal((await fetch(`${prodBase}/api/v1/dev/token`)).status, 404);
  assert.equal((await fetch(`${prodBase}/api/v1/data/customer`, { headers: auth() })).status, 401);
  const ok = await (await fetch(`${devBase}/api/v1/dev/token?role=web_user&scope=acme`)).json() as { token: string };
  assert.equal(verifyJwt(ok.token, SECRET)?.scope_identifier, 'acme');
  const bad = await fetch(`${devBase}/api/v1/dev/token?role=web_usr`);
  assert.equal(((await bad.json()) as { suggestion: string }).suggestion, 'web_user');
});

test('unknown model suggests the closest name and never reaches the database', async () => {
  seen = {};
  const res = await fetch(`${base}/api/v1/data/custmer`, { headers: auth() });
  assert.equal(((await res.json()) as { suggestion: string }).suggestion, 'customer');
  assert.equal(seen.url, undefined);
});

test('writes default to returning the row; upstream errors become problems', async () => {
  reply = { status: 201, body: [{ id: 1 }] };
  const ok = await fetch(`${base}/api/v1/data/customer`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' });
  assert.equal(ok.status, 201);
  assert.equal(seen.prefer, 'return=representation');

  reply = { status: 409, body: { code: '23514', message: 'new row for relation "customer" violates check constraint "customer_tier_enum"' } };
  const bad = await fetch(`${base}/api/v1/data/customer`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' });
  const problem = await bad.json() as { code: string; errors: Array<{ field: string }> };
  assert.equal(bad.status, 422);
  assert.equal(problem.errors[0]?.field, 'tier');

  reply = { status: 400, body: { code: 'PGRST204', message: "Could not find the 'nmae' column of 'customer' in the schema cache" } };
  const unknown = await (await fetch(`${base}/api/v1/data/customer`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' })).json() as { suggestion: string };
  assert.equal(unknown.suggestion, 'name');
});

test('lists default to newest first unless the caller orders', async () => {
  reply = { status: 200, body: [] };
  await fetch(`${base}/api/v1/data/customer?select=*`, { headers: auth() });
  assert.match(seen.url ?? '', /order=created_at\.desc,id\.desc/);
  await fetch(`${base}/api/v1/data/customer?order=name.asc`, { headers: auth() });
  assert.equal(seen.url?.includes('created_at'), false);
});

test('a GET that carries a body (some clients send one) is not a server error', async () => {
  reply = { status: 200, body: [] };
  const status = await new Promise<number>((resolve, reject) => {
    const r = http.request(`${base}/api/v1/data/customer`, { method: 'GET', headers: { ...auth(), 'content-type': 'application/json', 'content-length': '2' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    r.on('error', reject);
    r.end('{}');
  });
  assert.equal(status, 200);
});

test('models endpoint describes models with their endpoints', async () => {
  const list = await (await fetch(`${base}/api/v1/models`, { headers: auth() })).json() as Array<{ name: string; endpoints: unknown[] }>;
  assert.equal(list[0]?.name, 'customer');
  assert.ok(list[0]?.endpoints.length);
});

test('try forwards with rollback and reports success or the problem without storing anything', async () => {
  const post = (payload: unknown) => fetch(`${base}/api/v1/try`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(payload) }).then((r) => r.json() as Promise<{ rolled_back: boolean; would_succeed: boolean; result?: unknown; problem?: { errors: Array<{ field: string }> } }>);
  reply = { status: 201, body: [{ id: 1 }] };
  const ok = await post({ method: 'POST', model: 'customer', body: { name: 'A' } });
  assert.ok(ok.rolled_back && ok.would_succeed && ok.result);
  assert.match(seen.prefer ?? '', /tx=rollback/);

  reply = { status: 409, body: { code: '23514', message: 'new row for relation "customer" violates check constraint "customer_tier_enum"' } };
  const bad = await post({ method: 'POST', model: 'customer', body: { tier: 'x' } });
  assert.equal(bad.would_succeed, false);
  assert.equal(bad.problem?.errors[0]?.field, 'tier');

  assert.equal((await fetch(`${base}/api/v1/try`, { method: 'POST', body: '{}' })).status, 401);
});

test('failures say what, where and in which context', async () => {
  reply = { status: 409, body: { code: '23514', message: 'new row for relation "customer" violates check constraint "customer_tier_enum"' } };
  const res = await fetch(`${base}/api/v1/data/customer?x=1`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A', tier: 'gold' }) });
  const p = await res.json() as { location: Record<string, string>; context: { request: { method: string; body: { tier: string } }; as: { role: string; scope: string }; actual: string; expected: string[]; field_spec: { type: string } } };
  assert.deepEqual({ model: p.location.model, field: p.location.field, rule: p.location.rule }, { model: 'customer', field: 'tier', rule: 'enum' });
  assert.equal(p.context.request.method, 'POST');
  assert.equal(p.context.request.body.tier, 'gold');
  assert.deepEqual(p.context.as, { role: 'web_user', scope: 't1' });
  assert.equal(p.context.actual, 'gold');
  assert.deepEqual(p.context.expected, ['free', 'pro']);
  assert.equal(p.context.field_spec.type, 'enum');
});

test('PATCH and DELETE without a filter are rejected before reaching the database', async () => {
  reply = { status: 200, body: [] };
  seen.url = undefined;
  for (const method of ['PATCH', 'DELETE']) {
    const res = await fetch(`${base}/api/v1/data/customer`, { method, headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 422);
    assert.match(((await res.json()) as { hint: string }).hint, /filter/);
  }
  assert.equal(seen.url, undefined);
  const ok = await fetch(`${base}/api/v1/data/customer?id=eq.1`, { method: 'PATCH', headers: { ...auth(), 'content-type': 'application/json' }, body: '{}' });
  assert.equal(ok.status, 200);
});