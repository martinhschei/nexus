import type { ExternalIdentity, ResolvedUser, UserResolver } from './auth.js';

type Query = (sql: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>;

const COLUMNS = `u.id, u.disabled_at IS NOT NULL AS disabled, u.tenant_id`;

// Writes the tenant (if the token names one) and the user in one statement. A user belongs to one tenant: the first
// one seen is kept, and a token naming another tenant is flagged as a mismatch. A development token naming another
// tenant becomes a separate user (sub@tenant), so one dev sub can be tried in several tenants without moving users
// that rows already reference.
const UPSERT = `
WITH t AS (
  INSERT INTO core.tenants (provider, external_key) SELECT $1::text, $5::text WHERE $5::text IS NOT NULL
  ON CONFLICT (provider, external_key) DO UPDATE SET external_key = EXCLUDED.external_key
  RETURNING id, disabled_at
), u AS (
  INSERT INTO core.users (provider, sub, email, name, tenant_id) VALUES ($1, $2, $3, $4, (SELECT id FROM t))
  ON CONFLICT (provider, sub) DO UPDATE SET last_seen_at = now(),
    email = COALESCE(EXCLUDED.email, core.users.email), name = COALESCE(EXCLUDED.name, core.users.name),
    tenant_id = COALESCE(core.users.tenant_id, EXCLUDED.tenant_id)
  RETURNING id, disabled_at, tenant_id
)
SELECT u.id, u.disabled_at IS NOT NULL AS disabled, u.tenant_id,
  (SELECT id FROM t) AS claimed_tenant_id, COALESCE((SELECT disabled_at IS NOT NULL FROM t), false) AS tenant_disabled FROM u`;

const LOOKUP = `
SELECT ${COLUMNS}, t.id AS claimed_tenant_id, COALESCE(t.disabled_at IS NOT NULL, false) AS tenant_disabled
FROM core.users u LEFT JOIN core.tenants t ON t.provider = $1 AND t.external_key = $3
WHERE u.provider = $1 AND u.sub = $2`;

// Maps (provider, sub) to the Nexus user id, creating user and tenant on first sight. Lookups are cached briefly;
// profile and last_seen are refreshed at most once a minute so a request is normally a cache hit with no write.
export function createUserResolver(query: Query, now: () => number = Date.now): UserResolver {
  const cache = new Map<string, { at: number; touched: number; user: ResolvedUser; profile: string }>();
  const TTL = 15_000;
  const TOUCH = 60_000;

  return async (identity: ExternalIdentity): Promise<ResolvedUser> => {
    const key = `${identity.provider}\u0000${identity.sub}\u0000${identity.tenant ?? ''}`;
    const profile = `${identity.email ?? ''}\u0000${identity.name ?? ''}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < TTL && hit.profile === profile) return hit.user;

    const stale = !hit || now() - hit.touched >= TOUCH || hit.profile !== profile;
    const rows = stale
      ? await query(UPSERT, [identity.provider, identity.sub, identity.email ?? null, identity.name ?? null, identity.tenant ?? null])
      : await query(LOOKUP, [identity.provider, identity.sub, identity.tenant ?? null]);
    let row = rows[0] as { id: string; disabled: boolean; tenant_id: string | null; claimed_tenant_id: string | null; tenant_disabled: boolean };
    if (identity.provider === 'dev' && identity.tenant && row.claimed_tenant_id && row.tenant_id && row.claimed_tenant_id !== row.tenant_id) {
      row = (await query(UPSERT, [identity.provider, `@`, identity.email ?? null, identity.name ?? null, identity.tenant]))[0] as typeof row;
    }
    const user: ResolvedUser = {
      id: row.id, disabled: row.disabled,
      ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
      ...(row.tenant_disabled ? { tenantDisabled: true } : {}),
      ...(row.claimed_tenant_id && row.tenant_id && row.claimed_tenant_id !== row.tenant_id ? { tenantMismatch: true } : {})
    };
    cache.set(key, { at: now(), touched: stale ? now() : (hit as { touched: number }).touched, user, profile });
    return user;
  };
}
