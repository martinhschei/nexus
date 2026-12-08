// The extension runner: a stateless HTTP service that executes bundled extension code.
//   POST /inspect {code}                           -> {ok, declaration} | {ok:false, error}
//   POST /invoke  {code, input, caller, timeoutMs} -> NDJSON stream: {t:'start', invocation}, then {t:'db', id, call} for every ctx.db / ctx.tx call of the code,
//                                                  and finally {t:'result', ok, result|error, logs, duration_ms}
//   POST /reply/<invocation> {id, ok, value|error} -> answers one {t:'db'} line (the caller owns the database; the runner only relays)
// Every call runs in a fresh worker thread with a memory cap and a hard timeout. The process runs under
// `node --permission` (no filesystem beyond its own directory, no child processes) with an empty environment.
// It has no secrets and no database access; the container network decides what it can reach.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const MAX_BODY = 2 * 1024 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const DEFAULT_TIMEOUT = 2000;
const MAX_TIMEOUT = 10000;
const MAX_CONCURRENT = 8;

let running = 0;
const workers = new Map();

function runInWorker(workerData, timeoutMs, hooks = {}) {
  const started = performance.now();
  return new Promise((resolve) => {
    const worker = new Worker(WORKER, {
      workerData: { ...workerData, maxOutputBytes: MAX_OUTPUT },
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 }
    });
    let settled = false;
    if (hooks.invocation) workers.set(hooks.invocation, worker);
    const finish = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hooks.invocation) workers.delete(hooks.invocation);
      worker.terminate();
      resolve({ ...message, duration_ms: Math.round(performance.now() - started) });
    };
    const timer = setTimeout(() => finish({ ok: false, error: { kind: 'timeout', message: `The handler did not finish within ${timeoutMs} ms` }, logs: [] }), timeoutMs);
    worker.on('message', (m) => (m && m.t === 'db' ? hooks.onDb?.(m) : finish(m)));
    worker.on('error', (e) => finish(e && e.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? { ok: false, error: { kind: 'memory', message: 'The handler used more than 128 MB of memory' }, logs: [] }
      : { ok: false, error: { kind: 'throw', name: e?.name ?? 'Error', message: String(e?.message ?? e), stack: e?.stack }, logs: [] }));
    worker.on('exit', () => finish({ ok: false, error: { kind: 'crash', message: 'The handler ended without returning (a promise that never settles, or process.exit)' }, logs: [] }));
  });
}

async function call(workerData, timeoutMs, hooks) {
  if (running >= MAX_CONCURRENT) return { ok: false, error: { kind: 'busy', message: 'The runner is at capacity; retry shortly' }, logs: [], duration_ms: 0 };
  running += 1;
  try { return await runInWorker(workerData, timeoutMs, hooks); } finally { running -= 1; }
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

export function startRunner(port = 0) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
      const replyTo = req.method === 'POST' ? /^\/reply\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1] : undefined;
      if (replyTo) {
        let answer;
        try { answer = JSON.parse(await readBody(req)); } catch { return send(res, 400, { ok: false }); }
        const worker = workers.get(replyTo);
        if (!worker) return send(res, 404, { ok: false });
        worker.postMessage({ t: 'reply', ...answer });
        return send(res, 200, { ok: true });
      }
      if (req.method !== 'POST' || (req.url !== '/inspect' && req.url !== '/invoke')) return send(res, 404, { ok: false, error: { kind: 'not_found', message: 'Use POST /inspect or POST /invoke' } });
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { ok: false, error: { kind: 'bad_request', message: 'The body must be JSON of at most 2 MiB' } }); }
      if (!body || typeof body.code !== 'string') return send(res, 400, { ok: false, error: { kind: 'bad_request', message: '`code` (the bundled JavaScript) is required' } });
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || DEFAULT_TIMEOUT, 100), MAX_TIMEOUT);
      if (req.url === '/inspect') return send(res, 200, await call({ mode: 'inspect', code: body.code }, 2000));
      const invocation = randomUUID();
      const line = (value) => res.write(JSON.stringify(value) + '\n');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      line({ t: 'start', invocation });
      const result = await call({ mode: 'invoke', code: body.code, input: body.input ?? null, caller: body.caller ?? {} }, timeoutMs, { invocation, onDb: (m) => line({ t: 'db', id: m.id, call: m.call }) });
      if (result.ok) { const { json, ...rest } = result; line({ t: 'result', ...rest, result: JSON.parse(json) }); } else line({ t: 'result', ...result });
      return res.end();
    } catch (e) {
      if (res.headersSent) return res.end();
      return send(res, 500, { ok: false, error: { kind: 'runner_error', message: String(e?.message ?? e) } });
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const server = await startRunner(Number(process.env.PORT) || 8082);
  console.log(`runner listening ${server.address().port}`);
}
