import { defineEndpoint } from '../index.js';

// Several writes in one transaction and a business rule.
export default defineEndpoint<{ project: string }, { closed: number }>({
  route: '/close-project',
  method: 'POST',
  role: 'web_user',
  summary: 'Closes a project and all its open tasks',
  input: { type: 'object', required: ['project'], properties: { project: { type: 'string' } } },
  output: { type: 'object', required: ['closed'], properties: { closed: { type: 'integer' } } },
  async handler(ctx, { project }) {
    const found = await ctx.db.project!.get(project);
    if (!found) throw ctx.fail('not_found', `No project ${project}`, { hint: 'List projects with GET /api/v1/data/project' });
    if (found.status === 'closed') throw ctx.fail('x_already_closed', 'The project is already closed');

    return ctx.tx(async ({ db }) => {
      const open = await db.task!.list({ where: { project, status: { neq: 'done' } } });
      for (const task of open) await db.task!.update(task.id, { status: 'done' });
      await db.project!.update(project, { status: 'closed' });
      return { closed: open.length };
    });
  }
});
