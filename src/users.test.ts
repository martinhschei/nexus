import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { withScratch } from './scratch.js';
import { createUserResolver } from './users.js';
import { createAuthenticator } from './auth.js';
import { signJwt } from './token.js';

const SECRET = 'test-secret-with-enough-length-0000';

describe('Nexus users', () => {
  it('maps (provider, sub) to a stable Nexus id and enforces disabling', async () => {
    await withScratch([], async ({ client }) => {
      const query = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows;
      let clock = 1_000_000;
      const resolve = createUserResolver(query, () => clock);

      const first = await resolve({ provider: 'idp', sub: 'abc', email: 'a@b.c' });
      assert.match(first.id, /^[0-9a-f-]{36}$/);

      // Concurrent first sight of a new user yields exactly one row.
      const [x, y] = await Promise.all([createUserResolver(query)({ provider: 'idp', sub: 'new' }), createUserResolver(query)({ provider: 'idp', sub: 'new' })]);
      assert.equal(x.id, y.id);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM core.users WHERE sub = 'new'")).rows[0].n, 1);

      // Same person with a new email keeps the id; the same sub at another provider is a different user.
      clock += 120_000;
      assert.equal((await resolve({ provider: 'idp', sub: 'abc', email: 'new@b.c' })).id, first.id);
      assert.equal((await client.query('SELECT email FROM core.users WHERE id = $1', [first.id])).rows[0].email, 'new@b.c');
      assert.notEqual((await resolve({ provider: 'other', sub: 'abc' })).id, first.id);

      // Disabling takes effect once the short cache expires.
      await client.query('UPDATE core.users SET disabled_at = now() WHERE id = $1', [first.id]);
      clock += 20_000;
      assert.equal((await resolve({ provider: 'idp', sub: 'abc' })).disabled, true);

      // A user belongs to one tenant: a second tenant claim is flagged, a disabled tenant blocks, tenants are shared.
      const a1 = await resolve({ provider: 'idp', sub: 'tu', tenant: 'acme' });
      const a2 = await resolve({ provider: 'idp', sub: 'tv', tenant: 'acme' });
      assert.ok(a1.tenantId && a1.tenantId === a2.tenantId);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM core.tenants')).rows[0].n, 1);
      clock += 120_000;
      assert.equal((await resolve({ provider: 'idp', sub: 'tu', tenant: 'rival' })).tenantMismatch, true);
      await client.query("UPDATE core.tenants SET disabled_at = now() WHERE external_key = 'acme'");
      clock += 20_000;
      assert.equal((await resolve({ provider: 'idp', sub: 'tv', tenant: 'acme' })).tenantDisabled, true);

      const auth = createAuthenticator({ jwtSecret: SECRET, development: true, providers: [], resolveUser: resolve });
      const token = `Bearer ${signJwt({ sub: 'dev-1', role: 'web_user', scope_identifier: 's' }, SECRET)}`;
      const dev = await auth.authenticate(token);
      assert.match(dev.user?.id ?? '', /^[0-9a-f-]{36}$/);
      assert.deepEqual(dev.user?.external, { provider: 'dev', sub: 'dev-1', tenant: 's' });
      // The same dev sub in another tenant is a separate user; nobody is moved between tenants.
      const moved = await auth.authenticate(`Bearer ${signJwt({ sub: 'dev-1', role: 'web_user', scope_identifier: 's2' }, SECRET)}`);
      assert.notEqual(moved.user?.id, dev.user?.id);
      assert.notEqual(moved.user?.tenantId, dev.user?.tenantId);
      await client.query("UPDATE core.users SET disabled_at = now() WHERE provider = 'dev' AND sub = 'dev-1'");
      clock += 20_000;
      assert.equal((await auth.authenticate(token)).problem?.status, 403);
    });
  });
});
