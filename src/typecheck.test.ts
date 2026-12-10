import { test } from 'node:test';
import assert from 'node:assert/strict';
import { typecheckExtension } from './typecheck.js';
import type { ModelSpec } from './models/spec.js';

const specs = [
  { name: 'task', description: 't', fields: { title: { type: 'text', description: 'Title', required: true }, done: { type: 'boolean', description: 'Done' }, status: { type: 'enum', values: ['open', 'done'], description: 'Status' }, project: { ref: 'project', description: 'Project' } } },
  { name: 'project', description: 'p', fields: { name: { type: 'text', description: 'Name' } } }
] as unknown as ModelSpec[];

const file = (body: string) => `import { defineEndpoint } from '@nexus/sdk';
export default defineEndpoint({
  route: '/t', method: 'POST', role: 'web_user', summary: 's', access: { task: ['read', 'update'] },
  async handler(ctx) {
${body}
  }
});
`;
const check = (body: string, models = specs) => typecheckExtension(file(body), 'extensions/t.ts', models);

test('a correct extension passes, including console and typed rows', async () => {
  assert.deepEqual(await check(`    console.log('hi');
    const open = await ctx.db.task.list({ where: { status: 'open' } });
    for (const t of open) await ctx.db.task.update(t.id, { done: true, status: 'done' });
    return { n: open.length, first: open[0]?.title };`), []);
});

test('a wrong model name, field name or value type is reported with a line and a suggestion', async () => {
  const model = await check('    return ctx.db.taks.list();');
  assert.equal(model[0]?.code, 'extension_type_error');
  assert.equal(model[0]?.suggestion, 'task');
  assert.equal(model[0]?.location?.line, 5);

  const field = await check('    const t = await ctx.db.task.get("1"); return t?.titel;');
  assert.equal(field[0]?.suggestion, 'title');

  const where = await check('    return ctx.db.task.list({ where: { titel: "x" } });');
  assert.equal(where[0]?.suggestion, 'title');

  const value = await check('    return ctx.db.task.update("1", { done: "yes" });');
  assert.match(value[0]?.detail ?? '', /string/);

  const status = await check('    return ctx.db.task.create({ title: "a", status: "doing" });');
  assert.equal(status.length, 1);
});

test('without models ctx.db is untyped, and syntax-level misuse of ctx is still caught', async () => {
  assert.deepEqual(await check('    return ctx.db.anything.list();', []), []);
  const bad = await check('    return ctx.nope();', []);
  assert.equal(bad[0]?.code, 'extension_type_error');
});
