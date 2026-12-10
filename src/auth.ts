import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { problem, type Problem } from './problem.js';
import { signJwt, verifyJwt } from './token.js';

// Who is calling. Every request resolves to exactly one NexusUser; nothing else in Nexus looks at raw token claims.
// Tokens come from the customer's identity provider (signature check only: Nexus does not run logins). Dev tokens
// (HS256, development mode only) resolve to the same shape. The gateway then mints a short-lived internal token from
// the NexusUser for PostgREST and the modeler, so they never see provider tokens.
export type NexusRole = 'web_user' | 'integration' | 'service' | 'admin';
export const NEXUS_ROLES: NexusRole[] = ['web_user', 'integration', 'service', 'admin'];

export interface NexusUser {
  id: string;            // Nexus-owned user id (core.users.id); the only id used inside Nexus
  external: ExternalIdentity;   // who the provider says this is; never stored outside core.users
  provider: string;
  role: NexusRole;
  scope?: string;        // the tenant as the provider names it (external key); absent for service and admin
  tenantId?: string;     // Nexus-owned tenant id (core.tenants.id)
  email?: string;
  name?: string;
  source: 'external' | 'dev';
}

export interface ExternalIdentity { provider: string; sub: string; email?: string; name?: string; tenant?: string }
export interface ResolvedUser { id: string; disabled: boolean; tenantId?: string; tenantDisabled?: boolean; tenantMismatch?: boolean }
export type UserResolver = (identity: ExternalIdentity) => Promise<ResolvedUser>;

export interface AuthProvider {
  name: string;
  issuer: string;
  audience: string;
  jwksUri?: string;      // default: discovered from <issuer>/.well-known/openid-configuration
  roleClaim?: string;    // default "roles"; a string, a list of strings, or an object whose keys are role names
  roleMap?: Record<string, NexusRole>;   // provider role name -> Nexus role (names equal to a Nexus role map to themselves)
  scopeClaim?: string;   // default "tenant"
}

// Without a resolver (unit tests) the id falls back to "<provider>:<sub>"; the gateway always supplies one.
export interface AuthOptions { jwtSecret: string; development: boolean; providers: AuthProvider[]; resolveUser?: UserResolver }
export type AuthResult = { user: NexusUser; problem?: undefined } | { user?: undefined; problem: Problem };

const ALGS: Record<string, { hash: string; ieee?: boolean }> = { RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, ES256: { hash: 'sha256', ieee: true }, ES384: { hash: 'sha384', ieee: true } };
const SKEW_MS = 30_000;

export function parseProviders(raw: string | undefined): { providers: AuthProvider[]; errors: string[] } {
  if (!raw?.trim()) return { providers: [], errors: [] };
  const errors: string[] = [];
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return { providers: [], errors: ['AUTH_PROVIDERS is not valid JSON'] }; }
  if (!Array.isArray(list)) return { providers: [], errors: ['AUTH_PROVIDERS must be a JSON array'] };
  const providers: AuthProvider[] = [];
  list.forEach((p: Partial<AuthProvider>, i) => {
    if (typeof p?.issuer !== 'string' || !p.issuer) errors.push(`AUTH_PROVIDERS[${i}].issuer is required`);
    else if (typeof p.audience !== 'string' || !p.audience) errors.push(`AUTH_PROVIDERS[${i}].audience is required (tokens for other apps must be refused)`);
    else {
      for (const [role, target] of Object.entries(p.roleMap ?? {})) if (!NEXUS_ROLES.includes(target)) errors.push(`AUTH_PROVIDERS[${i}].roleMap["${role}"] must be one of ${NEXUS_ROLES.join(', ')}`);
      providers.push({ ...p, name: p.name ?? new URL(p.issuer).hostname } as AuthProvider);
    }
  });
  return { providers, errors };
}

const reject = (detail: string, hint: string): AuthResult => ({ problem: problem('unauthorized', detail, hint) });
const forbid = (detail: string, hint: string): AuthResult => ({ problem: problem('permission_denied', detail, hint) });

interface Parsed { header: { alg?: string; kid?: string }; claims: Record<string, unknown>; signed: string; signature: Buffer }
type KeySet = { at: number; keys: Map<string, KeyObject>; only?: KeyObject };

export function createAuthenticator(options: AuthOptions) {
  const keyCache = new Map<string, KeySet>();

  async function jwksUriOf(p: AuthProvider): Promise<string> {
    if (p.jwksUri) return p.jwksUri;
    const res = await fetch(`${p.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
    const uri = ((await res.json()) as { jwks_uri?: string }).jwks_uri;
    if (!uri) throw new Error('the issuer publishes no jwks_uri');
    return uri;
  }

  async function loadKeys(p: AuthProvider): Promise<KeySet> {
    const res = await fetch(await jwksUriOf(p), { signal: AbortSignal.timeout(5000) });
    const jwks = (await res.json()) as { keys?: Array<JsonWebKey & { kid?: string; use?: string }> };
    const keys = new Map<string, KeyObject>();
    for (const jwk of jwks.keys ?? []) {
      if (jwk.use && jwk.use !== 'sig') continue;
      try { keys.set(jwk.kid ?? '', createPublicKey({ key: jwk as import('node:crypto').JsonWebKey, format: 'jwk' })); } catch { /* skip keys we cannot use */ }
    }
    const set: KeySet = { at: Date.now(), keys, ...(keys.size === 1 ? { only: [...keys.values()][0] as KeyObject } : {}) };
    keyCache.set(p.issuer, set);
    return set;
  }

  // Cached for 10 minutes; an unknown key id triggers one refresh at most every 30 s (key rotation without a restart).
  async function keyFor(p: AuthProvider, kid: string | undefined): Promise<KeyObject | undefined> {
    let set = keyCache.get(p.issuer);
    const pick = (s: KeySet) => (kid ? s.keys.get(kid) : s.only);
    if (!set || Date.now() - set.at > 600_000) set = await loadKeys(p);
    else if (!pick(set) && Date.now() - set.at > 30_000) set = await loadKeys(p);
    return pick(set);
  }

  // Both token kinds end here: map the external identity to the Nexus user and refuse disabled users.
  async function toUser(identity: ExternalIdentity, role: NexusRole, scope: string | undefined, source: NexusUser['source']): Promise<AuthResult> {
    const resolved = options.resolveUser ? await options.resolveUser(identity) : { id: `${identity.provider}:${identity.sub}`, disabled: false };
    if (resolved.disabled) return forbid('This user has been disabled', 'Ask an administrator to re-enable the account');
    if (resolved.tenantDisabled) return forbid('This tenant has been disabled', 'Ask an administrator to re-enable the tenant');
    if (resolved.tenantMismatch) return forbid('This user belongs to a different tenant than the token claims', 'A user belongs to one tenant; check the tenant claim your identity provider puts in the token. In development, this `sub` was already used with another `scope`: use a new unique `sub` (e.g. a random suffix) for each tenant you test with');
    return { user: { id: resolved.id, external: identity, provider: identity.provider, role, source, ...(scope ? { scope } : {}), ...(resolved.tenantId ? { tenantId: resolved.tenantId } : {}), ...(identity.email ? { email: identity.email } : {}), ...(identity.name ? { name: identity.name } : {}) } };
  }

  async function external({ header, claims, signed, signature }: Parsed): Promise<AuthResult> {
    const iss = String(claims.iss ?? '');
    const p = options.providers.find((x) => x.issuer === iss);
    if (!p) return reject(`The token was issued by "${iss || 'unknown'}", which Nexus does not trust`, options.providers.length ? `Trusted issuers: ${options.providers.map((x) => x.issuer).join(', ')}` : 'No identity provider is configured: set AUTH_PROVIDERS on the gateway');
    const alg = ALGS[String(header.alg)];
    if (!alg) return reject(`Signature algorithm "${String(header.alg)}" is not accepted`, `Have the provider sign with one of: ${Object.keys(ALGS).join(', ')}`);

    let key: KeyObject | undefined;
    try { key = await keyFor(p, header.kid); } catch (error) {
      return { problem: { ...problem('database_unavailable', `Could not fetch the signing keys of ${p.name}: ${(error as Error).message}`, 'Retry shortly; if it persists check the provider URL (AUTH_PROVIDERS issuer / jwksUri)'), status: 503 } };
    }
    if (!key) return reject(`No signing key "${header.kid ?? '(none)'}" at ${p.name}`, 'The token was signed with a key the provider does not publish; get a fresh token');
    if (!verify(alg.hash, Buffer.from(signed), alg.ieee ? { key, dsaEncoding: 'ieee-p1363' } : key, signature)) return reject('The token signature is invalid', 'Get a fresh token from your identity provider');

    const now = Date.now();
    if (typeof claims.exp !== 'number' || claims.exp * 1000 + SKEW_MS <= now) return reject('The token has expired', 'Get a fresh token from your identity provider');
    if (typeof claims.nbf === 'number' && claims.nbf * 1000 - SKEW_MS > now) return reject('The token is not valid yet', 'Check the clocks of the provider and of Nexus');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(p.audience)) return reject(`The token is not meant for this API (audience ${JSON.stringify(claims.aud ?? null)})`, `Request a token with audience "${p.audience}"`);
    if (typeof claims.sub !== 'string' || !claims.sub) return reject('The token has no "sub" claim', 'Use a provider token that identifies a user or client');

    const roleClaim = p.roleClaim ?? 'roles';
    const raw = claims[roleClaim];
    const names = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((r): r is string => typeof r === 'string') : raw && typeof raw === 'object' ? Object.keys(raw) : [];
    const roles = [...new Set(names.map((n) => p.roleMap?.[n] ?? (NEXUS_ROLES.includes(n as NexusRole) ? (n as NexusRole) : undefined)).filter((r): r is NexusRole => !!r))];
    if (!roles.length) return forbid(`The token has no Nexus role in claim "${roleClaim}" (found: ${names.join(', ') || 'nothing'})`, `Give the user one of ${NEXUS_ROLES.join(', ')} in "${roleClaim}", or map your role names with roleMap in AUTH_PROVIDERS`);
    if (roles.length > 1) return forbid(`The token carries several Nexus roles (${roles.join(', ')})`, 'Issue tokens with exactly one Nexus role so it is clear what the caller may do');
    const role = roles[0] as NexusRole;

    const scopeClaim = p.scopeClaim ?? 'tenant';
    const scope = claims[scopeClaim];
    const tenanted = role === 'web_user' || role === 'integration';
    if (tenanted && (typeof scope !== 'string' || !scope)) return forbid(`The token has no tenant in claim "${scopeClaim}"`, `Add the customer's tenant id as "${scopeClaim}" to the token, or set scopeClaim in AUTH_PROVIDERS`);
    return toUser({ provider: p.name, sub: claims.sub, ...(tenanted ? { tenant: scope as string } : {}), ...(typeof claims.email === 'string' ? { email: claims.email } : {}), ...(typeof claims.name === 'string' ? { name: claims.name } : {}) }, role, tenanted ? (scope as string) : undefined, 'external');
  }

  async function authenticate(header: string | undefined): Promise<AuthResult> {
    if (!header?.startsWith('Bearer ')) return reject('Missing bearer token', `Send "Authorization: Bearer <token>"${options.development ? '; in development get one from GET /api/v1/dev/token' : ''}`);
    const token = header.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 3) return reject('The bearer token is not a JWT', 'Send the access token (three dot-separated parts), not an opaque token');
    let parsed: Parsed;
    try {
      parsed = { header: JSON.parse(Buffer.from(parts[0] as string, 'base64url').toString()), claims: JSON.parse(Buffer.from(parts[1] as string, 'base64url').toString()), signed: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2] as string, 'base64url') };
    } catch { return reject('The bearer token is malformed', 'Send an unmodified access token'); }

    if (parsed.header.alg === 'HS256') {
      if (!options.development) return reject('HS256 tokens are only accepted in development', 'Use a token from your identity provider (RS256 or ES256)');
      const claims = verifyJwt(token, options.jwtSecret);
      if (!claims || !NEXUS_ROLES.includes(claims.role as NexusRole)) return reject('The development token is invalid or expired', 'Get a new one from GET /api/v1/dev/token');
      const scope = typeof claims.scope_identifier === 'string' ? claims.scope_identifier : undefined;
      return toUser({ provider: 'dev', sub: String(claims.sub ?? 'dev-user'), ...(scope ? { tenant: scope } : {}) }, claims.role as NexusRole, scope, 'dev');
    }
    return external(parsed);
  }

  return { authenticate };
}

// What PostgREST and the modeler trust: HS256, one minute, carrying only what the database needs.
export function internalToken(user: NexusUser, secret: string, context: { requestId?: string; source?: string } = {}): string {
  return signJwt({ sub: user.id, role: user.role, ...(user.tenantId ? { nexus_tenant_id: user.tenantId } : {}), ...(user.email ? { email: user.email } : {}), ...(context.requestId ? { request_id: context.requestId } : {}), ...(context.source ? { source: context.source } : {}) }, secret, 60);
}
