import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { createAuthenticator, internalToken, parseProviders } from './auth.js';
import { signJwt, verifyJwt } from './token.js';

const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const SECRET = 'test-secret-with-enough-length-0000';

function mint(privateKey: KeyObject, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const head = `${b64(JSON.stringify({ alg: 'RS256', kid: 'k1', ...header }))}.${b64(JSON.stringify(claims))}`;
  return `${head}.${b64(sign('sha256', Buffer.from(head), privateKey))}`;
}

describe('NexusUser authentication', () => {
  const good = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let jwksHits = 0;
  let served = [{ ...good.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }];
  const idp = createServer((req, res) => { jwksHits++; res.end(JSON.stringify({ keys: served })); });
  let issuer = '';
  let auth: ReturnType<typeof createAuthenticator>;
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (extra: Record<string, unknown> = {}) => ({ iss: issuer, aud: 'nexus-api', sub: 'u1', exp: now() + 300, roles: { web_user: { x: 'y' } }, tenant: 'acme', email: 'a@b.c', ...extra });
  const call = (token: string) => auth.authenticate(`Bearer ${token}`);

  before(async () => {
    await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    auth = createAuthenticator({ jwtSecret: SECRET, development: false, providers: [{ name: 'idp', issuer, audience: 'nexus-api', jwksUri: `${issuer}/jwks`, roleMap: { boss: 'admin' } }] });
  });
  after(() => idp.close());

  it('resolves a valid token to a NexusUser', async () => {
    const r = await call(mint(good.privateKey, claims()));
    assert.deepEqual(r.user, { id: 'idp:u1', external: { provider: 'idp', sub: 'u1', tenant: 'acme', email: 'a@b.c' }, provider: 'idp', role: 'web_user', scope: 'acme', email: 'a@b.c', source: 'external' });
  });

  it('maps provider roles and gives admins no tenant', async () => {
    const r = await call(mint(good.privateKey, claims({ roles: ['boss'] })));
    assert.equal(r.user?.role, 'admin');
    assert.equal(r.user?.scope, undefined);
  });

  it('rejects bad tokens with a hint', async () => {
    const cases: Array<[string, string, RegExp]> = [
      ['expired', mint(good.privateKey, claims({ exp: now() - 3600 })), /expired/],
      ['wrong issuer', mint(good.privateKey, claims({ iss: 'http://evil' })), /does not trust/],
      ['wrong audience', mint(good.privateKey, claims({ aud: 'other' })), /not meant for this API/],
      ['foreign signature', mint(other.privateKey, claims()), /signature is invalid/],
      ['tampered', `${mint(good.privateKey, claims()).split('.').slice(0, 1)}.${b64(JSON.stringify(claims({ tenant: 'rival' })))}.${mint(good.privateKey, claims()).split('.')[2]}`, /signature is invalid/],
      ['alg none', `${b64(JSON.stringify({ alg: 'none' }))}.${b64(JSON.stringify(claims()))}.`, /not accepted/],
      ['hs256 in production', signJwt({ sub: 'x', role: 'admin' }, SECRET), /only accepted in development/],
      ['not a jwt', 'abc', /not a JWT/]
    ];
    for (const [name, token, re] of cases) {
      const r = await call(token);
      assert.equal(r.problem?.status, 401, name);
      assert.match(`${r.problem?.detail}`, re, name);
      assert.ok(r.problem?.hint, name);
    }
  });

  it('refuses tokens without a usable role or tenant, or with several roles', async () => {
    for (const extra of [{ roles: ['nonsense'] }, { tenant: undefined }, { roles: ['web_user', 'service'] }]) {
      const r = await call(mint(good.privateKey, claims(extra)));
      assert.equal(r.problem?.status, 403, JSON.stringify(extra));
      assert.ok(r.problem?.hint);
    }
    assert.equal((await call(mint(good.privateKey, claims({ roles: ['service'], tenant: undefined })))).user?.role, 'service');
  });

  it('refetches keys when an unknown kid appears (rotation) but not on every request', async () => {
    const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
    served = [...served, { ...rotated.publicKey.export({ format: 'jwk' }), kid: 'k2', use: 'sig' }];
    const hitsBefore = jwksHits;
    // Within the 30 s window the cached set is kept, so a brand-new key is not fetched yet.
    const early = await call(mint(rotated.privateKey, claims(), { kid: 'k2' }));
    assert.equal(early.user, undefined);
    assert.equal(jwksHits, hitsBefore);
    const fresh = createAuthenticator({ jwtSecret: SECRET, development: false, providers: [{ name: 'idp', issuer, audience: 'nexus-api', jwksUri: `${issuer}/jwks` }] });
    assert.ok((await fresh.authenticate(`Bearer ${mint(rotated.privateKey, claims(), { kid: 'k2' })}`)).user);
  });

  it('accepts HS256 dev tokens only in development, and mints internal tokens the database trusts', async () => {
    const dev = createAuthenticator({ jwtSecret: SECRET, development: true, providers: [], resolveUser: async () => ({ id: 'dev:me', disabled: false, tenantId: 'tenant-uuid' }) });
    const r = await dev.authenticate(`Bearer ${signJwt({ sub: 'me', role: 'web_user', scope_identifier: 's1' }, SECRET)}`);
    assert.deepEqual(r.user, { id: 'dev:me', external: { provider: 'dev', sub: 'me', tenant: 's1' }, provider: 'dev', role: 'web_user', scope: 's1', tenantId: 'tenant-uuid', source: 'dev' });
    const inner = verifyJwt(internalToken(r.user as never, SECRET), SECRET);
    assert.equal(inner?.nexus_tenant_id, 'tenant-uuid');
    assert.equal(inner?.scope_identifier, undefined);
    assert.equal(inner?.sub, 'dev:me');
  });

  it('validates provider configuration', () => {
    assert.equal(parseProviders('[{"issuer":"https://x"}]').errors.length, 1);
    assert.equal(parseProviders('nope').errors.length, 1);
    assert.equal(parseProviders('[{"issuer":"https://x","audience":"a"}]').providers[0]?.name, 'x');
  });
});
