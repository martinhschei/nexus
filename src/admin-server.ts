import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { checkSecrets } from './config.js';
import { connectionConfig, withClient } from './db.js';
import { problem, type Problem } from './problem.js';
import { verifyJwt } from './token.js';
import { applyModels, checkModels, exportManifest, loadApplied, planModels, type AdminResult } from './admin.js';
import { scratchProvider } from './ext-db.js';
import { createAll } from './models/plan.js';
import { withScratch } from './scratch.js';
import { tryExtension } from './extensions.js';
import { listJobs } from './jobs.js';
import { deleteSecret, listSecrets, MAX_SECRET_BYTES, secretsKey, setSecret, validSecretName } from './secrets.js';
import type pg from 'pg';

// Internal-only service (not published to the host). It alone holds the DDL-capable credentials; the public gateway
// just forwards /api/v1/admin/* here. It verifies the admin token itself.
const MAX_BODY = 1024 * 1024;
const ACTIONS = ['plan', 'check', 'apply'];

export interface AdminServerOptions {
  jwtSecret: string;
  withLive: <T>(fn: (client: pg.Client) => Promise<T>) => Promise<T>;
  runnerUrl?: string;
  /** Encrypts tenant secrets; defaults to a key derived from jwtSecret. */
  secretsKey?: Buffer;
}

export function createAdminServer(options: AdminServerOptions): http.Server {
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: http.ServerResponse, p: Problem) => send(res, p.status ?? 500, p);

  const key = options.secretsKey ?? secretsKey({ JWT_SECRET: options.jwtSecret, ...(process.env.SECRETS_KEY ? { SECRETS_KEY: process.env.SECRETS_KEY } : {}) });
  // Secrets belong to a tenant, named by its external key (the token's scope). Values are write-only: only names are listed.
  const secrets = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    let body: { scope?: unknown; name?: unknown; value?: unknown } = {};
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return fail(res, problem('validation_failed', 'Body is not valid JSON', 'Send {\"scope\":\"acme\",\"name\":\"STRIPE_KEY\",\"value\":\"...\"}')); }
    }
    const scope = req.method === 'POST' ? body.scope : url.searchParams.get('scope');
    const name = req.method === 'POST' ? body.name : url.searchParams.get('name');
    if (typeof scope !== 'string' || !scope) return fail(res, problem('validation_failed', 'scope (the tenant) is required', 'Pass the tenant external key, e.g. scope=acme'));
    const tenants = await options.withLive(async (live) => (await live.query('SELECT id FROM core.tenants WHERE external_key = $1', [scope])).rows as Array<{ id: string }>);
    if (tenants.length !== 1) return fail(res, problem('not_found', tenants.length ? `Several tenants use the key "${scope}"` : `No tenant "${scope}" exists yet`, tenants.length ? 'Tenant keys must be unique to set secrets this way' : 'A tenant exists once one of its users has called Nexus (in development GET /api/v1/dev/token?role=web_user&scope=<tenant>)'));
    const tenantId = (tenants[0] as { id: string }).id;
    if (req.method === 'GET') return send(res, 200, { secrets: await options.withLive((live) => listSecrets(live, tenantId)) });
    if (!validSecretName(name)) return fail(res, problem('validation_failed', 'name must be UPPER_SNAKE_CASE, at most 40 characters', 'For example STRIPE_KEY', { location: { field: 'name' } }));
    if (req.method === 'DELETE') return send(res, 200, { deleted: await options.withLive((live) => deleteSecret(live, tenantId, name)) });
    if (typeof body.value !== 'string' || !body.value || Buffer.byteLength(body.value) > MAX_SECRET_BYTES) return fail(res, problem('validation_failed', `value must be a non-empty string of at most ${MAX_SECRET_BYTES} bytes`, 'Send the secret as a string', { location: { field: 'value' } }));
    await options.withLive((live) => setSecret(live, key, tenantId, name, body.value as string));
    return send(res, 200, { name, set: true });
  };

  return http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://modeler');
      const path = reqUrl.pathname.replace(/\/+$/, '');
      if (path === '/health') return send(res, 200, { status: 'ok' });
      const action = /^\/api\/v1\/admin\/([a-z-]+)$/.exec(path)?.[1];
      const allowed = (action === 'secrets' && ['GET', 'POST', 'DELETE'].includes(req.method ?? '')) || ((action === 'manifest' || action === 'jobs') && req.method === 'GET') || ([...ACTIONS, 'try-extension'].includes(action ?? '') && req.method === 'POST');
      if (!action || !allowed) {
        return fail(res, problem('not_found', `No endpoint ${req.method} ${path}`, 'Use POST /api/v1/admin/plan, /check, /apply or /try-extension, or GET /api/v1/admin/manifest or /jobs'));
      }
      const header = req.headers.authorization ?? '';
      const claims = header.startsWith('Bearer ') ? verifyJwt(header.slice(7), options.jwtSecret) : undefined;
      if (!claims) return fail(res, problem('unauthorized', 'Missing or invalid bearer token', 'Send "Authorization: Bearer <admin token>"; in development GET /api/v1/dev/token?role=admin'));
      if (claims.role !== 'admin') return fail(res, problem('permission_denied', 'This endpoint needs an admin token', 'Use a token with role "admin"'));

      if (action === 'secrets') return await secrets(req, res, reqUrl);
      if (action === 'jobs') {
        const q = reqUrl.searchParams;
        return send(res, 200, await options.withLive((live) => listJobs(live, { ...(q.get('job') ? { job: q.get('job') as string } : {}), ...(q.get('scope') ? { scope: q.get('scope') as string } : {}), ...(q.get('status') ? { status: q.get('status') as string } : {}), ...(q.get('limit') ? { limit: Number(q.get('limit')) || 20 } : {}) })));
      }
      if (action === 'manifest') return send(res, 200, await options.withLive((live) => exportManifest(live)));
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY) return fail(res, problem('validation_failed', 'Request body is larger than 1 MiB', 'Send fewer models per call'));
        chunks.push(chunk);
      }
      let body: { models?: unknown; accept?: unknown; file?: unknown; source?: unknown; input?: unknown; as?: { role?: string; scope?: string }; fetch_mocks?: unknown; secrets?: unknown; scope?: unknown; name?: unknown; value?: unknown };
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {
        return fail(res, problem('validation_failed', 'Body is not valid JSON', 'Send {"models": [<model spec>, ...]}'));
      }
      if (action === 'try-extension') {
        if (typeof body.source !== 'string') {
          return fail(res, problem('validation_failed', '`source` (the TypeScript of the extension) is required', 'Send {"file":"extensions/hello.ts","source":"<file contents>","input":{...},"as":{"role":"web_user","scope":"sandbox"}}'));
        }
        // Runs on a scratch copy of the live models (empty tables, fresh tenant and user rows) inside a transaction that is never committed.
        const specs = await options.withLive((live) => loadApplied(live));
        const result = await withScratch([], async (scratch) => {
          await scratch.client.query(createAll(specs).join('\n'));
          await scratch.client.query('BEGIN');
          try {
            return await tryExtension({
              runnerUrl: options.runnerUrl ?? 'http://runner:8082', file: typeof body.file === 'string' ? body.file : 'extensions/endpoint.ts',
              source: body.source as string, input: body.input, ...(body.as ? { as: body.as } : {}), ...(Array.isArray(body.fetch_mocks) ? { fetchMocks: body.fetch_mocks } : {}), ...(body.secrets && typeof body.secrets === 'object' ? { secrets: body.secrets as Record<string, string> } : {}), db: scratchProvider(scratch.client, specs), specs
            });
          } finally { await scratch.client.query('ROLLBACK'); }
        });
        return send(res, 200, result);
      }
      const accept = Array.isArray(body.accept) ? body.accept.filter((a): a is string => typeof a === 'string') : [];
      const result: AdminResult = await options.withLive((live) =>
        action === 'plan' ? planModels(live, body, accept, options.runnerUrl)
          : action === 'check' ? checkModels(live, body, accept, options.runnerUrl)
            : applyModels(live, body, `admin:${String(claims.sub ?? 'unknown')}`, accept, options.runnerUrl));
      // Problems are in the body; a refused submission is 422 so clients can branch on status alone.
      return send(res, result.ok ? 200 : 422, result);
    } catch (error) {
      console.error(error);
      return fail(res, problem('internal_error', 'The request failed unexpectedly', 'Retry; if it persists, report it'));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkSecrets(process.env, ['MODELER_DB_PASSWORD', 'JWT_SECRET']);
  const env = process.env;
  const server = createAdminServer({
    jwtSecret: env.JWT_SECRET as string,
    ...(env.RUNNER_URL ? { runnerUrl: env.RUNNER_URL } : {}),
    withLive: (fn) => withClient(connectionConfig('modeler', env.MODELER_DB_PASSWORD as string), fn)
  });
  const port = Number(env.PORT ?? 8081);
  server.listen(port, '0.0.0.0', () => console.log(`Nexus modeler listening on :${port}`));
}
