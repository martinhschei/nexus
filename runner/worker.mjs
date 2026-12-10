// Runs ONE call in a fresh worker thread (the server terminates it afterwards), so nothing carries over between calls.
// Plain JavaScript on purpose: the runner image contains no build tooling and no dependencies.
import { parentPort, workerData } from 'node:worker_threads';

const { code, mode, input, caller, maxOutputBytes } = workerData;
const logs = [];
const MAX_LOGS = 200;
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}...` : s);

const addLog = (message, data) => {
  if (logs.length >= MAX_LOGS) return;
  const entry = { message: cut(String(message), 2000) };
  if (data !== undefined) { try { entry.data = JSON.parse(JSON.stringify(data)); } catch { entry.data = String(data); } }
  logs.push(entry);
};
function safeJson(v) { try { return JSON.stringify(v); } catch { return String(v); } }
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  console[level] = (...args) => addLog(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' '));
}

// Defence in depth: the container network is the real boundary, but code should not even find these.
for (const name of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) delete globalThis[name];

class Fail extends Error {
  constructor(failCode, detail, options = {}) {
    super(detail);
    this.code = failCode;
    this.hint = options.hint;
    this.nexusFail = { code: failCode, detail, hint: options.hint, field: options.field, status: options.status };
  }
}

const done = (message) => { parentPort.postMessage({ ...message, logs }); };
const describe = (e) => ({
  kind: 'throw',
  name: e && e.name ? String(e.name) : 'Error',
  message: cut(e && e.message ? String(e.message) : String(e), 2000),
  stack: e && e.stack ? cut(String(e.stack), 4000) : undefined
});

// ctx.db and ctx.tx only relay calls to the host over the runner's stream. The host runs them as the caller, inside
// the endpoint's declared `access`; nothing here has a database connection or credentials.
const pending = new Map();
let nextCall = 1;
// Listening only while a call is pending: a handler that never settles must still end the worker (reported as a crash).
const onReply = (m) => {
  if (!m || m.t !== 'reply') return;
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (!pending.size) parentPort.off('message', onReply);
  if (m.ok) p.resolve(m.value);
  else p.reject(new Fail(m.error.code, m.error.detail, { hint: m.error.hint, field: m.error.field, status: m.error.status }));
};
const rpc = (call) => new Promise((resolve, reject) => {
  let plain;
  try { plain = JSON.parse(JSON.stringify(call)); } catch (e) { reject(new Fail('validation_failed', `The arguments must be plain JSON: ${e.message}`)); return; }
  const id = nextCall++;
  if (!pending.size) parentPort.on('message', onReply);
  pending.set(id, { resolve, reject });
  parentPort.postMessage({ t: 'db', id, call: plain });
});
const table = (model) => Object.freeze(Object.fromEntries(['list', 'get', 'count', 'create', 'update', 'remove'].map((method) => [method, (...args) => rpc({ kind: 'op', model, method, args })])));
const db = new Proxy({}, { get: (_, model) => (typeof model === 'string' && model !== 'then' ? table(model) : undefined) });
const tx = async (fn) => {
  await rpc({ kind: 'tx', action: 'begin' });
  let result;
  try { result = await fn({ db }); } catch (e) { await rpc({ kind: 'tx', action: 'rollback' }).catch(() => {}); throw e; }
  await rpc({ kind: 'tx', action: 'commit' });
  return result;
};
const ctx = Object.freeze({
  caller: Object.freeze({ ...caller }),
  db,
  tx,
  fail: (failCode, detail, options) => { throw new Fail(failCode, detail, options); },
  log: addLog,
  emit: async (room, type, data) => { await rpc({ kind: 'emit', room, type, data }); },
  // Outbound HTTP and secrets are performed by the host, within the hosts and secrets the endpoint declared.
  secret: (name) => rpc({ kind: 'secret', name }),
  fetch: async (url, init = {}) => {
    const body = init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    const headers = { ...(init.body !== undefined && typeof init.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) };
    const r = await rpc({ kind: 'fetch', url: String(url), method: init.method, headers, body });
    return Object.freeze({ status: r.status, ok: r.ok, headers: r.headers, text: () => r.body, json: () => JSON.parse(r.body) });
  }
});

let mod;
try {
  mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
} catch (e) {
  done({ ok: false, error: { ...describe(e), kind: 'invalid_code' } });
  process.exit(0);
}

const endpoint = mod.default;
if (!endpoint || typeof endpoint !== 'object' || !['endpoint', 'job'].includes(endpoint.kind) || typeof endpoint.handler !== 'function') {
  done({ ok: false, error: { kind: 'invalid_declaration', message: 'The file must default-export the result of defineEndpoint({ ... handler }) or defineJob({ ... handler })' } });
  process.exit(0);
}

if (mode === 'inspect') {
  const { handler, ...declaration } = endpoint;
  try { done({ ok: true, declaration: JSON.parse(JSON.stringify(declaration)) }); } catch (e) { done({ ok: false, error: { kind: 'invalid_declaration', message: `The declaration must be plain JSON: ${e.message}` } }); }
  process.exit(0);
}

try {
  const result = await endpoint.handler(ctx, input);
  const json = JSON.stringify(result === undefined ? null : result);
  if (json === undefined || Buffer.byteLength(json) > maxOutputBytes) {
    done({ ok: false, error: { kind: 'bad_output', message: json === undefined ? 'The handler returned something that is not JSON' : `The response is larger than ${maxOutputBytes} bytes` } });
  } else {
    done({ ok: true, json });
  }
} catch (e) {
  if (e && e.nexusFail) done({ ok: false, error: { kind: 'fail', ...e.nexusFail } });
  else done({ ok: false, error: describe(e) });
}
process.exit(0);
