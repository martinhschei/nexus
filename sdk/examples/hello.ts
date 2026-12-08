import { defineEndpoint } from '../index.js';

// An endpoint that touches no data: Nexus still provides auth, input validation, docs and tests.
export default defineEndpoint<{ name: string }, { greeting: string }>({
  route: '/hello',
  method: 'POST',
  role: ['web_user', 'integration'],
  summary: 'Greets the caller',
  input: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1 } } },
  output: { type: 'object', required: ['greeting'], properties: { greeting: { type: 'string' } } },
  handler: (ctx, { name }) => ({ greeting: `Hello ${name} from tenant ${ctx.caller.scope ?? 'all'}` })
});
