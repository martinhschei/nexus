import { isTenant } from './models/compile.js';
import { USER_REF, normalize, type FieldSpec, type ModelSpec } from './models/spec.js';
import { exampleInput, exampleValue, requiredFields, describeRooms, describeEmits } from './agent-surface.js';
import { isEndpoint, type Declaration } from './extensions.js';

const tsType = (f: FieldSpec): string => {
  if (f.ref === USER_REF) return 'string';
  if (f.ref !== undefined) return 'number';
  switch (f.type) {
    case 'integer': case 'decimal': return 'number';
    case 'boolean': return 'boolean';
    case 'json': return 'unknown';
    case 'enum': return (f.values ?? []).map((v) => JSON.stringify(v)).join(' | ') || 'string';
    default: return 'string';
  }
};

const constraints = (f: FieldSpec): string => [
  f.ref === USER_REF ? 'user id (uuid); pick from GET /api/v1/users' : f.ref ? `id of a ${f.ref}` : '',
  f.type === 'enum' ? `one of ${(f.values ?? []).join(', ')}` : '',
  f.type === 'email' ? 'email address' : '', f.type === 'url' ? 'absolute URL' : '', f.type === 'date' ? 'YYYY-MM-DD' : '', f.type === 'timestamp' ? 'ISO 8601' : '',
  f.min !== undefined ? `min ${f.min}` : '', f.max !== undefined ? `max ${f.max}` : '',
  f.minLength !== undefined ? `min length ${f.minLength}` : '', f.maxLength !== undefined ? `max length ${f.maxLength}` : '',
  f.pattern !== undefined ? `pattern ${f.pattern}` : '', f.unique ? 'unique' : '',
  f.default !== undefined ? `default ${JSON.stringify(f.default)}` : ''
].filter(Boolean).join('; ');

const who = (spec: ModelSpec): string[] => {
  if (!isTenant(spec)) return ['Shared reference data: every signed-in user can read it; it cannot be changed through the API.'];
  const a = spec.access;
  if (!a?.read && !a?.write) return ['Every user of the tenant sees and changes all rows of this model. Other tenants never see them.'];
  return [
    `Read: ${a.read ? `a user sees only rows where \`${a.read}\`` : 'every user of the tenant sees all rows'}.`,
    `Change (update, delete): ${a.write ? `only rows where \`${a.write}\`` : 'only the row\'s creator (`nexus_user_id` is the caller)'}.`,
    'Rows the user may not see are absent from lists and give not_found on get; show them nothing instead of an error. A change to a row you cannot modify returns 403 or changes nothing.'
  ];
};

// One document for an agent that builds a UI: everything about the running service in the order a frontend needs it.
export function buildFrontendBrief(specsRaw: ModelSpec[], baseUrl: string, development: boolean, allExts: Declaration[] = []): string {
  const exts = allExts.filter(isEndpoint);
  const specs = specsRaw.map(normalize);
  const out: string[] = [
    '# Frontend brief', '',
    `You are building a UI against the Nexus service at \`${baseUrl}\`. This page is generated from the live models, so it is exact. The backend is ready: do not write server code, and do not enforce security in the UI (the database does). Deeper reference: \`${baseUrl}/api/v1/guide\`, \`${baseUrl}/api/v1/openapi.json\`, typed client \`${baseUrl}/api/v1/client.ts\` (fetch only; copy it into the project).`, '',
    '## 1. Sign in',
    development
      ? `Development: \`GET ${baseUrl}/api/v1/dev/token?role=web_user&scope=<tenant>&sub=<user>\` returns \`{token}\`. A different \`sub\` is a different user, a different \`scope\` a different tenant (use two to test isolation). Production uses your identity provider's token instead.`
      : 'Sign the user in with the identity provider and send its access token.',
    'Send `Authorization: Bearer <token>` on every call. Never send tenant or user ids: they come from the token. Expect 401 when the token is missing or expired: send the user to sign in again.', '',
    '## 2. Conventions',
    `- Base path \`${baseUrl}/api/v1/data/<model>\`. List \`GET\`, create \`POST\`, update \`PATCH ?id=eq.<id>\`, delete \`DELETE ?id=eq.<id>\`. JSON in, JSON out; writes return the stored row (create returns an array with one row).`,
    '- Every row also has `id` (number), `external_id`, `nexus_user_id` (creator), `nexus_tenant_id`, `created_at`, `updated_at`. Never send them.',
    '- **Filter** `?status=eq.open&title=like.*milk*` (eq, neq, gt, gte, lt, lte, like, in.(a,b), is.null). **Select** `?select=id,title`. **Embed related rows** `?select=*,comment(*)` (children) or `?select=*,project(name)` (parent).',
    '- **Sorting:** newest first by default; override with `?order=title.asc`.',
    '- **Paging:** `?limit=20&offset=40`. Without `limit` you get at most 1000 rows. For a page count send `Prefer: count=exact` and read the total from the `Content-Range` response header (`40-59/137`). For an endless feed filter on the last row seen: `?created_at=lt.<value>&limit=20`.',
    '- Use the data API for lists, details, forms and filters. Call a custom endpoint only when one is listed in section 5.', '',
    '## 3. Errors',
    'Failures are `{code, title, detail, hint, errors?[{field, rule, message, hint}], request_id}`.',
    '- 422 `validation_failed`: show `errors[].message` next to the form field named in `errors[].field`.',
    '- 409: a duplicate (unique value) or a row still in use; show `detail`.',
    '- 401: sign in again. 403: hide or disable the action. 404: the row does not exist or is not visible to this user.',
    '- 5xx or `database_unavailable`: retry once after a second, otherwise show a generic message and log `request_id`.', '',
    '## 4. Models', ''
  ];
  for (const spec of specs) {
    const required = requiredFields(spec);
    const body = exampleInput(spec);
    const refs = Object.entries(spec.fields).filter(([, f]) => f.ref && f.ref !== USER_REF);
    out.push(`### ${spec.name}`, spec.description, '', ...who(spec).map((l) => `- ${l}`), '', '| Field | Type | Required | Rules | Meaning |', '| --- | --- | --- | --- | --- |');
    for (const [name, f] of Object.entries(spec.fields)) {
      out.push(`| \`${name}\` | ${tsType(f)} | ${f.required ? (f.default === undefined ? 'yes' : 'no (has default)') : 'no'} | ${constraints(f) || ''} | ${f.description} |`);
    }
    out.push('', '```ts', `interface ${spec.name.replace(/(^|_)([a-z])/g, (_, __, c: string) => c.toUpperCase())} {`, '  id: number; created_at: string; updated_at: string; nexus_user_id: string;');
    for (const [name, f] of Object.entries(spec.fields)) out.push(`  ${name}${f.required ? '' : '?'}: ${tsType(f)}${f.required ? '' : ' | null'};`);
    out.push('}', '```', '');
    if (isTenant(spec)) {
      out.push('```bash',
        `curl -X POST ${baseUrl}/api/v1/data/${spec.name} -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '${JSON.stringify(body)}'`,
        `curl "${baseUrl}/api/v1/data/${spec.name}?limit=20" -H "Authorization: Bearer $TOKEN" -H "Prefer: count=exact"`);
      const [firstField, ff] = Object.entries(spec.fields)[0] ?? [];
      if (firstField && ff && !ff.ref) out.push(`curl -X PATCH "${baseUrl}/api/v1/data/${spec.name}?id=eq.1" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '${JSON.stringify({ [firstField]: exampleValue(ff) })}'`);
      out.push('```', '');
    }
    if (required.length) out.push(`Required on create: ${required.map((r) => `\`${r}\``).join(', ')}.`, '');
    if (refs.length) out.push(`Related: ${refs.map(([n, f]) => `\`${n}\` points at ${f.ref} (embed with \`?select=*,${f.ref}(*)\`)`).join('; ')}.`, '');
    if (spec.stream) out.push(`${spec.stream.rooms.length ? `Streamed to: ${describeRooms(spec).join(', ')}.` : 'Row changes are not streamed.'}${describeEmits(spec)} Subscribe to those rooms (section 7) to see changes live instead of polling.`, '');
  }
  if (!specs.length) out.push('No models exist yet.', '');
  out.push('## 5. Custom endpoints', '');
  if (exts.length) for (const d of exts) out.push(`- \`${d.method} ${baseUrl}/api/v1/x${d.route}\` (${(Array.isArray(d.role) ? d.role : [d.role]).join(', ')}): ${d.summary}`);
  else out.push('None. Everything is available through the data API above.');
  out.push('', '## 6. Users', `\`GET ${baseUrl}/api/v1/users\` lists the people in the signed-in user's tenant as \`{id, name, email}\`. Use it for pickers on fields that point at a user. The current user's own id is the \`nexus_user_id\` on rows they created.`, '');
    const live = specs.filter((s) => s.stream);
    out.push('## 7. Live updates', '');
    if (live.length) {
      out.push(`Models marked "Streamed to" push their changes. Open ONE connection for all rooms you show (\`<model>:<id>\` such as \`project:7\`, \`tenant\`, \`user:<id>\`):`, '', '```ts',
        `const client = createClient({ baseUrl: '${baseUrl}', token });`,
        `const stop = client.subscribe(['${live[0] ? roomExample(live[0]) : 'tenant'}'], {`,
        '  onEvent: (e) => { /* e.type "task.updated": e.row is the full row when you may read it, otherwise refetch e.id. A named event such as "task.completed" has no row: use e.data (it is the same for everyone in the room) */ },',
        '  onReset: () => { /* missed too much: refetch the list */ }',
        '});', '```', '',
        'Load the list first with GET, then apply events on top (dedupe by `id`; update in place by row `id`; remove on `deleted`). Without the typed client, browsers use `POST /api/v1/stream/ticket` and `EventSource`. A room you may not read returns 404.');
    } else out.push('None of the models stream. Poll the data API, or ask for `stream` to be added to a model.');
    out.push('');
  return out.join('\n');
}

  const roomExample = (spec: ModelSpec): string => {
    const r = spec.stream?.rooms[0];
    if (!r) return 'tenant';
    if ('ref' in r) return `${spec.fields[r.ref]?.ref}:1`;
    if ('self' in r) return `${spec.name}:1`;
    return 'tenant' in r ? 'tenant' : 'user:<user id>';
  };
