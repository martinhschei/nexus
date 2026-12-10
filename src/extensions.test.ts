import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tryExtension, type TryExtensionResult } from './extensions.js';

// Runs the real runner (as the container does) and the full try pipeline: bundle, inspect, validate, invoke, map failures.
const dir = fileURLToPath(new URL('../runner/', import.meta.url));
let child: ChildProcess;
let runnerUrl = '';

before(async () => {
  child = spawn(process.execPath, ['--permission', '--allow-worker', `--allow-fs-read=${dir}`, '--disable-warning=SecurityWarning', 'server.mjs'], { cwd: dir, env: { PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (d) => { const m = /listening (\d+)/.exec(String(d)); if (m) resolve(m[1]!); });
    child.on('exit', (c) => reject(new Error(`runner exited with ${c}`)));
  });
  runnerUrl = `http://127.0.0.1:${port}`;
});
after(() => { child.kill(); });

const run = (source: string, input?: unknown, as?: { role?: string; scope?: string }): Promise<TryExtensionResult> =>
  tryExtension({ runnerUrl, file: 'extensions/t.ts', source, input, ...(as ? { as } : {}) });

const hello = (handler = '(ctx, { name }) => ({ greeting: `Hello ${name} from ${ctx.caller.scope}` })', extra = '') => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint<{ name: string }, { greeting: string }>({
  route: '/hello', method: 'POST', role: ['web_user', 'integration'], summary: 'Greets',
  input: { type: 'object', required: ['name'], properties: { name: { type: 'string' } }, additionalProperties: false },
  output: { type: 'object', required: ['greeting'], properties: { greeting: { type: 'string' } } },${extra}
  handler: ${handler}
});`;

describe('try for extensions', () => {
  it('runs TypeScript that imports the SDK, as a default caller', async () => {
    const r = await run(hello(), { name: 'Ann' });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.result, { greeting: 'Hello Ann from sandbox' });
    assert.deepEqual(r.as, { role: 'web_user', scope: 'sandbox' });
    assert.equal(r.declaration && 'route' in r.declaration ? r.declaration.route : undefined, '/hello');
  });

  it('reports a syntax error with its line', async () => {
    const r = await run('import { defineEndpoint } from "@nexus/sdk";\nexport default defineEndpoint({ route: ;\n');
    assert.equal(r.ok, false);
    assert.equal(r.problems[0]?.code, 'extension_invalid');
    assert.equal(r.problems[0]?.location?.line, 2);
  });

  it('refuses imports other than the SDK', async () => {
    const r = await run(`import fs from 'node:fs';\n${hello('() => ({ greeting: String(fs) })')}`, { name: 'Ann' });
    assert.equal(r.problems[0]?.code, 'extension_invalid');
    assert.match(r.problems[0]?.detail ?? '', /@nexus\/sdk/);
  });

  it('names a mistyped declaration key and a missing one', async () => {
    const r = await run(hello().replace('summary:', 'sumary:'), { name: 'Ann' });
    assert.equal(r.problems[0]?.code, 'extension_invalid');
    const errors = r.problems[0]?.errors ?? [];
    assert.ok(errors.some((e) => e.field === 'summary' && e.rule === 'required'));
    assert.ok(errors.some((e) => e.field === 'sumary' && /did you mean "summary"/.test(e.hint ?? '')));
  });

  it('validates input against the declared schema before running', async () => {
    const r = await run(hello(), { nam: 'Ann' });
    assert.equal(r.problems[0]?.code, 'validation_failed');
    assert.ok(r.problems[0]?.errors?.some((e) => e.field === 'name'));
    assert.equal(r.logs.length, 0);
  });

  it('refuses a role the endpoint does not allow', async () => {
    const r = await run(hello(), { name: 'Ann' }, { role: 'service' });
    assert.equal(r.problems[0]?.code, 'permission_denied');
  });

  it('maps a thrown error to the TypeScript line and keeps the logs', async () => {
    const source = hello("(ctx) => {\n    ctx.log('before', { a: 1 });\n    console.log('about to fail');\n    throw new Error('boom');\n  }");
    const r = await run(source, { name: 'Ann' });
    const p = r.problems[0];
    assert.equal(p?.code, 'extension_failed');
    assert.match(p?.detail ?? '', /boom/);
    const throwLine = source.split('\n').findIndex((l) => l.includes("throw new Error('boom')")) + 1;
    assert.equal(p?.location?.line, throwLine);
    assert.deepEqual(r.logs.map((l) => l.message), ['before', 'about to fail']);
  });

  it('passes ctx.fail through with its own code and hint', async () => {
    const r = await run(hello("(ctx) => { throw ctx.fail('x_quota_exceeded', 'No more greetings', { hint: 'Try tomorrow' }); }"), { name: 'Ann' });
    assert.equal(r.problems[0]?.code, 'x_quota_exceeded');
    assert.equal(r.problems[0]?.hint, 'Try tomorrow');
  });

  it('flags output that breaks the declared schema and still shows it', async () => {
    const r = await run(hello('() => ({ greetin: "oops" })'), { name: 'Ann' });
    assert.equal(r.problems[0]?.code, 'extension_output_invalid');
    assert.deepEqual(r.result, { greetin: 'oops' });
    assert.ok(r.problems[0]?.errors?.some((e) => e.field === 'greeting'));
  });

  it('stops a slow handler at the declared timeout', async () => {
    const r = await run(hello('() => { for (;;) {} }', '\n  timeoutMs: 300,'), { name: 'Ann' });
    assert.equal(r.problems[0]?.code, 'extension_timeout');
  });
});
