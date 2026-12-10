import { isTenant } from './models/compile.js';
import { USER_REF, normalize, type FieldSpec, type ModelSpec } from './models/spec.js';
import { CATALOG } from './problem.js';
import { isEndpoint, type Declaration } from './extensions.js';

// Everything an agent needs to build a frontend against the running service, generated from the stored models.
export function exampleValue(f: FieldSpec): unknown {
  if (f.examples?.length) return f.examples[0];
  if (f.default !== undefined) return f.default;
  if (f.ref === USER_REF) return '00000000-0000-4000-8000-000000000000';
  if (f.ref !== undefined) return 1;
  switch (f.type) {
    case 'integer': return f.min ?? 1;
    case 'decimal': return f.min ?? 1.5;
    case 'boolean': return true;
    case 'date': return '2026-01-01';
    case 'timestamp': return '2026-01-01T00:00:00Z';
    case 'email': return 'user@example.com';
    case 'url': return 'https://example.com';
    case 'json': return {};
    case 'enum': return f.values?.[0];
    default: return 'text'.padEnd(f.minLength ?? 1, 'x');
  }
}

// Fields a client must send: required and without a default.
export const requiredFields = (spec: ModelSpec): string[] =>
  Object.entries(spec.fields).filter(([, f]) => f.required && f.default === undefined).map(([name]) => name);

export function exampleInput(spec: ModelSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of requiredFields(spec)) out[name] = exampleValue(spec.fields[name] as FieldSpec);
  return out;
}

function fieldSchema(f: FieldSpec): Record<string, unknown> {
  const base: Record<string, unknown> = { description: f.description };
  if (f.ref === USER_REF) return { ...base, type: 'string', format: 'uuid', description: `${f.description} (id of a user; list members with GET /api/v1/users)` };
  if (f.ref !== undefined) return { ...base, type: 'integer', description: `${f.description} (id of a ${f.ref})` };
  switch (f.type) {
    case 'integer': return { ...base, type: 'integer', ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.max !== undefined ? { maximum: f.max } : {}) };
    case 'decimal': return { ...base, type: 'number', ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.max !== undefined ? { maximum: f.max } : {}) };
    case 'boolean': return { ...base, type: 'boolean' };
    case 'date': return { ...base, type: 'string', format: 'date' };
    case 'timestamp': return { ...base, type: 'string', format: 'date-time' };
    case 'json': return base;
    case 'enum': return { ...base, type: 'string', enum: f.values };
    default: return {
      ...base, type: 'string',
      ...(f.type === 'email' ? { format: 'email' } : {}), ...(f.type === 'url' ? { format: 'uri' } : {}),
      ...(f.minLength !== undefined ? { minLength: f.minLength } : {}), ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}), ...(f.pattern !== undefined ? { pattern: f.pattern } : {})
    };
  }
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export function buildOpenApi(specsRaw: ModelSpec[], serverUrl: string, allExts: Declaration[] = []): Record<string, unknown> {
  const exts = allExts.filter(isEndpoint);
  const specs = specsRaw.map(normalize);
  const schemas: Record<string, unknown> = {
    Problem: {
      type: 'object', required: ['code', 'title', 'detail', 'hint'],
      description: 'RFC 9457 problem. Branch on `code`; `hint` says how to fix it; `errors` lists per-field problems.',
      properties: {
        code: { type: 'string', enum: Object.keys(CATALOG) }, title: { type: 'string' }, detail: { type: 'string' }, hint: { type: 'string' },
        suggestion: { type: 'string' }, status: { type: 'integer' }, request_id: { type: 'string' },
        errors: { type: 'array', items: { type: 'object', properties: { field: { type: 'string' }, rule: { type: 'string' }, message: { type: 'string' }, hint: { type: 'string' } } } }
      }
    }
  };
  const paths: Record<string, unknown> = {};
  const problem = (description: string) => ({ description, content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } } });
  const errors = { '401': problem('Missing or invalid token'), '403': problem('Not allowed'), '409': problem('Conflict (unique value or still referenced)'), '422': problem('Validation failed; see errors[]') };

  for (const spec of specs) {
    const name = cap(spec.name);
    const tenant = isTenant(spec);
    const row: Record<string, unknown> = { id: { type: 'integer', readOnly: true } };
    if (tenant) row.nexus_tenant_id = { type: 'string', format: 'uuid', readOnly: true, description: 'Owner tenant; set by Nexus from your token' };
    row.nexus_user_id = { type: 'string', format: 'uuid', readOnly: true, description: 'Creator (Nexus user id); set by Nexus from your token' };
    row.external_id = { type: ['string', 'null'], description: 'Your own identifier for this row (optional)' };
    const input: Record<string, unknown> = { external_id: row.external_id };
    for (const [field, f] of Object.entries(spec.fields)) { row[field] = fieldSchema(f); input[field] = fieldSchema(f); }
    row.created_at = { type: 'string', format: 'date-time', readOnly: true };
    row.updated_at = { type: 'string', format: 'date-time', readOnly: true };
    schemas[name] = { type: 'object', description: spec.description, properties: row };
    schemas[`${name}Input`] = { type: 'object', additionalProperties: false, properties: input, example: exampleInput(spec), ...(requiredFields(spec).length ? { required: requiredFields(spec) } : {}) };

    const filters = ['id', ...Object.keys(spec.fields), 'created_at', 'updated_at'].map((field) => ({
      name: field, in: 'query', required: false, schema: { type: 'string' }, description: `Filter: ${field}=eq.<value> (also neq, gt, gte, lt, lte, like, in.(a,b), is.null)`
    }));
    const list = [
      { name: 'select', in: 'query', schema: { type: 'string' }, description: 'Columns, e.g. select=id,name' },
      { name: 'order', in: 'query', schema: { type: 'string' }, description: 'e.g. order=created_at.desc' },
      { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 1000 }, description: 'Page size (server maximum 1000)' },
      { name: 'offset', in: 'query', schema: { type: 'integer' } }
    ];
    const idParam = { name: 'id', in: 'query', required: true, schema: { type: 'string' }, description: 'Row to change, as id=eq.<id>' };
    const body = { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}Input` } } } };
    const rowsOf = { type: 'array', items: { $ref: `#/components/schemas/${name}` } };
    paths[`/api/v1/data/${spec.name}`] = {
      get: { operationId: `list${name}`, summary: `List ${spec.name}`, description: spec.description, parameters: [...list, ...filters], responses: { '200': { description: 'Rows (Content-Range header has the total when requested with Prefer: count=exact)', content: { 'application/json': { schema: rowsOf } } }, ...errors } },
      post: { operationId: `create${name}`, summary: `Create ${spec.name}`, requestBody: body, responses: { '201': { description: 'The created row', content: { 'application/json': { schema: rowsOf } } }, ...errors } },
      patch: { operationId: `update${name}`, summary: `Update ${spec.name}`, parameters: [idParam], requestBody: { ...body, content: { 'application/json': { schema: { type: 'object', properties: input } } } }, responses: { '200': { description: 'The updated rows', content: { 'application/json': { schema: rowsOf } } }, ...errors } },
      delete: { operationId: `delete${name}`, summary: `Delete ${spec.name}`, parameters: [idParam], responses: { '204': { description: 'Deleted' }, ...errors } }
    };
  }

  paths['/api/v1/stream'] = { get: {
    operationId: 'stream', summary: 'Live updates (Server-Sent Events)',
    description: 'Subscribe to rooms: `<model>:<id>` (you must be able to read that row), `tenant`, or `user:<your id>`. Events: `<model>.created|updated|deleted` with data {model,id,op,room,row?}. `row` only if you may read it. Resume with `Last-Event-ID`. Browsers: use `ticket`.',
    parameters: [
      { name: 'room', in: 'query', required: false, schema: { type: 'string' }, description: 'Comma-separated rooms, max 20. Required unless `ticket` is given.' },
      { name: 'ticket', in: 'query', required: false, schema: { type: 'string' }, description: 'Single-use ticket from POST /api/v1/stream/ticket (for EventSource).' },
      { name: 'after', in: 'query', required: false, schema: { type: 'integer' }, description: 'Replay events after this id.' }
    ],
    responses: { '200': { description: 'text/event-stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }, ...errors }
  } };
  paths['/api/v1/stream/ticket'] = { post: {
    operationId: 'streamTicket', summary: 'Single-use stream ticket for browsers',
    requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rooms'], properties: { rooms: { type: 'array', items: { type: 'string' } } } } } } },
    responses: { '200': { description: 'Ticket valid for 30 seconds', content: { 'application/json': { schema: { type: 'object', properties: { ticket: { type: 'string' }, expires_in: { type: 'integer' }, use: { type: 'string' } } } } } }, ...errors }
  } };
  paths['/api/v1/events'] = { post: {
    operationId: 'publishEvent', summary: 'Publish a named event into a room (service or admin token only)',
    requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['tenant', 'room', 'type'], properties: { tenant: { type: 'string', description: 'Scope identifier of the tenant' }, room: { type: 'string', description: '<model>:<id>, tenant or user:<id>' }, type: { type: 'string', description: 'Event name like import.finished' }, data: { type: 'object', description: 'At most 8 KB' } } } } } },
    responses: { '201': { description: 'Published', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' }, room: { type: 'string' }, type: { type: 'string' }, source: { type: 'string' } } } } } }, ...errors }
  } };

  for (const d of exts) {
    const roles = Array.isArray(d.role) ? d.role : [d.role];
    const op: Record<string, unknown> = {
      operationId: `x${d.route.replace(/[^a-z0-9]+(.)?/gi, (_m, c: string | undefined) => (c ?? '').toUpperCase())}${cap(d.method.toLowerCase())}`,
      summary: d.summary, description: `${d.description ?? ''}\n\nCustom endpoint. Allowed roles: ${roles.join(', ')}.`.trim(),
      responses: { '200': { description: 'The endpoint result', content: { 'application/json': { schema: d.output ?? {} } } }, ...errors }
    };
    if (d.method === 'GET') op.parameters = Object.entries((d.input?.properties as Record<string, unknown> | undefined) ?? {}).map(([name, schema]) => ({ name, in: 'query', required: ((d.input?.required as string[] | undefined) ?? []).includes(name), schema }));
    else if (d.input) op.requestBody = { required: true, content: { 'application/json': { schema: d.input } } };
    paths[`/api/v1/x${d.route}`] = { ...(paths[`/api/v1/x${d.route}`] as object | undefined), [d.method.toLowerCase()]: op };
  }

  return {
    info: { title: 'Nexus API', version: '1', description: 'Generated from the stored models. Start with GET /api/v1/guide. Errors are problem+json with a hint.' },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    paths,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }, schemas }
  };
}

const TS_TYPE: Record<string, string> = { integer: 'number', decimal: 'number', boolean: 'boolean', json: 'unknown' };
const tsType = (f: FieldSpec): string => (f.ref === USER_REF ? 'string' : f.ref !== undefined ? 'number' : f.type === 'enum' ? (f.values ?? []).map((v) => JSON.stringify(v)).join(' | ') || 'string' : (TS_TYPE[f.type ?? 'text'] ?? 'string'));

// A dependency-free typed client (fetch only). Errors throw NexusError carrying the problem.
export function buildClient(specsRaw: ModelSpec[]): string {
  const specs = specsRaw.map(normalize);
  const out: string[] = [`// Generated by Nexus from the stored models. Do not edit; fetch it again from /api/v1/client.ts.`, ''];
  out.push(`export interface Problem { code: string; title: string; detail: string; hint: string; suggestion?: string; status?: number; request_id?: string; errors?: Array<{ field: string; rule?: string; message: string; hint?: string }> }`);
  out.push(`export class NexusError extends Error { constructor(readonly problem: Problem) { super(\`\${problem.code}: \${problem.detail} (\${problem.hint})\`); } }`);
  out.push(`export type Filter<T> = { [K in keyof T]?: string }; // e.g. { tier: 'eq.pro' }; see the guide for operators`);
  out.push(`export interface ListOptions<T> { filter?: Filter<T>; select?: Array<keyof T & string>; order?: string; limit?: number; offset?: number }`);
  out.push(`/** One live update. \`row\` is present only when this user may read it; otherwise fetch the row by id. Deletes carry the id only. */`);
  out.push(`export interface StreamEvent { eventId: string; type: string; model: string; id?: number | string; op?: 'create' | 'update' | 'delete'; room: string; row?: Record<string, unknown>; source?: 'system' | 'extension'; data?: Record<string, unknown>; at?: string; request_id?: string }`, '');
  for (const spec of specs) {
    const name = cap(spec.name);
    const required = new Set(requiredFields(spec));
    out.push(`/** ${spec.description} */`, `export interface ${name} {`, `  id: number;`);
    if (isTenant(spec)) out.push(`  nexus_tenant_id: string;`);
    out.push(`  nexus_user_id: string;`);
    out.push(`  external_id: string | null;`);
    for (const [field, f] of Object.entries(spec.fields)) out.push(`  /** ${f.description} */`, `  ${field}${f.required ? '' : '?'}: ${tsType(f)}${f.required ? '' : ' | null'};`);
    out.push(`  created_at: string;`, `  updated_at: string;`, `}`, '');
    out.push(`export interface ${name}Input {`, `  external_id?: string;`);
    for (const [field, f] of Object.entries(spec.fields)) out.push(`  ${field}${required.has(field) ? '' : '?'}: ${tsType(f)}${required.has(field) ? '' : ' | null'};`);
    out.push(`}`, '');
  }
  out.push(`export function createClient(options: { baseUrl: string; token: string | (() => string | Promise<string>) }) {`);
  out.push(`  async function call<T>(method: string, model: string, query: Record<string, string> = {}, body?: unknown): Promise<T> {`);
  out.push(`    const token = typeof options.token === 'function' ? await options.token() : options.token;`);
  out.push(`    const qs = new URLSearchParams(query).toString();`);
  out.push(`    const res = await fetch(\`\${options.baseUrl}/api/v1/data/\${model}\${qs ? '?' + qs : ''}\`, {`);
  out.push(`      method, headers: { authorization: \`Bearer \${token}\`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {})`);
  out.push(`    });`);
  out.push(`    if (!res.ok) throw new NexusError((await res.json()) as Problem);`);
  out.push(`    return (res.status === 204 ? undefined : await res.json()) as T;`);
  out.push(`  }`);
  out.push(`  function query<T>(o: ListOptions<T> = {}): Record<string, string> {`);
  out.push(`    return { ...(o.filter as Record<string, string> | undefined), ...(o.select ? { select: o.select.join(',') } : {}), ...(o.order ? { order: o.order } : {}), ...(o.limit !== undefined ? { limit: String(o.limit) } : {}), ...(o.offset !== undefined ? { offset: String(o.offset) } : {}) };`);
  out.push(`  }`);
  out.push(`  /** Live updates: one connection for all rooms, reconnects with a fresh token and resumes after the last event. Returns a function that stops it. */`);
  out.push(`  function subscribe(rooms: string[], handlers: { onEvent: (e: StreamEvent) => void; onReset?: () => void; onLeft?: (room: string) => void; onError?: (error: unknown) => void }): () => void {`);
  out.push(`    let stopped = false;`);
  out.push(`    let last = 0;`);
  out.push(`    let abort: AbortController | undefined;`);
  out.push(`    (async () => {`);
  out.push(`      let delay = 1000;`);
  out.push(`      while (!stopped) {`);
  out.push(`        try {`);
  out.push(`          const token = typeof options.token === 'function' ? await options.token() : options.token;`);
  out.push(`          abort = new AbortController();`);
  out.push(`          const res = await fetch(options.baseUrl + '/api/v1/stream?room=' + encodeURIComponent(rooms.join(',')), { headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream', ...(last ? { 'last-event-id': String(last) } : {}) }, signal: abort.signal });`);
  out.push(`          if (!res.ok) { const p = (await res.json()) as Problem; if (res.status === 404 || res.status === 422 || res.status === 403) { handlers.onError?.(new NexusError(p)); return; } throw new NexusError(p); }`);
  out.push(`          delay = 1000;`);
  out.push(`          const reader = (res.body as ReadableStream<Uint8Array>).getReader();`);
  out.push(`          const decoder = new TextDecoder();`);
  out.push(`          let buffer = '';`);
  out.push(`          for (;;) {`);
  out.push(`            const { done, value } = await reader.read();`);
  out.push(`            if (done) break;`);
  out.push(`            buffer += decoder.decode(value, { stream: true });`);
  out.push(`            let at: number;`);
  out.push(`            while ((at = buffer.indexOf('\\n\\n')) >= 0) {`);
  out.push(`              const block = buffer.slice(0, at);`);
  out.push(`              buffer = buffer.slice(at + 2);`);
  out.push(`              let id = ''; let type = ''; let data = '';`);
  out.push(`              for (const line of block.split('\\n')) { if (line.startsWith('id: ')) id = line.slice(4); else if (line.startsWith('event: ')) type = line.slice(7); else if (line.startsWith('data: ')) data += line.slice(6); }`);
  out.push(`              if (type === 'reset') { handlers.onReset?.(); continue; }`);
  out.push(`              if (type === 'left') { handlers.onLeft?.((JSON.parse(data) as { room: string }).room); continue; }`);
  out.push(`              if (!id || !data || Number(id) <= last) continue;`);
  out.push(`              last = Number(id);`);
  out.push(`              const d = JSON.parse(data) as Omit<StreamEvent, 'eventId' | 'type'>;`);
  out.push(`              handlers.onEvent({ eventId: id, type, ...d });`);
  out.push(`            }`);
  out.push(`          }`);
  out.push(`        } catch (error) { if (stopped) return; handlers.onError?.(error); }`);
  out.push(`        await new Promise((r) => setTimeout(r, delay));`);
  out.push(`        delay = Math.min(delay * 2, 15000);`);
  out.push(`      }`);
  out.push(`    })();`);
  out.push(`    return () => { stopped = true; abort?.abort(); };`);
  out.push(`  }`);
  out.push(`  return {`);
  out.push(`    subscribe,`);
  for (const spec of specs) {
    const name = cap(spec.name);
    out.push(`    ${spec.name}: {`);
    out.push(`      list: (options?: ListOptions<${name}>) => call<${name}[]>('GET', '${spec.name}', query(options)),`);
    out.push(`      create: async (input: ${name}Input) => ((await call<${name}[]>('POST', '${spec.name}', {}, input))[0] as ${name}),`);
    out.push(`      update: async (id: number, patch: Partial<${name}Input>) => ((await call<${name}[]>('PATCH', '${spec.name}', { id: \`eq.\${id}\` }, patch))[0] as ${name} | undefined),`);
    out.push(`      remove: (id: number) => call<void>('DELETE', '${spec.name}', { id: \`eq.\${id}\` })`);
    out.push(`    },`);
  }
  out.push(`  };`, `}`, '');
  return out.join('\n');
}

// Room names a model's changes are pushed to, as readable patterns for guides and briefs.
export function describeRooms(spec: ModelSpec): string[] {
  return (spec.stream?.rooms ?? []).map((room) => {
    if ('ref' in room) return `\`${spec.fields[room.ref]?.ref}:{${room.ref}}\` (the ${spec.fields[room.ref]?.ref} this row points at)`;
    if ('self' in room) return `\`${spec.name}:{id}\` (the row's own room)`;
    if ('tenant' in room) return '`tenant` (everyone in the tenant)';
    return `\`user:{${room.user}}\` (only that user)`;
  });
}

export function describeEmits(spec: ModelSpec): string {
  const list = (spec.stream?.emit ?? []).map((e) => `\`${e.name}\` (to ${describeRooms({ ...spec, stream: { rooms: [e.room] } } as ModelSpec)[0]}${e.data?.length ? `, data: ${e.data.join(', ')}` : ''})`);
  return list.length ? ` Named events: ${list.join('; ')}.` : '';
}

const LIVE_GUIDE = (baseUrl: string): string[] => [
  '### Live updates (stream)', '',
  'To push changes to people who are watching something (a board, an order, a feed, a price), add `"stream"` to the model whose changes should be pushed. No code, no extension. A **room** is a row, named `<model name>:<id>`: `project:7`, `order:5`, `ticker:3` (a model called `pb_project` gives `pb_project:7`); or the keyword `tenant`, or `user:<id>`. Events are named `<model name>.created|updated|deleted` in the same way. You may join a room if you can read that row (the model\'s `access` rules decide), so authentication is the same as everywhere else.',
  '`"stream": {"rooms": [{"ref": "project"}], "events": ["create","update","delete"]}` (`events` is optional; default all three). In `{"ref": "project"}` the value is the **name of the ref field** on this model (a field `project` that points at the project model), not a model name.',
  '',
  '| You want | Room | Add to the model that changes |',
  '| --- | --- | --- |',
  '| Changes of children under a parent (tasks on a project, messages in a conversation, comments on a post) | the parent row, e.g. `project:7` | `{"ref": "project"}` (a required `ref` field) |',
  '| Changes of one row (an order\'s status, a document) | the row itself, e.g. `order:5` | `{"self": true}` |',
  '| A feed or notice for everyone in the tenant | `tenant` | `{"tenant": true}` |',
  '| Notifications for one person | `user:<their id>` | `{"user": "assignee"}` (a `ref: "user"` field) |',
  '| Reference data like prices, shared by all tenants | the row, e.g. `ticker:3` | a global model with `{"self": true}` |',
  '',
  'Several rooms may be listed, and several models may feed one room (tasks and comments both into `project:7`). A group is a model whose `access` rule checks a membership model; its members join `group:<id>`. A chat is a `conversation` model plus a `message` model with `{"ref": "conversation"}`. **Membership-based rooms:** a member can join `conversation:<id>` only once they can read that conversation row, so a client should first open its personal room (`{"user": "person"}` on a membership model whose `person` is a `ref: "user"` field, joined as `user:<their id>`) to be told when it is added, then subscribe to the conversation. A user\'s own id is `nexus_user_id` on any row they created.',
  `**Subscribe:** \`GET ${baseUrl}/api/v1/stream?room=project:7,tenant\` with the bearer token (Server-Sent Events, up to 20 rooms per connection; use one connection for all rooms). A room you cannot read answers 404. Frames: \`id: <n>\`, \`event: task.created|updated|deleted\`, \`data: {model, id, op, room, row?}\`. **\`row\` is present only if this subscriber may read it**; otherwise only the id arrives and the client should GET the row, which then decides. Deletes carry only the id. A row that moves to another room is an \`updated\` in the new room and a \`deleted\` in the old one.`,
  `**Browsers** cannot send headers with \`EventSource\`: \`POST ${baseUrl}/api/v1/stream/ticket\` with \`{"rooms":["project:7"]}\` returns a single-use \`ticket\` (valid 30 s); open \`${baseUrl}/api/v1/stream?ticket=<ticket>\`. The typed client's \`subscribe(rooms, handlers)\` does this, reconnects and resumes for you.`,
  '**Reliability:** events are written in the same transaction as the change (a rollback sends nothing) and kept 24 hours. On reconnect send `Last-Event-ID` (EventSource does it itself) to receive what was missed; an `event: reset` means too much was missed, so refetch. Treat events as at-least-once and dedupe by `id`. Other events: `left` (you can no longer read a room), `auth_expired` (reconnect with a new token), `overflow` (too slow, reconnect). Limit: 20 open streams per user.',
  'Do not write an extension or polling for this.', '',
  '**Named events (system-sent).** Row events say "something changed". When the app needs to say something specific ("task completed", "order shipped"), declare a named event in `stream.emit`; Nexus sends it when the change matches, with no code:',
  '`"stream": {"emit": [{"name": "task.completed", "on": "update", "when": "old.status <> \'done\' AND new.status = \'done\'", "room": {"ref": "project"}, "data": ["title", "status"]}]}` (`rooms` may then be omitted).',
  '`name`: `<thing>.<what happened>`, lower case, not `<this model>.created|updated|deleted`. `on`: `create`, `update` or `delete`. `when` (optional): a condition on this one row, written with `old.<field>` and `new.<field>` (`old` does not exist on create, `new` not on delete; no subqueries). `room`: same choices as `rooms`. `data`: the fields to include (default none; never sensitive fields). Subscribers receive `event: task.completed`, `data: {type, room, model, id, source: "system", data: {title, status}}`. **Every member of the room receives `data`**, so list only fields all of them may see. One safety net: if the emitting model has `access.read` rules, members who cannot read that row get `data: null` and `data_withheld: true` (events about deleted rows on such models therefore carry no data). For anything a condition on one row cannot say, use an extension (`ctx.emit`). Users cannot publish events. A trusted backend (cron job, webhook receiver) can publish with a `service` or `admin` token: `POST /api/v1/events {"tenant":"<scope identifier>","room":"project:7","type":"import.finished","data":{}}` (data max 8 KB, 120 per minute, the room must exist in that tenant).', ''
];

export function buildGuide(specsRaw: ModelSpec[], baseUrl: string, development: boolean, allExts: Declaration[] = []): string {
  const exts = allExts.filter(isEndpoint);
  const specs = specsRaw.map(normalize);
  const first = specs[0];
  const lines: string[] = [
    '# Nexus API guide', '',
    'Nexus is a ready-made backend. You use it over HTTP; you do not run or change it. Every model below is a REST resource with validation, tenant isolation and audit built in.', '',
    '## 0. What you produce: the manifest', '',
    'Your deliverable is a **manifest**: a folder of plain files that, together with Nexus, is the complete application. You write it from the customer\'s needs, check it against Nexus, and commit it to a repo. A fresh Nexus plus the same folder rebuilds the same app.', '',
    '```',
    'my-app/',
    '  nexus.manifest.json   {"name":"my-app","contract":1}  (app name and format version)',
    '  models/<name>.json    one data model per file; <name> equals the model "name" (see section 5)',
    '  tests/<name>.json     one saved test per file, with a "name" (see section 5)',
    '  extensions/<name>.ts  optional custom endpoints in TypeScript (see section 6)',
    '```',
    '- **models** say what data the app has. Nexus builds tables, REST endpoints, permissions and tenant isolation from them; you cannot write SQL, grants or schema names.',
    '- **tests** are requests with expected results, replayed on a throwaway copy of the database by every check. Always add tests for the behaviour the customer asked for, including tenant isolation.',
    `- Loop: write the files, then \`nexus push <dir> --url ${baseUrl} --token <admin token> --mode check\` until \`ok\`, then \`--mode apply\`, then commit the folder. Use \`/api/v1/try\` to explore a request without storing anything, and turn good cases into tests.`,
    '- Rules and event mappings are not part of the manifest yet; do not invent files for them.', '',
    '## 1. Authenticate', '',
    development
      ? `Development: \`GET ${baseUrl}/api/v1/dev/token?role=web_user&scope=<tenant>\` returns \`{token}\`. Use a different \`scope\` to see tenant isolation, and a different \`sub=<name>\` for each person (default \`dev-user\`). A person belongs to one tenant: reusing a \`sub\` with another \`scope\` gives 403, so use \`sub=alice\` in one tenant only. (Roles: web_user, integration, service.)`
      : 'Send an access token from your identity provider (RS256/ES256 JWT; Nexus only verifies the signature). It must carry: `aud` = the configured audience, a role claim naming exactly one of web_user, integration, service, admin (default claim `roles`), and for web_user/integration a tenant claim (default `tenant`). Errors say which of these is missing.',
    'Send it on every call: `Authorization: Bearer <token>`. The tenant comes from the token; never send `nexus_tenant_id` or `nexus_user_id`. Nexus maps the token\'s provider+`sub` to its own user id (a uuid, created on first sight); that id is what appears as the actor everywhere inside Nexus, so a provider only needs `sub` to be unique per provider.', '',
    '## 2. Discover', '',
    `- \`GET ${baseUrl}/api/v1/models\` lists models, fields, rules and endpoints.`,
    `- \`GET ${baseUrl}/api/v1/frontend.md\` is a one-page brief for building a UI: sign-in, conventions, paging, errors, and every model with fields, rules, who sees what and example calls. Give this to the agent that builds the frontend.`,
    `- \`GET ${baseUrl}/api/v1/openapi.json\` is the OpenAPI 3 document.`,
    `- \`GET ${baseUrl}/api/v1/client.ts\` is a typed TypeScript client (fetch only). Prefer it for frontends.`,
    `- \`GET ${baseUrl}/api/v1/problems\` lists every error code and its fix.`, '',
    '## 3. Use', '',
    '**Query with the data API first, before you write any custom endpoint.** Every model already has list, get, create, update and delete, with filters, sorting, paging, column selection and embedded related rows. Rows are limited to the tenant and to the model\'s `access` rules by the database, so most "give me my X with its Y" needs are one request: `GET /api/v1/data/todo?select=*,todo_read(*)&order=created_at.desc`. Test the query with `/api/v1/try` (or `as.user` saved tests) and save it as a test. Write an extension only if the result cannot be expressed this way (computation, several writes that must succeed together, calls to other systems), and say in its `description` why the data API was not enough. The frontend can call the data API directly; no endpoint is needed for it.', '',
    'Per model: `GET /api/v1/data/<model>` (list), `POST` (create), `PATCH ?id=eq.<id>` (update), `DELETE ?id=eq.<id>`.',
    '- Filter: `?tier=eq.pro` (operators: eq, neq, gt, gte, lt, lte, like, in.(a,b), is.null). Combine with `&`.',
    '- Select columns: `?select=id,name`. Sort: `?order=name.asc`. Without `order`, lists are newest first (`created_at.desc`), so do not add it.',
    '- **Paging:** `?limit=20&offset=40` returns rows 41-60. A list never returns more than 1000 rows, and without `limit` you silently get at most 1000, so always send `limit` for lists that can grow. For a total (page count), send the header `Prefer: count=exact`; the response then carries `Content-Range: 40-59/137` (137 = total). Order is stable (newest first, ties broken by id), but offsets drift if rows are added while someone pages; for an endless feed, filter on the last row seen instead: `?created_at=lt.<last created_at>&limit=20`.',
    '- Writes return the stored row(s) as a JSON **array** (`[{"id":...}]`), also for a single create; take `[0]`. Send only declared fields (plus optional `external_id`); `id`, tenant and timestamps are set by Nexus. Embedded related rows are keyed by the related **model name** (`crm_tag?select=name,crm_contact_tag(crm_contact(name))`).',
    '- **Delete and conflict codes:** deleting a row that others reference (onDelete `restrict`) returns 409 `reference_in_use`; a duplicate on a `unique` field or pair returns 409 `conflict`. Use these codes in saved-test `expect`; the full list is `GET /api/v1/problems`.',
    '- **Bulk writes:** `PATCH` and `DELETE` take the same filters on the model\'s own columns and change every matching row you can see, all in one transaction (`PATCH /data/todo?done=eq.false` with `{"done":true}` sets all of them to the same value). **A request with no filter is rejected (422)**; to change every row deliberately, send a filter that matches all, e.g. `?id=gt.0`. Not supported: choosing rows by a related table (`?todo_read.reader=eq.X` returns 400; read the ids with `select`/`!inner` first, then `PATCH ?id=in.(1,2,3)`), `limit` to cap a write (it errors when more rows match), and setting a column from another column. `select=*,child(*)` on a write only shapes the returned rows.',
    '- Related rows: embed them with `select`, e.g. `?select=title,comment(body)` (children), `/data/comment?select=body,ticket(title)` (parent), `comment(count)`; tenant isolation still applies.',
    '- **Counts:** per parent, `?select=title,comment(count)` returns `comment:[{count:3}]`; a total for a filtered list is the `Prefer: count=exact` header (see Paging). Sums and averages are not available through the data API: read the rows with `select=amount` and add them up, or write an extension if the set is large.',
    '- **Filter by a related row:** embed with `!inner` and filter the embedded table: `/data/task?select=*,project!inner(name)&project.name=eq.Alpha`. To filter by the parent id, filter the ref field directly: `?project=eq.7`.',
    '- **Relationship patterns** (all enforced by the database, no extension needed):',
    '  - *One-to-many:* a `ref` field on the child (`comment.ticket`); choose `onDelete` (`restrict` default, `cascade`, `set null`).',
    '  - *One-to-one:* a `ref` with `"unique": true` (`profile.user_account`); a second row for the same parent returns 409.',
    '  - *Many-to-many:* a junction model with two required refs and `"unique": [["post","tag"]]`, usually `onDelete: cascade`. Read through it in either direction: `/data/post?select=title,post_tag(tag(name))` and `/data/tag?select=name,post_tag(post(title))`. Add/remove a link by POST/DELETE on the junction model; extra columns on the junction (role, position) are ordinary fields.',
    '  - *Tree / hierarchy:* a ref to the same model, optional, `onDelete: "set null"` or `"cascade"` (`category.parent -> category`). Read children with `?parent=eq.<id>`, roots with `?parent=is.null`; embed one level of children with `select=name,category(name)`.',
    `- **Audit trail:** every create, read, update and delete (data API and extensions) is recorded automatically. \`GET ${baseUrl}/api/v1/audit?model=eq.ticket&row_id=eq.7&order=at.desc\` (same filters as data; fields: at, action, user_id, source, model, row_id, request_id, changes, meta). Updates store only changed fields (\`changes.old\`/\`changes.new\`); reads store ids and filter names, never values. Mark a field \`"classification": "sensitive"\` (or a whole model) and its values are stored as \`***\`. \`web_user\` sees its own actions; \`integration\` its tenant's. Kept 13 months.`,
    `- **Use \`try\` first, always.** \`POST ${baseUrl}/api/v1/try\` with \`{"method":"POST","model":"<model>","query":"?limit=5","body":{...}}\` runs the request as the caller your token represents (its role and tenant), with all real rules (grants, tenancy, constraints), and rolls it back. You get \`would_succeed\` and either the result or the problem (plus, for streamed models, the \`events\` the write would push) (rule that fired, request, caller and a \`hint\`), and nothing is stored. Experiment freely: no test data is left behind, and a failed attempt costs one call. Loop: try, read the problem, change the request or the model, try again. When a case behaves as intended, save it as a test in \`tests/*.json\` so \`check\` replays it on every change.`, ''
  ];
  if (first) {
    lines.push(`Example (${first.name}):`, '```bash',
      `curl -X POST ${baseUrl}/api/v1/data/${first.name} -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '${JSON.stringify(exampleInput(first))}'`,
      `curl "${baseUrl}/api/v1/data/${first.name}?limit=10&order=created_at.desc" -H "Authorization: Bearer $TOKEN"`, '```', '');
  }
  lines.push('## 4. Errors', '',
    'Every error is `application/problem+json`: `{code, title, detail, hint, suggestion?, location?, context?, errors?[{field, rule, message, hint}], request_id}`. Branch on `code`, show `errors[]` next to form fields, and follow `hint`.',
    '- **What went wrong:** `code`, `detail`, `errors[]`. **Where:** `location` (`model`, `field`, `rule`, and for manifests `file`, `pointer`, `step`). **Context:** `context.request` (what you sent), `context.as` (role and tenant), `context.expected` vs `context.actual`, `context.field_spec` (the model rule that fired).',
    'Statuses: 401 sign in, 403 not allowed, 404 unknown model (see `suggestion`), 409 duplicate/in use, 422 invalid value.', '',
    '## 5. Define or change models (admin token)', '',
    `Models are JSON specs (JSON Schema: ${baseUrl}/api/v1/model.schema.json). A model is \`{"name","description","tenancy":"tenant|global","fields":{...},"unique":[["a","b"]],"indexes":[["a"]]}\`. Field keywords (every field needs a \`description\`, and exactly one of \`type\` or \`ref\`): \`type\` (text, integer, decimal, boolean, date, timestamp, email, url, enum, json), \`ref\` (name of another model, a foreign key; or \`"user"\` for a person: the value is a user uuid, and \`GET ${baseUrl}/api/v1/users\` lists the tenant's members as \`{id,name,email}\` so a frontend can pick one; a row can only point at users of its own tenant), \`onDelete\` (restrict|cascade|set null), \`required\`, \`default\`, \`unique\`, \`values\` (for enum), \`min\`, \`max\`, \`minLength\`, \`maxLength\`, \`pattern\`, \`precision\`, \`scale\`, \`examples\`, \`description\`. Every row also has \`id\`, \`external_id\` (your own optional identifier; do not declare it), \`nexus_tenant_id\` (the owning tenant, tenant models only) and \`nexus_user_id\` (the creating user), both uuids set by Nexus from your token and never writable, and timestamps. Use an admin token${development ? ` (\`GET ${baseUrl}/api/v1/dev/token?role=admin\`)` : ''}, then loop until \`ok\` is true:`,
    `1. \`POST ${baseUrl}/api/v1/admin/plan\` with \`{"models":[<spec>, ...]}\`: returns the SQL and endpoints, changes nothing.`,
    `2. \`POST ${baseUrl}/api/v1/admin/check\`: builds a throwaway copy of the current database, applies your change and runs generated tenant-isolation/permission tests. Fix every entry in \`problems[]\` (follow \`hint\`/\`suggestion\`) and repeat. Changes nothing.`,
    `3. \`POST ${baseUrl}/api/v1/admin/apply\`: runs check, then applies the change atomically. The new endpoints, guide and client are available immediately.`,
    'Submitted models replace stored models with the same name; other models are untouched, unless you send `"prune": true` (the CLI `nexus push` always does): then the submission is the WHOLE manifest, and stored extensions and saved tests that are not in it are removed (reported as `removed`). Adding models and safe changes apply directly: new optional fields, new fields with defaults, and loosening (required to optional, dropping a unique or check). A refused request returns status 422.',
    '**Destructive changes** can lose or reject data: removing a field, removing a model (missing from a pruned submission), making a field required, adding a unique or check, or changing a type. They are refused with a hint naming what to accept. STOP and ask the user before accepting: show them the plan, which lists the SQL and `destructive[]` with the number of rows at risk. Only after they confirm, resend with `"accept": ["todo_read.reader"]` (a field) or `["todo_read"]` (a whole model); CLI: `nexus push --accept todo_read.reader`. Accept only what the user approved. Changing what a `ref` points at is never allowed (add a new field instead). A new required field needs a `default`.',
    '**One row per user:** `unique` and `indexes` may include `nexus_user_id`, e.g. `"unique": [["todo","nexus_user_id"]]` allows one row per user per todo (tenant is added automatically). A duplicate returns 409 telling the caller to PATCH the existing row.', '',
    '### Your product is a manifest', '',
    'Keep everything you create in a manifest directory and commit it: `nexus.manifest.json` (`{"name":"<app>","contract":1}`), `models/<name>.json` (one model per file) and `tests/<name>.json`. A fresh Nexus plus this manifest is the complete app.',
    `Saved tests are request cases replayed by every check: \`{"description":"...","as":{"role":"web_user","scope":"acme"},"steps":[{"method":"POST","model":"customer","body":{...},"expect":{"ok":false,"code":"validation_failed","field":"tier"}}]}\`. Steps run in order in one rolled-back transaction; \`expect\` may hold \`ok\`, \`code\`, \`field\`, \`rows\`, and for streamed models \`events\` (every room the write reaches, e.g. \`"events":[{"room":"project:$p","type":"task.created"}]\`; \`[]\` expects none; a \`$name\` inside a room is a saved row id or \`$user_x\`). Send them as \`"tests":[{"name":"customers", ...}]\` next to \`models\`; in a manifest directory it is one test per file, \`tests/<name>.json\`, with the same \`name\`. A step may set its own \`"as":{"role","scope"}\` (e.g. another tenant, to prove isolation: \`{"method":"GET","model":"ticket","as":{"scope":"other"},"expect":{"rows":0}}\`), and \`"save":"ticket"\` keeps the returned row so later steps can use \`"$ticket"\` (its id) or \`"$ticket.field"\` in the body or query (\`"ticket_id":"$ticket"\`). Saved-test filters in \`query\` support \`col=eq.x\`, \`neq.x\`, \`is.null\`, \`not.is.null\` and \`in.(a,b)\`; \`rows\` counts the rows a step returns.`,
    'Minimal example, `models/note.json`: `{"name":"note","description":"A note","fields":{"title":{"type":"text","description":"Title","required":true,"maxLength":120},"done":{"type":"boolean","description":"Finished","default":false}}}` and its test `tests/note.json`: `{"description":"a note needs a title","as":{"role":"web_user","scope":"acme"},"steps":[{"method":"POST","model":"note","body":{"done":true},"expect":{"ok":false,"code":"validation_failed","field":"title"}}]}`. Check the exact field keywords against `/api/v1/model.schema.json`.',
    `\`GET ${baseUrl}/api/v1/admin/manifest\` returns the current app as \`{files:{path:content}, hash}\`. CLI: \`nexus push <dir> --url ${baseUrl} --token <admin token> --mode check|apply\` and \`nexus pull <dir>\`.`,
    'Push and pull keep `nexus.lock.json` in the folder (commit it): the service hash at the last sync. If the service changed since (someone applied directly), push stops with `manifest_drift` listing the differing files: run `nexus pull <dir>`, review the diff, and push again (`--force` overwrites the service, and a push always prunes: it deletes every model, extension and test of the service that is not in your folder, so on a service shared by several apps use `POST /api/v1/admin/check` and `/admin/apply` with just your `models`, `tests` and `extensions` instead; those never prune).', '',
    '### Who can see which rows (access rules)', '',
    'By default every user of a tenant sees every row of the tenant. To limit rows per user, add `"access"` to a model: `{"read": "<SQL condition>", "write": "<SQL condition>"}`. Each is a plain SQL boolean condition about one row of that model; `$caller` is the id of the user making the request. Rules run in the database on every path (data API, extensions, try), so never filter private data in the frontend or in an extension. `read` omitted: tenant-wide. `write` omitted (when `access` is present): `nexus_user_id = $caller`, only the creator may change or delete. Admin/service callers are not limited.',
    'Private per user: `"access": {"read": "nexus_user_id = $caller"}`. Shared with chosen users: design an ordinary pivot model (e.g. `note_share` with `note` ref note, `person` ref user, `can_edit` boolean) and reference it with a subquery; every table in a subquery needs an alias and refers to a model by name, restricted to your tenant automatically: `"read": "nexus_user_id = $caller OR EXISTS (SELECT 1 FROM note_share s WHERE s.note = note.id AND s.person = $caller)"`, `"write": "nexus_user_id = $caller OR EXISTS (SELECT 1 FROM note_share s WHERE s.note = note.id AND s.person = $caller AND s.can_edit)"`. Guard the pivot too, or anyone could share anything: `note_share` gets `"write": "EXISTS (SELECT 1 FROM note n WHERE n.id = note_share.note AND n.nexus_user_id = $caller)"` and `"read": "nexus_user_id = $caller OR person = $caller"`. Qualify columns with the model name or alias. Allowed: comparisons, AND/OR/NOT, IN, LIKE, BETWEEN, IS [NOT] NULL, COALESCE, `lower upper length abs now`, casts to common types and `EXISTS`/`IN` subqueries with FROM/JOIN/WHERE only. Anything else is refused with a hint. Add `indexes` for the columns a rule filters on (e.g. the pivot\'s `note` and `person`).',
    'Test rules with several users of one tenant: a step may say `"as":{"user":"alice"}`; `"$user_bob"` in a body or query is bob\'s user id (any label you use in `as.user` exists). Example: alice creates a note and shares it with bob; expect bob `GET note` `{"rows":1}`, carol `{"rows":0}`, bob updating without `can_edit` `{"ok":false}`. Saved tests also catch accidental widening of a rule. Changing a rule rebuilds it atomically; review the plan.', '',
    ...LIVE_GUIDE(baseUrl),
    '## 6. Custom endpoints (extensions)', '',
    'Use a model for data and CRUD. Write an extension only for logic a model cannot express (a calculation, a formatted answer, validation across inputs). An extension is one TypeScript file, `extensions/<name>.ts`, that default-exports `defineEndpoint(...)`; it becomes `<METHOD> /api/v1/x<route>` with auth, input validation and OpenAPI built in.',
    '```ts',
    "import { defineEndpoint } from '@nexus/sdk';",
    'export default defineEndpoint({',
    "  route: '/hello', method: 'POST', role: ['web_user'], summary: 'Greets someone',",
    "  input: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1 } } },",
    "  output: { type: 'object', required: ['message'], properties: { message: { type: 'string' } } },",
    "  handler: async (ctx, input) => {",
    "    if (input.name === 'root') throw ctx.fail('x_name_reserved', 'That name is reserved', { hint: 'Use another name', field: 'name' });",
    '    return { message: `Hello ${input.name}` };',
    '  }',
    '});',
    '```',
    `- Only \`@nexus/sdk\` can be imported (types: ${baseUrl}/api/v1/sdk.ts; declaration schema: ${baseUrl}/api/v1/extension.schema.json). No other packages, no network, no file access, no environment variables; a call is limited to 2 s by default (\`timeoutMs\`, max 10000), 128 MB and 1 MiB. Data access is only through \`ctx.db\` (next point).`,
    "- **Run on a schedule:** write `extensions/<name>.ts` with `defineJob({ summary, schedule: '0 3 * * *', access: { ticket: ['create'] }, async handler(ctx) { ... } })` instead of `defineEndpoint` (no route, method, role or input; jobs are not callable over HTTP). `schedule` is a 5-field UTC cron (`*/15 * * * *`, `0 3 * * 1-5`) or an interval (`5m`, `2h`, `1d`; min 1m). `access`, `fetch`, `secrets`, `emits`, `ctx.db` and `ctx.emit` work exactly as in endpoints. The job runs ONCE PER TENANT, as role `integration` and tenant-scoped (a per-tenant user named \"Nexus jobs\" is the creator of rows it writes; it can show up in `api.users`), so it sees only that tenant's rows; `ctx.caller.scope` is the tenant. Runs never overlap per tenant, missed runs (outage) are skipped not replayed, and a failing run is retried 3 times (5 s, 15 s, 45 s), so make jobs idempotent. Test it: `nexus try --file extensions/<name>.ts` runs it once on a scratch copy, or a saved-test step `{\"method\":\"POST\",\"endpoint\":\"/jobs/<name>\",\"expect\":{\"ok\":true}}` followed by data steps that assert the effect. History: `GET /api/v1/admin/jobs[?job=&scope=&status=failed&limit=]` (admin token) returns each job's next/last run and the runs with status, attempts, duration, result, problem and logs (kept 30 days).",
    "- **Call an external API:** declare `fetch: ['api.example.com']` and `secrets: ['EXAMPLE_KEY']`, then `const key = await ctx.secret('EXAMPLE_KEY'); const r = await ctx.fetch('https://api.example.com/v1/x', { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: { a: 1 } }); r.ok, r.status, r.json()`. The sandbox has no network: Nexus makes the call for you, https only, only to declared hosts (exact or `*.example.com`), max 5 calls per request, 5 s and 1 MiB each, redirects are not followed, private addresses are blocked. **A human must approve each host**: `check`/`apply` fails with `fetch_host_unapproved` until you repeat the request with `accept: [\"fetch:api.example.com\"]` (CLI `--accept fetch:api.example.com`); ask the user first, never accept on your own. Secrets belong to a tenant and are write-only: an admin sets one with `POST /api/v1/admin/secrets {\"scope\":\"<tenant>\",\"name\":\"EXAMPLE_KEY\",\"value\":\"...\"}` (also `GET ?scope=` lists names, `DELETE ?scope=&name=`); they are never in the manifest, so never put a key in code. Never return or log a secret. `try` and saved tests never call the real host: pass `fetch_mocks: [{\"host\":\"api.example.com\",\"status\":200,\"body\":{...}}]` (CLI `nexus try --mocks-file mocks.json`, saved-test steps take `fetch_mocks` too; optional `secrets: {NAME: 'value'}`, else a placeholder). An unmocked call fails with `fetch_not_mocked` and the exact snippet to add. Runtime errors: `fetch_failed` (502), `secret_not_set` (424).",
    "- **Push a live event:** declare `emits: ['task.completed']` and call `await ctx.emit('project:7', 'task.completed', { title })` (room = `<model>:<id>` the caller can read, `tenant`, or `user:<id>`). Same transaction as your writes (no event if the call fails); subscribers get it as `event: task.completed` with `source: \"extension\"`. Data reaches every room member (withheld only where the row has `access.read` rules and they cannot read it), so send only what all may see. Prefer a model's `stream.emit` when a condition on one row is enough. `try` reports `db.events`.",
    "- **Data from an endpoint:** declare what it may touch with `access: { ticket: ['read', 'update'], comment: ['create'] }` (operations: read = list/get/count, create, update, delete = remove). No `access` means no `ctx.db`; check fails if it names an unknown model, and the plan lists it for review. Then `ctx.db.ticket.list({where:{status:'open'}, order:'created_at.desc', limit:50})`, `.get(id)`, `.count(where)`, `.create(values)`, `.update(id, patch)`, `.remove(id)`. Everything runs AS THE CALLER: the same tenant isolation, grants and constraints as the data API (another tenant's rows are invisible: get gives null, update/remove give not_found); `nexus_tenant_id` and `nexus_user_id` are set for you and cannot be written; a violated rule comes back as the usual problem. One call is ONE transaction: it commits when the handler returns a valid result and rolls back if it fails; use `ctx.tx(async ({db}) => ...)` for a part you want to recover from. Limits: 200 operations per call, 1000 rows per list (default 100). `try` runs on an empty scratch copy and never keeps anything; it reports `db.operations` and `db.writes`.",
    '- **Name endpoints for what they return, as a noun phrase a stranger would read correctly.** The name is the contract: `GET /x/todos-with-readers` (the todos I created, each with who has read it) is clear; `my-todo-reads` is not (it reads as "todos I have read"). Pattern: `<what is returned>[-with-<extra>|-by-<filter>]` for reads and `<verb>-<object>` for actions (`mark-todo-read`, `close-project`). Avoid `my-`/`get-`/`data`/`info`/`stuff` and names that could mean the reverse (reads vs readers). Put the exact meaning in `description`, including who is included ("only todos you created"). First ask whether an endpoint is needed at all: the data API already lists rows, filters them and embeds related rows (`GET /api/v1/data/todo?select=*,todo_read(*)`), and access rules already limit them to the caller. Write an extension only for logic a model cannot express.',
    '- **Never accept the caller\'s identity as input.** The authenticated user comes from the token. Do not add `userId`, `owner_id`, `created_by`, `tenant_id`, email or role of the caller to an endpoint input or a request body: a client could send someone else\'s, which is impersonation. Use `ctx.caller.sub` in extensions, let `nexus_user_id` fill itself in on rows, and express "my rows" as an access rule with `$caller`. A user id is only valid input when it names a *different* user (e.g. whom to share with), as a `ref: "user"` field. If you are about to request the caller\'s id from the client, stop and use the token instead.',
    '- `ctx.caller` is `{sub, role, scope, tenantId}` (`sub` and `tenantId` are Nexus ids); `throw ctx.fail(code, detail, {hint, field})` rejects with a clean problem (codes: validation_failed, conflict, permission_denied, not_found, or your own starting with `x_`); `ctx.log(...)` and `console.log` are returned by `try`.',
    '- GET endpoints receive query-string values (numbers and booleans are converted per the input schema); other methods receive the JSON body.',
    `- **Type check:** \`ctx.db.<model>\` is typed from your models (field names, enum values, \`| null\` for optional fields). Mistakes come back as \`extension_type_error\` problems with the line and a did-you-mean from \`try-extension\`, \`check\` and \`apply\`, before any code runs.`,
    `- **Try it before deploying (admin token):** \`nexus try --file extensions/hello.ts --input-file in.json --as web_user:acme --url ${baseUrl} --token <admin token>\`, or over HTTP \`POST ${baseUrl}/api/v1/admin/try-extension\` with \`{"file":"extensions/hello.ts","source":"<the file text>","input":{...},"as":{"role":"web_user","scope":"acme"}}\`. It runs the unsaved file and returns \`ok\`, \`result\`, \`logs\`, \`duration_ms\` and \`problems[]\` with TypeScript line numbers and hints. Nothing is stored. Fix and repeat; it takes well under a second.`,
    `- **Save a test:** a test file is \`{"description":"...","steps":[...]}\` (the file name is its name; over HTTP send \`{"name":"hello", ...}\`). Endpoint steps look like \`{"endpoint":"/hello","method":"POST","input":{"name":"Ada"},"expect":{"ok":true,"body":{"message":"Hello Ada"}}}\` (\`expect.body\` matches as a subset; for failures use \`"ok":false,"code":"x_name_reserved"\`; \`"as":{"role":"web_user","scope":"acme"}\` sets the caller). Every check runs them.`,
    `- **Deploy:** put the file in the manifest folder and push with the CLI (\`--mode check\`, then \`--mode apply\`), or over HTTP \`POST ${baseUrl}/api/v1/admin/check\` then \`/apply\` with \`{"extensions":{"extensions/hello.ts":"<file text>"},"tests":[{"name":"hello","steps":[...]}]}\`; \`models\` may be omitted. Apply only adds or replaces extensions; it does not delete one.`,
    '- Live calls return clean problems without stack traces; reproduce a failure with `nexus try --file` to get source lines.', '',
    '## 7. Models', '');
  for (const spec of specs) {
    lines.push(`### ${spec.name}${isTenant(spec) ? '' : ' (shared, read-only)'}`, spec.description, '');
    for (const [field, f] of Object.entries(spec.fields)) {
      const rules = [f.ref === USER_REF ? 'reference to a user (uuid, see GET /api/v1/users)' : f.ref ? `reference to ${f.ref}` : f.type, f.required ? (f.default === undefined ? 'required' : `default ${JSON.stringify(f.default)}`) : 'optional', f.unique ? 'unique' : '', f.values ? `one of ${f.values.join('|')}` : '', f.min !== undefined ? `min ${f.min}` : '', f.max !== undefined ? `max ${f.max}` : ''].filter(Boolean).join(', ');
      lines.push(`- \`${field}\` (${rules}): ${f.description}`);
    }
    if (spec.stream) lines.push(`- Live: ${spec.stream.rooms.length ? `changes stream to ${describeRooms(spec).join(', ')} (events: ${(spec.stream.events ?? []).join(', ')}).` : 'no row changes are streamed.'}${describeEmits(spec)}`);
    lines.push('');
  }
  if (!specs.length) lines.push('No models are defined yet.', '');
  if (exts.length) {
    lines.push('## 8. Deployed custom endpoints', '');
    for (const d of exts) lines.push(`- \`${d.method} ${baseUrl}/api/v1/x${d.route}\` (${(Array.isArray(d.role) ? d.role : [d.role]).join(', ')}): ${d.summary}`);
    lines.push('');
  }
  return lines.join('\n');
}
