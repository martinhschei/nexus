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
import type pg from 'pg';

// Internal-only service (not published to the host). It alone holds the DDL-capable credentials; the public gateway
// just forwards /api/v1/admin/* here. It verifies the admin token itself.
const MAX_BODY = 1024 * 1024;
const ACTIONS = ['plan', 'check', 'apply'];

export interface AdminServerOptions {
  jwtSecret: string;
  withLive: <T>(fn: (client: pg.Client) => Promise<T>) => Promise<T>;
  runnerUrl?: string;
}

export function createAdminServer(options: AdminServerOptions): http.Server {
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: http.ServerResponse, p: Problem) => send(res, p.status ?? 500, p);

  return http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://modeler').pathname.replace(/\/+$/, '');
      if (path === '/health') return send(res, 200, { status: 'ok' });
      const action = /^\/api\/v1\/admin\/([a-z-]+)$/.exec(path)?.[1];
      const allowed = (action === 'manifest' && req.method === 'GET') || ([...ACTIONS, 'try-extension'].includes(action ?? '') && req.method === 'POST');
      if (!action || !allowed) {
        return fail(res, problem('not_found', `No endpoint ${req.method} ${path}`, 'Use POST /api/v1/admin/plan, /check, /apply or /try-extension, or GET /api/v1/admin/manifest'));
      }
      const header = req.headers.authorization ?? '';
      const claims = header.startsWith('Bearer ') ? verifyJwt(header.slice(7), options.jwtSecret) : undefined;
      if (!claims) return fail(res, problem('unauthorized', 'Missing or invalid bearer token', 'Send "Authorization: Bearer <admin token>"; in development GET /api/v1/dev/token?role=admin'));
      if (claims.role !== 'admin') return fail(res, problem('permission_denied', 'This endpoint needs an admin token', 'Use a token with role "admin"'));

      if (action === 'manifest') return send(res, 200, await options.withLive((live) => exportManifest(live)));
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY) return fail(res, problem('validation_failed', 'Request body is larger than 1 MiB', 'Send fewer models per call'));
        chunks.push(chunk);
      }
      let body: { models?: unknown; accept?: unknown; file?: unknown; source?: unknown; input?: unknown; as?: { role?: string; scope?: string } };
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
              source: body.source as string, input: body.input, ...(body.as ? { as: body.as } : {}), db: scratchProvider(scratch.client, specs), specs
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
