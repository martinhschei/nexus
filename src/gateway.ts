import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkSecrets } from './config.js';
import { connectionConfig, withClient } from './db.js';
import { CATALOG, didYouMean, problem, type Problem, type ProblemCode } from './problem.js';
import type { ModelSpec } from './models/spec.js';
import { normalize } from './models/spec.js';
import { endpointsFor } from './models/plan.js';
import { buildClient, buildGuide, buildOpenApi } from './agent-surface.js';
import { buildFrontendBrief } from './frontend-brief.js';
import { createUserResolver } from './users.js';
import { signJwt } from './token.js';
import { parseProviders, createAuthenticator, internalToken, type AuthProvider, type NexusUser, type UserResolver } from './auth.js';
import { enrich, translatePgError, type RequestContext } from './translate.js';
import { invokeEndpoint } from './extensions.js';
import { recordRead, type ReadEvent } from './audit.js';
import { readSecret, secretsKey } from './secrets.js';
 import { pooledProvider, type DbProvider } from './ext-db.js';
import pg from 'pg';
import { endpointsOf, type StoredExtension } from './admin.js';
import { createJobScheduler } from './jobs.js';
import type { StreamHub } from './stream.js';
import { createStreamHub, predictEvents } from './stream.js';

// The public face of Nexus. Authenticates (dev tokens for now), forwards data requests to PostgREST, and turns
// every error into problem+json so an agent always gets a hint. PostgREST is never reachable directly.
export interface GatewayOptions {
  postgrestUrl: string;
  jwtSecret: string;
  development: boolean;
  providers?: AuthProvider[];
  resolveUser?: UserResolver;
  loadSpecs: () => Promise<ModelSpec[]>;
  loadExtensions?: () => Promise<StoredExtension[]>;
  runnerUrl?: string;
  modelerUrl?: string;
  /** Database access for extensions (ctx.db); without it extensions that declare access cannot run. */
  extensionDb?: DbProvider;
  readSecret?: (tenantId: string, name: string) => Promise<string | undefined>;
  recordRead?: (event: ReadEvent) => Promise<void>;
  /** Live updates (GET /api/v1/stream); without it the stream routes do not exist. */
  stream?: StreamHub;
  /** Trusted event publishing (POST /api/v1/events); without it the route does not exist. */
  publishEvent?: (event: { tenant: string; room: string; type: string; data: Record<string, unknown> }) => Promise<number>;
}

const DATA_ROLES = ['web_user', 'integration', 'service'];
const ROLES = [...DATA_ROLES, 'admin'];
const METHODS = ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'];
const PUBLISH_PER_MINUTE = 120;
const MAX_BODY = 1024 * 1024;
const FORWARD = ['authorization', 'content-type', 'accept', 'prefer', 'range'];

type Reply = { status: number; body: unknown; headers?: Record<string, string>; takeover?: (res: http.ServerResponse) => void };
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => ({ status, body, headers });
const safeParse = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };
const fail = (p: Problem, headers: Record<string, string> = {}): Reply => json(p.status ?? 500, p, { 'content-type': 'application/problem+json; charset=utf-8', ...headers });

// PostgREST error bodies carry the SQLSTATE and message; recover the constraint/column names the translator needs.
function fromPostgrest(status: number, body: { code?: string; message?: string; details?: string }, specs: ModelSpec[], model: string, ctx: RequestContext): Problem {
  const raw = fromPostgrestRaw(status, body, specs, model, ctx);
  return raw.context ? raw : enrich(raw, {}, specs, model, ctx);
}

function fromPostgrestRaw(status: number, body: { code?: string; message?: string; details?: string }, specs: ModelSpec[], model: string, ctx: RequestContext): Problem {
  const code = body.code ?? '';
  const message = body.message ?? '';
  if (code.startsWith('PGRST30')) return problem('unauthorized', message || 'Invalid or missing token', 'Get a token (dev: GET /api/v1/dev/token) and send it as "Authorization: Bearer <token>"');
  if (code === 'PGRST204') {
    const bad = /the '([^']+)' column/.exec(message)?.[1] ?? '';
    const fields = [...Object.keys(specs.find((s) => s.name === model)?.fields ?? {}), 'external_id'];
    const suggestion = didYouMean(bad, fields);
    return { ...problem('validation_failed', `Unknown field "${bad}" on ${model}`, suggestion ? `Did you mean "${suggestion}"?` : `Fields: ${fields.join(', ')}`, { ...(suggestion ? { suggestion } : {}) }), status: 400 };
  }
  if (code.startsWith('PGRST')) {
    return { ...problem('validation_failed', message, body.details ?? 'Check the query parameters against GET /api/v1/models'), status: status >= 400 && status < 500 ? status : 400 };
  }
  const constraint = /constraint "([^"]+)"/.exec(message)?.[1];
  const column = /column "([^"]+)"/.exec(message)?.[1];
  const detail = body.details ?? '';
  return translatePgError({ code, message: message + (detail ? ` ${detail}` : ''), ...(constraint ? { constraint } : {}), ...(column ? { column } : {}), detail }, specs, model, ctx);
}

function tokenExpiry(header: string | undefined): number {
  try {
    const exp = JSON.parse(Buffer.from(String(header).split('.')[1] ?? '', 'base64url').toString()).exp;
    if (typeof exp === 'number') return exp * 1000;
  } catch { /* not a decodable token */ }
  return Date.now() + 3600_000;
}

const roomParams = (url: URL): string[] => url.searchParams.getAll('room').flatMap((r) => r.split(',')).map((r) => r.trim()).filter(Boolean);

// Live updates. Browsers' EventSource cannot send an Authorization header, so POST /stream/ticket trades the token
// for a single-use ticket that opens the stream once, within 30 seconds.
async function streamRoute(req: http.IncomingMessage, url: URL, path: string, body: Buffer, user: NexusUser | undefined, authProblem: Problem | undefined, hub: StreamHub): Promise<Reply> {
  if (path.endsWith('/ticket')) {
    if (req.method !== 'POST') return fail({ ...problem('validation_failed', 'Use POST', 'POST /api/v1/stream/ticket with {"rooms":["project:7"]}'), status: 405 });
    if (!user) return fail(authProblem as Problem);
    let rooms: unknown;
    try { rooms = (JSON.parse(body.toString('utf8') || '{}') as { rooms?: unknown }).rooms; } catch { rooms = undefined; }
    if (!Array.isArray(rooms) || !rooms.length || rooms.some((r) => typeof r !== 'string')) return fail(problem('validation_failed', 'Send {"rooms": ["project:7"]}', 'A room is <model>:<id>, "tenant" or "user:<your id>"', { location: { pointer: '/rooms' } }));
    return json(200, { ticket: hub.issueTicket(user, tokenExpiry(req.headers.authorization), rooms as string[]), expires_in: 30, use: 'GET /api/v1/stream?ticket=<ticket> (once)' });
  }
  if (req.method !== 'GET') return fail({ ...problem('validation_failed', 'Use GET', 'GET /api/v1/stream?room=project:7 (header Accept: text/event-stream)'), status: 405 });
  const ticket = url.searchParams.get('ticket');
  let who = user;
  let exp = tokenExpiry(req.headers.authorization);
  let rooms = roomParams(url);
  if (ticket) {
    const redeemed = hub.redeem(ticket);
    if (!redeemed) return fail(problem('unauthorized', 'The ticket is invalid, already used or expired', 'Get a new one with POST /api/v1/stream/ticket and open the stream within 30 seconds'));
    ({ user: who, exp, rooms } = redeemed);
  } else if (!who) return fail(authProblem as Problem);
  const last = req.headers['last-event-id'];
  const opened = await hub.open({ user: who as NexusUser, exp, rooms, after: (Array.isArray(last) ? last[0] : last) ?? url.searchParams.get('after') ?? undefined, requestId: String(req.headers['x-request-id']) });
  if (opened.problem) return fail(opened.problem);
  return { status: 200, body: '', takeover: opened.takeover as (res: http.ServerResponse) => void };
}

export function createGateway(options: GatewayOptions): http.Server {
  const publishRate = new Map<string, { at: number; n: number }>();
  let cache: { at: number; specs: ModelSpec[] } | undefined;
  const specs = async (): Promise<ModelSpec[]> => {
    if (!cache || Date.now() - cache.at > 2000) cache = { at: Date.now(), specs: await options.loadSpecs() };
    return cache.specs;
  };
  let extCache: { at: number; list: StoredExtension[] } | undefined;
  const extensions = async (): Promise<StoredExtension[]> => {
    if (!options.loadExtensions) return [];
    if (!extCache || Date.now() - extCache.at > 2000) extCache = { at: Date.now(), list: await options.loadExtensions() };
    return extCache.list;
  };
  const authn = createAuthenticator({ jwtSecret: options.jwtSecret, development: options.development, providers: options.providers ?? [], ...(options.resolveUser ? { resolveUser: options.resolveUser } : {}) });
  const asInternal = (user: NexusUser, req: http.IncomingMessage, source = 'data_api'): string => `Bearer ${internalToken(user, options.jwtSecret, { requestId: String(req.headers['x-request-id']), source })}`;

  async function route(req: http.IncomingMessage, url: URL, body: Buffer): Promise<Reply> {
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === '/health') return json(200, { status: 'ok' });

    if (path === '/api/v1/problems' && req.method === 'GET') {
      return json(200, Object.entries(CATALOG).map(([code, e]) => ({ code, title: e.title, status: e.status, fix: e.fix })));
    }

    if (path === '/api/v1/dev/token' && req.method === 'GET') {
      if (!options.development) return fail(problem('not_found', 'No such endpoint', 'Dev tokens exist only when PLATFORM_MODE=development'));
      const role = url.searchParams.get('role') ?? 'web_user';
      if (!ROLES.includes(role)) {
        return fail(problem('validation_failed', `Unknown role "${role}"`, `Use one of: ${ROLES.join(', ')}`, { ...(didYouMean(role, ROLES) ? { suggestion: didYouMean(role, ROLES) as string } : {}) }));
      }
      const scope = url.searchParams.get('scope') ?? (role === 'service' ? undefined : 'sandbox');
      const claims = { sub: url.searchParams.get('sub') ?? 'dev-user', role, ...(scope ? { scope_identifier: scope } : {}) };
      return json(200, { token: signJwt(claims, options.jwtSecret), expires_in: 3600, claims, usage: 'Authorization: Bearer <token>' });
    }

    const auth = await authn.authenticate(req.headers.authorization);
    const user = auth.user;
    const origin = `http://${req.headers.host ?? 'localhost'}`;
    const discovery: Record<string, () => Promise<Reply>> = {
      '/llms.txt': async () => ({ status: 200, body: `# Nexus\n\n> Ready-made backend. Building a UI? Read ${origin}/api/v1/frontend.md (one page: sign-in, conventions, errors, every model with fields, rules and examples). Live updates (push changes to watchers): add stream to a model, see the guide section Live updates. Building or changing the backend: read ${origin}/api/v1/guide first, then use ${origin}/api/v1/client.ts or ${origin}/api/v1/openapi.json. Model JSON Schema: ${origin}/api/v1/model.schema.json. Custom endpoints: write extensions/<name>.ts against ${origin}/api/v1/sdk.ts (declaration schema ${origin}/api/v1/extension.schema.json).\n`, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      '/api/v1/guide': async () => ({ status: 200, body: buildGuide(await specs(), origin, options.development, (await extensions()).map((e) => e.declaration)), headers: { 'content-type': 'text/markdown; charset=utf-8' } }),
      '/api/v1/frontend.md': async () => ({ status: 200, body: buildFrontendBrief(await specs(), origin, options.development, (await extensions()).map((e) => e.declaration)), headers: { 'content-type': 'text/markdown; charset=utf-8' } }),
      '/api/v1/openapi.json': async () => json(200, buildOpenApi(await specs(), origin, (await extensions()).map((e) => e.declaration))),
      '/api/v1/sdk.ts': async () => ({ status: 200, body: await readFile(new URL('../sdk/index.ts', import.meta.url), 'utf8'), headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      '/api/v1/extension.schema.json': async () => ({ status: 200, body: await readFile(new URL('../contract/v1/extension.schema.json', import.meta.url), 'utf8'), headers: { 'content-type': 'application/schema+json' } }),
      '/api/v1/client.ts': async () => ({ status: 200, body: buildClient(await specs()), headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      '/api/v1/model.schema.json': async () => ({ status: 200, body: await readFile(new URL('../contract/v1/model.schema.json', import.meta.url), 'utf8'), headers: { 'content-type': 'application/schema+json' } })
    };
    const page = req.method === 'GET' ? discovery[path] : undefined;
    // Open in development so an agent can start without a token; in production they need one like everything else.
    if (page && (options.development || user || path === '/llms.txt')) return page();

    if (options.stream && (path === '/api/v1/stream' || path === '/api/v1/stream/ticket')) return streamRoute(req, url, path, body, user, auth.problem, options.stream);

    if (path === '/api/v1/events' && options.publishEvent) {
      if (req.method !== 'POST') return fail({ ...problem('validation_failed', 'Use POST', 'POST /api/v1/events with {"tenant":"acme","room":"project:7","type":"import.finished","data":{}}'), status: 405 });
      if (!user) return fail(auth.problem as Problem);
      const role = String(user.role);
      if (role !== 'admin' && role !== 'service') return fail(problem('permission_denied', 'Only admin or service tokens can publish events', 'Users cannot publish. Emit events from the model (stream.emit) or from an endpoint (ctx.emit), or call this with a service token from your backend'));
      const now = Date.now();
      const key = (user as NexusUser).id;
      const bucket = publishRate.get(key);
      if (!bucket || now - bucket.at > 60_000) publishRate.set(key, { at: now, n: 1 });
      else if (++bucket.n > PUBLISH_PER_MINUTE) return fail({ ...problem('too_many_events', `More than ${PUBLISH_PER_MINUTE} events per minute`, 'Slow down or batch the information into fewer events'), status: 429 });
      if (body.length > 16_384) return fail({ ...problem('validation_failed', 'The body is too large', 'Event data may be at most 8 KB'), status: 413 });
      let input: { tenant?: unknown; room?: unknown; type?: unknown; data?: unknown };
      try { input = JSON.parse(body.toString('utf8') || '{}'); } catch { return fail(problem('validation_failed', 'Body is not valid JSON', 'Send {"tenant":"acme","room":"project:7","type":"import.finished","data":{}}')); }
      for (const f of ['tenant', 'room', 'type'] as const) {
        if (typeof input[f] !== 'string' || !input[f]) return fail(problem('validation_failed', `Missing "${f}"`, f === 'tenant' ? 'The tenant key: the scope identifier the tenant signs in with' : f === 'room' ? 'A room is <model>:<id>, "tenant" or "user:<id>"' : 'An event name like import.finished', { location: { pointer: `/${f}` } }));
      }
      if (input.data !== undefined && (typeof input.data !== 'object' || input.data === null || Array.isArray(input.data))) return fail(problem('validation_failed', 'data must be an object', 'Send "data": {"key": "value"}', { location: { pointer: '/data' } }));
      if (JSON.stringify(input.data ?? {}).length > 8192) return fail({ ...problem('validation_failed', 'data is larger than 8 KB', 'Send a small notice; clients refetch the details'), status: 413 });
      try {
        const id = await options.publishEvent({ tenant: input.tenant as string, room: input.room as string, type: input.type as string, data: (input.data ?? {}) as Record<string, unknown> });
        return json(201, { id, room: input.room, type: input.type, source: 'api' });
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '22023') return fail({ ...problem('validation_failed', (e as Error).message, 'Event names look like import.finished; rooms look like project:7, tenant or user:<id>'), status: 422 });
        if (code === 'P0002') return fail(problem('not_found', (e as Error).message, 'Check the tenant key and that the row the room names exists in that tenant'));
        throw e;
      }
    }

    const needsAuth = path.startsWith('/api/v1/');
    if (needsAuth && !user) return fail(auth.problem as Problem);

    if (path === '/api/v1/models' && req.method === 'GET') {
      return json(200, (await specs()).map((spec) => ({ ...spec, endpoints: endpointsFor(spec) })));
    }

    if (path.startsWith('/api/v1/admin/')) {
      if (!options.modelerUrl) return fail(problem('not_found', 'Model administration is not enabled', 'Start the modeler service'));
      const upstream = await fetch(`${options.modelerUrl}${path}${url.search}`, {
        method: req.method as string,
        headers: { authorization: asInternal(user as NexusUser, req, 'admin'), 'content-type': 'application/json' },
        ...(req.method === 'POST' ? { body: new Uint8Array(body) } : {})
      });
      return { status: upstream.status, body: await upstream.text() };
    }

    if (path === '/api/v1/try' && req.method === 'POST') {
      if (!DATA_ROLES.includes(String(user?.role))) {
        return fail(problem('permission_denied', 'This token cannot use data endpoints', `Use a token with one of the roles: ${DATA_ROLES.join(', ')}`));
      }
      let input: { method?: string; model?: string; query?: string; body?: unknown };
      try { input = JSON.parse(body.toString('utf8') || '{}'); } catch {
        return fail(problem('validation_failed', 'Body is not valid JSON', 'Send {"method":"POST","model":"customer","body":{...}}'));
      }
      const method = String(input.method ?? 'GET').toUpperCase();
      if (typeof input.model !== 'string') return fail(problem('validation_failed', 'Missing "model"', 'Send {"method":"POST","model":"customer","body":{...}}', { location: { pointer: '/model' } }));
      const query = typeof input.query === 'string' ? input.query.replace(/^\?/, '') : '';
      const sent = input.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(input.body));
      const reply = await dataCall(method, input.model, query ? `?${query}` : '', sent, { authorization: asInternal(user as NexusUser, req), ...(sent.length ? { 'content-type': 'application/json' } : {}), prefer: 'tx=rollback' + (method === 'POST' || method === 'PATCH' || method === 'DELETE' ? ',return=representation' : '') }, user);
      const ok = reply.status < 400;
      const parsed = typeof reply.body === 'string' ? safeParse(reply.body) : reply.body;
      const modelSpec = (await specs()).find((s) => s.name === input.model);
      const events = ok && modelSpec ? predictEvents(normalize(modelSpec), method, parsed) : [];
      return json(200, {
        rolled_back: true, would_succeed: ok, status: reply.status,
        ...(ok ? { result: parsed } : { problem: parsed }),
        ...(events.length ? { events, events_note: 'Live-stream events this request would emit (room and type), computed from the affected rows' } : {}),
        note: ok ? 'Nothing was stored. Send the same request to /api/v1/data/' + input.model + ' to do it for real.' : 'Nothing was stored. Fix the problem (see hint/errors) and try again.'
      });
    }

    if (path === '/api/v1/users' && req.method === 'GET') {
      if (!DATA_ROLES.includes(String(user?.role))) return fail(problem('permission_denied', 'This token cannot list users', `Use a token with one of the roles: ${DATA_ROLES.join(', ')}`));
      const upstream = await fetch(`${options.postgrestUrl}/users${url.search}`, { headers: { authorization: asInternal(user as NexusUser, req) } });
      return { status: upstream.status, body: await upstream.text(), headers: { 'content-type': 'application/json; charset=utf-8' } };
    }

    if (path === '/api/v1/audit' && req.method === 'GET') {
      if (!DATA_ROLES.includes(String(user?.role))) return fail(problem('permission_denied', 'This token cannot read the audit trail', `Use a token with one of the roles: ${DATA_ROLES.join(', ')}`));
      const auditSearch = new URLSearchParams(url.search).has('order') ? url.search : `${url.search}${url.search.length > 1 ? '&' : '?'}order=at.desc,id.desc`;
      const upstream = await fetch(`${options.postgrestUrl}/audit_events${auditSearch}`, { headers: { authorization: asInternal(user as NexusUser, req) } });
      const text = await upstream.text();
      if (upstream.status >= 400) {
        let parsed: { code?: string; message?: string; details?: string } = {};
        try { parsed = JSON.parse(text); } catch { /* non-JSON upstream error */ }
        return fail(fromPostgrest(upstream.status, parsed, await specs(), 'audit_events', { request: { method: 'GET', model: 'audit_events' }, as: { role: String(user?.role) } }));
      }
      return { status: upstream.status, body: text, headers: { 'content-type': 'application/json; charset=utf-8' } };
    }

    const ext = /^\/api\/v1\/x(\/.*)$/.exec(path);
    if (ext) {
      const role = (user as NexusUser).role;
      const all = endpointsOf(await extensions());
      const found = all.find((e) => e.declaration.route === ext[1] && e.declaration.method === req.method);
      if (!found) {
        const sameRoute = all.filter((e) => e.declaration.route === ext[1]).map((e) => e.declaration.method);
        const near = didYouMean(ext[1] as string, all.map((e) => e.declaration.route));
        return fail(sameRoute.length
          ? { ...problem('not_found', `${path} does not accept ${req.method}`, `Use ${sameRoute.join(' or ')}`), status: 405 }
          : problem('not_found', `No custom endpoint ${req.method} ${path}`, `Deployed custom endpoints: ${all.map((e) => `${e.declaration.method} /api/v1/x${e.declaration.route}`).join(', ') || '(none; push extensions/<name>.ts)'}`, near ? { suggestion: `/api/v1/x${near}` } : {}));
      }
      if (!DATA_ROLES.includes(role)) return fail(problem('permission_denied', 'This token cannot call custom endpoints', `Use a token with one of the roles: ${DATA_ROLES.join(', ')}`));
      let input: unknown = {};
      if (req.method === 'GET') input = Object.fromEntries(url.searchParams);
      else if (body.length) {
        try { input = JSON.parse(body.toString('utf8')); } catch { return fail(problem('validation_failed', 'Body is not valid JSON', 'Send the declared input as a JSON object')); }
      }
      if (!options.runnerUrl) return fail(problem('extension_failed', 'No runner is configured', 'Start the runner service'));
      const scope = (user as NexusUser).scope;
      const run = await invokeEndpoint({ runnerUrl: options.runnerUrl, file: found.file, bundle: { code: found.bundle }, declaration: found.declaration, input, caller: { sub: (user as NexusUser).id, role, ...(scope ? { scope } : {}), ...((user as NexusUser).tenantId ? { tenantId: (user as NexusUser).tenantId } : {}) }, requestId: String(req.headers['x-request-id']), outbound: { mode: 'live', approved: found.approved ?? [], ...(options.readSecret ? { readSecret: options.readSecret } : {}) }, ...(options.extensionDb ? { db: options.extensionDb } : {}) });
      if (run.ok) return { status: 200, body: JSON.stringify(run.result ?? null), headers: { 'x-extension-ms': String(run.duration_ms) } };
      // Live calls never expose stacks or logs; `nexus try --file` shows those with source lines.
      const { context: _context, ...p } = run.problems[0] as Problem;
      return fail({ ...p, ...(p.code.startsWith('extension_') ? { hint: `${p.hint} (Reproduce with \`nexus try --file ${found.file}\` to see source lines and logs.)` } : {}) });
    }

    const match = /^\/api\/v1\/data\/([^/]+)$/.exec(path);
    if (match) {
      if (!DATA_ROLES.includes(String(user?.role))) {
        return fail(problem('permission_denied', 'This token cannot use data endpoints', `Use a token with one of the roles: ${DATA_ROLES.join(', ')}`));
      }
      const headers: Record<string, string> = { authorization: asInternal(user as NexusUser, req) };
      for (const name of FORWARD) {
        const value = req.headers[name];
        if (typeof value === 'string' && name !== 'authorization') headers[name] = value;
      }
      const reply = await dataCall(req.method ?? 'GET', match[1] as string, url.search, body, headers, user);
      // A read is only released to the caller once it has been recorded.
      if (req.method === 'GET' && reply.status < 300 && options.recordRead) {
        const rows = safeParse(String(reply.body));
        const ids = Array.isArray(rows) ? rows.map((r) => (r as { id?: unknown })?.id).filter((id): id is number => typeof id === 'number') : [];
        const filters = [...url.searchParams.keys()].filter((k) => !['select', 'order', 'limit', 'offset'].includes(k));
        await options.recordRead({ user: user as NexusUser, requestId: String(req.headers['x-request-id']), model: match[1] as string, ids, meta: { op: 'list', ...(filters.length ? { filters } : {}) } });
      }
      return reply;
    }

    return fail(problem('not_found', `No endpoint ${req.method} ${path}`, 'Discovery (no token in dev): /api/v1/frontend.md (for UIs), /api/v1/guide, /api/v1/openapi.json, /api/v1/client.ts, /api/v1/model.schema.json, /llms.txt. Data: GET /api/v1/models. Errors: GET /api/v1/problems'));
  }

  async function dataCall(method: string, model: string, search: string, body: Buffer, headers: Record<string, string>, user?: NexusUser): Promise<Reply> {
    const ctx: RequestContext = {
      request: { method, model, ...(search.length > 1 ? { query: search.slice(1) } : {}), ...(body.length ? { body: safeParse(body.toString('utf8')) } : {}) },
      as: { role: String(user?.role ?? ''), ...(user?.scope ? { scope: user.scope } : {}) }
    };
    const known = await specs();
    if (!known.some((s) => s.name === model)) {
      const suggestion = didYouMean(model, known.map((s) => s.name));
      return fail(problem('not_found', `Unknown model "${model}"`, suggestion ? `Did you mean "${suggestion}"?` : `Known models: ${known.map((s) => s.name).join(', ') || '(none)'}`, { ...(suggestion ? { suggestion } : {}) }));
    }
    if (!METHODS.includes(method)) return fail(problem('validation_failed', `Method ${method} is not supported`, `Use one of: ${METHODS.join(', ')}`));
    if (method === 'PATCH' || method === 'DELETE') {
      const reserved = ['select', 'order', 'limit', 'offset', 'columns'];
      const filtered = [...new URLSearchParams(search).keys()].some((k) => !reserved.includes(k));
      if (!filtered) return fail(problem('validation_failed', `${method} /data/${model} has no filter, so it would change every row you can see`, `Add a filter, e.g. ?id=eq.<id> for one row or ?<field>=eq.<value> for several. To really change all rows, use a filter that matches them, e.g. ?id=gt.0`));
    }
    // Return the written row by default so an agent sees what was stored.
    if ((method === 'POST' || method === 'PATCH') && !headers.prefer) headers.prefer = 'return=representation';
    // fetch refuses a body on GET/HEAD; clients such as Postman may still send one, so it is ignored.
    const payload = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : body;
    // Lists default to newest first (id breaks ties so paging is stable); an explicit "order" wins.
    if (method === 'GET' && !new URLSearchParams(search).has('order')) search += `${search.length > 1 ? '&' : '?'}order=created_at.desc,id.desc`;
    const send = () => fetch(`${options.postgrestUrl}/${model}${search}`, {
      method, headers, ...(payload.length ? { body: new Uint8Array(payload) } : {})
    });
    let upstream = await send();
    // Right after a model change PostgREST answers 404 with an empty body until its schema cache reloads. Nothing ran, so retrying is safe.
    for (let attempt = 0; attempt < 6 && upstream.status === 404 && (await upstream.clone().text()).trim() === '{}'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      upstream = await send();
    }
    const text = await upstream.text();
    if (upstream.status >= 400) {
      let parsed: { code?: string; message?: string; details?: string } = {};
      try { parsed = JSON.parse(text); } catch { /* non-JSON upstream error */ }
      if (upstream.status === 404 && !parsed.code) return fail({ ...problem('database_unavailable', 'The model was just changed and the data service is still reloading', 'Retry in a second'), status: 503 });
      return fail(fromPostgrest(upstream.status, parsed, known, model, ctx));
    }
    const out: Record<string, string> = {};
    for (const name of ['content-type', 'content-range', 'location', 'preference-applied']) {
      const value = upstream.headers.get(name);
      if (value) out[name] = value;
    }
    return { status: upstream.status, body: text, headers: out };
  }

  return http.createServer(async (req, res) => {
    const requestId = (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) || randomUUID();
    req.headers['x-request-id'] = requestId;
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) { tooLarge = true; break; }
      chunks.push(chunk);
    }
    let reply: Reply;
    try {
      reply = tooLarge
        ? fail(problem('validation_failed', 'Request body is larger than 1 MiB', 'Send smaller payloads'))
        : await route(req, new URL(req.url ?? '/', 'http://gateway'), Buffer.concat(chunks));
    } catch (error) {
      console.error(`[${requestId}]`, error);
      reply = fail((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? problem('database_unavailable', 'The data service is not reachable', 'Retry shortly') : problem('internal_error', 'The request failed unexpectedly', 'Retry; if it persists, report the request id'));
    }
    if (reply.takeover) { reply.takeover(res); return; }
    const payload = typeof reply.body === 'string' ? reply.body : JSON.stringify(typeof reply.body === 'object' && reply.body && 'code' in reply.body ? { ...(reply.body as object), instance: req.url, request_id: requestId } : reply.body);
    res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId, ...reply.headers });
    res.end(payload);
  });
}

export type { ProblemCode };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkSecrets(process.env, ['PLATFORM_DB_PASSWORD', 'JWT_SECRET']);
  const env = process.env;
  const development = (env.PLATFORM_MODE ?? 'production') === 'development';
  const { providers, errors } = parseProviders(env.AUTH_PROVIDERS);
  if (errors.length || (!development && !providers.length)) {
    console.error(errors.length ? errors.join('\n') : 'Production needs an identity provider: set AUTH_PROVIDERS (JSON array of {issuer, audience, ...}).');
    process.exit(1);
  }
  const platform = connectionConfig('platform', env.PLATFORM_DB_PASSWORD as string);
  // Extensions get one transaction per call on a pooled connection that can only switch to the caller's request role.
  const extensionPool = new pg.Pool({ ...platform, max: 10, idleTimeoutMillis: 30000, idle_in_transaction_session_timeout: 20000 });
  // Audit partitions: keep next months ready and drop what is past retention (13 months).
  const maintainAudit = (): void => { extensionPool.query('SELECT audit.ensure_partitions(3), audit.drop_expired($1::interval)', [process.env.AUDIT_RETENTION ?? '13 months']).catch((e) => console.error('audit maintenance failed', e)); };
  maintainAudit();
  setInterval(maintainAudit, 6 * 3600 * 1000).unref();
  const loadModelSpecs = async (): Promise<ModelSpec[]> => (await extensionPool.query('SELECT spec FROM core.models ORDER BY name')).rows.map((r) => r.spec as ModelSpec);
  const stream = createStreamHub({
    pool: extensionPool,
    loadSpecs: loadModelSpecs,
    listen: async () => { const client = new pg.Client(connectionConfig('platform', env.PLATFORM_DB_PASSWORD as string)); await client.connect(); return client; }
  });
  stream.start().catch((e) => console.error('stream hub failed to start', e));
  const pruneStream = (): void => { extensionPool.query('SELECT events.prune($1::interval)', [process.env.STREAM_RETENTION ?? '24 hours']).catch((e) => console.error('stream prune failed', e)); };
  pruneStream();
  setInterval(pruneStream, 3600 * 1000).unref();
  const loadStored = (): Promise<StoredExtension[]> => withClient(connectionConfig('platform', env.PLATFORM_DB_PASSWORD as string), async (client) =>
    (await client.query('SELECT name, bundle, declaration, approved_fetch FROM core.extensions ORDER BY name')).rows.map((r) => ({ name: r.name as string, file: `extensions/${r.name as string}.ts`, source: '', bundle: r.bundle as string, declaration: r.declaration, approved: r.approved_fetch })) as StoredExtension[]);
  const extensionDb = pooledProvider(extensionPool, loadModelSpecs);
  const secretReader = (tenantId: string, name: string) => readSecret(extensionPool, secretsKey(env), tenantId, name);
  // Scheduled jobs run here, next to the pooled caller-scoped database access, the runner and the secrets reader.
  if ((env.JOBS_ENABLED ?? 'true') !== 'false') createJobScheduler({ pool: extensionPool, loadExtensions: loadStored, runnerUrl: env.RUNNER_URL ?? 'http://runner:8082', extensionDb, readSecret: secretReader }).start();
  const server = createGateway({
    postgrestUrl: env.POSTGREST_URL ?? 'http://postgrest:3000',
    jwtSecret: env.JWT_SECRET as string,
    providers,
    resolveUser: createUserResolver((sql, params) => withClient(connectionConfig('platform', env.PLATFORM_DB_PASSWORD as string), async (client) => (await client.query(sql, params as unknown[])).rows)),
    modelerUrl: env.MODELER_URL ?? 'http://modeler:8081',
    runnerUrl: env.RUNNER_URL ?? 'http://runner:8082',
    extensionDb,
    readSecret: secretReader,
    stream,
    publishEvent: async (e) => Number((await extensionPool.query('SELECT events.publish_api($1, $2, $3, $4::jsonb) AS id', [e.tenant, e.room, e.type, JSON.stringify(e.data)])).rows[0].id),
    recordRead: (event) => recordRead(extensionPool, event),
    loadExtensions: loadStored,
    development,
    loadSpecs: () => withClient(connectionConfig('platform', env.PLATFORM_DB_PASSWORD as string), async (client) =>
      (await client.query('SELECT spec FROM core.models ORDER BY name')).rows.map((r) => r.spec as ModelSpec))
  });
  const port = Number(env.PORT ?? 8080);
  server.listen(port, '0.0.0.0', () => console.log(`Nexus gateway listening on :${port}`));
}
