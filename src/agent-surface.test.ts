import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { buildClient, buildGuide, buildOpenApi } from './agent-surface.js';
import { buildFrontendBrief } from './frontend-brief.js';
import type { ModelSpec } from './models/spec.js';

const specs: ModelSpec[] = [
  { name: 'customer', description: 'A company', fields: { name: { type: 'text', description: 'Name', required: true, examples: ['Acme'] }, tier: { type: 'enum', values: ['free', 'pro'], default: 'free', description: 'Tier' } } },
  { name: 'invoice', description: 'An invoice', fields: { customer: { ref: 'customer', description: 'Customer', required: true }, amount: { type: 'integer', description: 'Cents', min: 0 } } },
  { name: 'rate', description: 'Shared rate', tenancy: 'global', fields: { code: { type: 'text', description: 'Code', required: true } } }
];

test('the generated client is valid, strictly typed TypeScript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-client-'));
  try {
    await writeFile(join(dir, 'client.ts'), buildClient(specs));
    await writeFile(join(dir, 'use.ts'), [
      `import { createClient } from './client';`,
      `const c = createClient({ baseUrl: 'http://x', token: 't' });`,
      `export async function ok() {`,
      `  const made = await c.customer.create({ name: 'Acme' });`,
      `  const name: string = made.name;`,
      `  await c.invoice.create({ customer: made.id, amount: 5 });`,
      `  await c.customer.list({ filter: { tier: 'eq.pro' }, select: ['id', 'name'], limit: 5 });`,
      `  return name;`,
      `}`,
      `// @ts-expect-error tier must be free or pro`,
      `c.customer.create({ name: 'x', tier: 'gold' });`,
      `// @ts-expect-error name is required`,
      `c.customer.create({});`
    ].join('\n'));
    const program = ts.createProgram([join(dir, 'client.ts'), join(dir, 'use.ts')], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], types: [], skipLibCheck: true });
    const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    assert.deepEqual(diagnostics, []);
  } finally { await rm(dir, { recursive: true }); }
});

test('openapi describes every model, its rules and the problem schema', () => {
  const doc = buildOpenApi(specs, 'http://x') as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, { enum?: string[]; readOnly?: boolean }> }> } };
  assert.deepEqual(Object.keys(doc.paths['/api/v1/data/customer'] ?? {}).sort(), ['delete', 'get', 'patch', 'post']);
  assert.deepEqual(doc.components.schemas.CustomerInput?.required, ['name']);
  assert.deepEqual(doc.components.schemas.Customer?.properties?.tier?.enum, ['free', 'pro']);
  assert.equal(doc.components.schemas.Customer?.properties?.id?.readOnly, true);
  assert.equal(doc.components.schemas.Rate?.properties?.nexus_tenant_id, undefined);
  assert.ok(doc.components.schemas.Problem);
});

test('the frontend brief covers sign-in, conventions, errors and every model', () => {
  const brief = buildFrontendBrief([...specs, { name: 'note', description: 'A private note', fields: { body: { type: 'text', description: 'Body', required: true } }, access: { read: 'nexus_user_id = $caller' } }], 'http://nexus.test', true);
  for (const part of ['/api/v1/dev/token', 'Authorization: Bearer', 'Prefer: count=exact', 'newest first', '### customer', '"free" | "pro"', 'interface Invoice', 'id of a customer', 'Shared reference data', 'nexus_user_id = $caller', '## 5. Custom endpoints', `{"name":"Acme"}`]) {
    assert.ok(brief.includes(part), `brief is missing: ${part}`);
  }
});

test('stream is documented in the guide, brief, openapi and client', async () => {
  const live: ModelSpec[] = [specs[0] as ModelSpec, { name: 'task', description: 'A task', fields: { customer: { ref: 'customer', description: 'Customer', required: true } }, stream: { rooms: [{ ref: 'customer' }], events: ['create', 'update', 'delete'] } }];
  const guide = buildGuide(live, 'http://nexus.test', true);
  assert.ok(guide.includes('Live updates') && guide.includes('/api/v1/stream/ticket') && guide.includes('Last-Event-ID'));
  assert.ok(guide.includes('changes stream to `customer:{customer}`'));
  const brief = buildFrontendBrief(live, 'http://nexus.test', true);
  assert.ok(brief.includes('Streamed to: `customer:{customer}`') && brief.includes("client.subscribe(['customer:1']"));
  const doc = buildOpenApi(live, 'http://x') as { paths: Record<string, unknown> };
  assert.ok(doc.paths['/api/v1/stream'] && doc.paths['/api/v1/stream/ticket']);
  const dir = await mkdtemp(join(tmpdir(), 'nexus-client-'));
  try {
    await writeFile(join(dir, 'client.ts'), buildClient(live));
    await writeFile(join(dir, 'use.ts'), `import { createClient } from './client';\nconst c = createClient({ baseUrl: 'http://x', token: 't' });\nexport const stop: () => void = c.subscribe(['customer:1'], { onEvent: (e) => { const r: string = e.room; void r; } });\n`);
    const program = ts.createProgram([join(dir, 'client.ts'), join(dir, 'use.ts')], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], types: [], skipLibCheck: true });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
  } finally { await rm(dir, { recursive: true }); }
});

test('the guide tells an agent how to authenticate, discover, call and handle errors', () => {
  const guide = buildGuide(specs, 'http://nexus.test', true);
  for (const part of ['/api/v1/dev/token', '/api/v1/client.ts', 'Authorization: Bearer', '?tier=eq.pro', 'problem+json', '### customer', '### rate (shared, read-only)', `{"name":"Acme"}`]) {
    assert.ok(guide.includes(part), `guide is missing: ${part}`);
  }
});
