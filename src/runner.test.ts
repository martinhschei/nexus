import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Starts the runner exactly as the container does (node --permission, empty environment) and calls it over HTTP.
const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let base = '';

const endpoint = (handler: string, extra = '') =>
  `export default { kind: 'endpoint', route: '/t', method: 'POST', role: 'web_user', summary: 'test'${extra}, handler: ${handler} };`;

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });
  const text = await res.text();
  // /invoke streams NDJSON (start, db calls, result); the last line is the result.
  const lines = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
  return { status: res.status, body: lines[lines.length - 1] as Record<string, any>, lines };
}
const invoke = (code: string, input: unknown = {}, timeoutMs?: number) => post('/invoke', { code, input, caller: { sub: 'u1', role: 'web_user', scope: 't1' }, timeoutMs });

before(async () => {
  child = spawn(process.execPath, ['--permission', '--allow-worker', `--allow-fs-read=${dir}`, 'server.mjs'], { cwd: dir, env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]!); });
    child.on('exit', (c) => reject(new Error(`runner exited with ${c}`)));
  });
  base = `http://127.0.0.1:${port}`;
});
after(() => { child.kill(); });

describe('runner', () => {
  it('runs a handler with the caller and input', async () => {
    const r = await invoke(endpoint('(ctx, { name }) => ({ greeting: `Hello ${name} from ${ctx.caller.scope}` })'), { name: 'Ann' });
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.result, { greeting: 'Hello Ann from t1' });
    assert.equal(typeof r.body.duration_ms, 'number');
  });

  it('relays ctx.db calls to the caller (it has no database) and waits for the answer until the timeout', async () => {
    const r = await invoke(endpoint("(ctx) => ctx.db.ticket.list({ limit: 1 })"), {}, 300);
    assert.equal(r.body.error.kind, 'timeout');
    assert.deepEqual(r.lines.find((l) => l.t === 'db')?.call, { kind: 'op', model: 'ticket', method: 'list', args: [{ limit: 1 }] });
  });
  it('inspects the declaration without running the handler', async () => {
    const r = await post('/inspect', { code: endpoint('() => { throw new Error("must not run"); }', ", input: { type: 'object' }") });
    assert.equal(r.body.ok, true);
    assert.equal(r.body.declaration.route, '/t');
    assert.equal('handler' in r.body.declaration, false);
  });

  it('returns ctx.fail as a structured failure', async () => {
    const r = await invoke(endpoint("(ctx) => { ctx.fail('conflict', 'taken', { hint: 'pick another' }); }"));
    assert.equal(r.body.ok, false);
    assert.deepEqual({ kind: r.body.error.kind, code: r.body.error.code, hint: r.body.error.hint }, { kind: 'fail', code: 'conflict', hint: 'pick another' });
  });

  it('reports a thrown error with message and stack, and keeps logs', async () => {
    const r = await invoke(endpoint("(ctx) => { ctx.log('step 1', { a: 1 }); console.log('hello', 2); throw new TypeError('boom'); }"));
    assert.equal(r.body.error.kind, 'throw');
    assert.equal(r.body.error.name, 'TypeError');
    assert.match(r.body.error.message, /boom/);
    assert.deepEqual(r.body.logs, [{ message: 'step 1', data: { a: 1 } }, { message: 'hello 2' }]);
  });

  it('stops an endless loop at the timeout and stays usable', async () => {
    const r = await invoke(endpoint('() => { for (;;) {} }'), {}, 300);
    assert.equal(r.body.error.kind, 'timeout');
    assert.equal((await invoke(endpoint('() => 1'))).body.result, 1);
  });

  it('stops runaway memory use', async () => {
    const r = await invoke(endpoint('() => { const a = []; for (;;) a.push(new Array(1e6).fill(1)); }'), {}, 10000);
    assert.equal(r.body.error.kind, 'memory');
  });

  it('reports a promise that never settles', async () => {
    const r = await invoke(endpoint('() => new Promise(() => {})'));
    assert.equal(r.body.error.kind, 'crash');
  });

  it('reports syntax errors and a missing default export', async () => {
    assert.equal((await invoke('export default {')).body.error.kind, 'invalid_code');
    assert.equal((await invoke('export const x = 1;')).body.error.kind, 'invalid_declaration');
  });

  it('rejects non-JSON and oversized output', async () => {
    assert.equal((await invoke(endpoint('() => () => 1'))).body.error.kind, 'bad_output');
    assert.equal((await invoke(endpoint("() => 'x'.repeat(2e6)"))).body.error.kind, 'bad_output');
  });

  it('gives handlers no filesystem, processes, environment or network', async () => {
    const probe = `import fs from 'node:fs'; import cp from 'node:child_process';
      export default { kind: 'endpoint', route: '/t', method: 'POST', role: 'web_user', summary: 'probe', handler: () => {
        const out = { env: Object.keys(process.env), fetch: typeof fetch };
        try { fs.readFileSync('${fileURLToPath(new URL('../package.json', import.meta.url)).replace(/\\/g, '/')}'); out.read = 'allowed'; } catch (e) { out.read = e.code; }
        try { fs.writeFileSync('x.txt', 'x'); out.write = 'allowed'; } catch (e) { out.write = e.code; }
        try { cp.execSync('echo hi'); out.exec = 'allowed'; } catch (e) { out.exec = e.code; }
        return out;
      } };`;
    const r = await invoke(probe);
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.deepEqual(r.body.result, { env: [], fetch: 'undefined', read: 'ERR_ACCESS_DENIED', write: 'ERR_ACCESS_DENIED', exec: 'ERR_ACCESS_DENIED' });
  });

  it('answers bad requests clearly', async () => {
    assert.equal((await post('/invoke', { input: 1 })).status, 400);
    assert.equal((await post('/nope', {})).status, 404);
  });
});
