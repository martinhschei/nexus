import { ACCESS_KEYS, compileCondition } from './access.js';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { didYouMean, problem, type Problem } from '../problem.js';

// A model spec (models/<name>.json) describes one table and its REST view. Validation reports every problem
// at once, each with a JSON pointer, a hint and a "did you mean" suggestion where one exists.
export const FIELD_TYPES = ['text', 'integer', 'decimal', 'boolean', 'date', 'timestamp', 'email', 'url', 'enum', 'json'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export const CLASSIFICATIONS = ['public', 'internal', 'personal', 'sensitive'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const ON_DELETE = ['restrict', 'cascade', 'set null'] as const;
export const STANDARD_COLUMNS = ['id', 'nexus_tenant_id', 'nexus_user_id', 'external_id', 'created_at', 'updated_at'] as const;
// Names the framework uses in the api schema; a model must not shadow them.
export const RESERVED_MODEL_NAMES = ['models', 'model_columns', 'model_relations', 'problems', 'entity_changes', 'access_log', 'outbox', 'events', 'migrations', 'audit_events', 'user', 'users'];

// `ref: "user"` points at a Nexus user (a uuid from the service's user list), not at a model.
export const USER_REF = 'user';

export interface FieldSpec {
  type?: FieldType;
  ref?: string;
  onDelete?: (typeof ON_DELETE)[number];
  description: string;
  required?: boolean;
  default?: unknown;
  unique?: boolean;
  values?: string[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  precision?: number;
  scale?: number;
  classification?: Classification;
  examples?: unknown[];
  unit?: string;
}

export interface ModelSpec {
  $schema?: string;
  name: string;
  description: string;
  tenancy?: 'tenant' | 'global';
  classification?: Classification;
  fields: Record<string, FieldSpec>;
  unique?: string[][];
  indexes?: string[][];
  access?: { read?: string; write?: string };
  stream?: StreamSpec;
}

// Where changes of this model are pushed live. A room is always a row of some model ("project:7"), the keyword
// "tenant", or "user:<id>"; who may join is decided by who may read that row.
export type StreamRoom = { ref: string } | { self: true } | { tenant: true } | { user: string };
export const STREAM_EVENTS = ['create', 'update', 'delete'] as const;
// A named event the system sends when a row changes in a particular way, e.g. a task becoming done.
export interface StreamEmit { name: string; on: (typeof STREAM_EVENTS)[number]; when?: string; room: StreamRoom; data?: string[] }
export interface StreamSpec { rooms: StreamRoom[]; events?: (typeof STREAM_EVENTS)[number][]; emit?: StreamEmit[] }

const SPEC_KEYS = ['$schema', 'name', 'description', 'tenancy', 'classification', 'fields', 'unique', 'indexes', 'access', 'stream'];
const FIELD_KEYS = ['type', 'ref', 'onDelete', 'description', 'required', 'default', 'unique', 'values', 'min', 'max', 'minLength', 'maxLength', 'pattern', 'precision', 'scale', 'classification', 'examples', 'unit'];
const IDENT = /^[a-z][a-z0-9_]{0,23}$/;
const RULE_TYPES: Record<string, FieldType[]> = {
  values: ['enum'],
  min: ['integer', 'decimal'],
  max: ['integer', 'decimal'],
  minLength: ['text', 'email', 'url'],
  maxLength: ['text', 'email', 'url'],
  pattern: ['text'],
  precision: ['decimal'],
  scale: ['decimal']
};

type Bad = (pointer: string, detail: string, hint: string, suggestion?: string) => void;

// Defaults filled in so compile, diff and snapshots all see the same shape.
export function normalize(spec: ModelSpec): ModelSpec {
  const fields: Record<string, FieldSpec> = {};
  for (const [name, f] of Object.entries(spec.fields)) fields[name] = f.ref !== undefined ? { ...f, onDelete: f.onDelete ?? 'restrict' } : { ...f };
  return {
    name: spec.name,
    description: spec.description,
    tenancy: spec.tenancy ?? 'tenant',
    classification: spec.classification ?? 'internal',
    fields,
    ...(spec.unique?.length ? { unique: spec.unique } : {}),
    ...(spec.indexes?.length ? { indexes: spec.indexes } : {}),
    ...(spec.access && (spec.access.read || spec.access.write) ? { access: spec.access } : {}),
    ...(spec.stream?.rooms?.length || spec.stream?.emit?.length ? { stream: { rooms: spec.stream.rooms ?? [], events: [...(spec.stream.events ?? STREAM_EVENTS)].sort() as StreamSpec['events'], ...(spec.stream.emit?.length ? { emit: spec.stream.emit } : {}) } } : {})
  };
}

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(sortKeys)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sortKeys(v)]))
      : value;

// Stable text form: used for snapshots and for comparing specs.
export const canonical = (spec: ModelSpec): string => JSON.stringify(sortKeys(normalize(spec)), null, 2) + '\n';

export interface LoadedSpec { file: string; spec: ModelSpec }

export async function loadSpecs(modelsDir: string): Promise<{ specs: LoadedSpec[]; problems: Problem[] }> {
  const specs: LoadedSpec[] = [];
  const problems: Problem[] = [];
  let files: string[] = [];
  try { files = (await readdir(modelsDir)).filter((f) => f.endsWith('.json') && f !== 'model.schema.json').sort(); } catch { /* no models yet */ }
  for (const file of files) {
    const path = `models/${file}`;
    try {
      specs.push({ file: path, spec: JSON.parse(await readFile(join(modelsDir, file), 'utf8')) as ModelSpec });
    } catch (error) {
      problems.push(problem('spec_unreadable', `${path}: ${(error as Error).message}`, 'Fix the JSON syntax (check commas and quotes)', { location: { file: path } }));
    }
  }
  return { specs, problems };
}

export function validateSpecs(loaded: LoadedSpec[]): Problem[] {
  const byName = new Map(loaded.filter((l) => typeof l.spec?.name === 'string').map((l) => [l.spec.name, l.spec]));
  return loaded.flatMap(({ file, spec }) => validateSpec(spec, file, byName));
}

export function validateSpec(raw: unknown, file: string, models: Map<string, ModelSpec>): Problem[] {
  const out: Problem[] = [];
  const bad: Bad = (pointer, detail, hint, suggestion) =>
    out.push(problem('spec_invalid', `${file}${pointer}: ${detail}`, hint, { location: { file, pointer: pointer || '/' }, ...(suggestion ? { suggestion } : {}) }));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    bad('', 'the spec must be a JSON object', 'Start from an example: { "name": "tasks", "description": "...", "fields": { ... } }');
    return out;
  }
  const spec = raw as Record<string, unknown>;
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.includes(key)) {
      const s = didYouMean(key, SPEC_KEYS);
      bad(`/${key}`, `unknown key "${key}"`, s ? `Did you mean "${s}"?` : `Allowed keys: ${SPEC_KEYS.join(', ')}`, s);
    }
  }
  const name = spec.name;
  if (typeof name !== 'string' || !IDENT.test(name)) bad('/name', `must be lower-case snake_case, at most 24 characters (got ${JSON.stringify(name)})`, 'Use a plural noun such as "orders"');
  else {
    if (file !== `models/${name}.json`) bad('/name', `the file must be named ${name}.json`, `Rename the file to models/${name}.json or change "name"`);
    if (RESERVED_MODEL_NAMES.includes(name)) bad('/name', `"${name}" is reserved by the framework`, 'Pick another name');
  }
  if (typeof spec.description !== 'string' || !spec.description.trim()) bad('/description', 'is required', 'Say what one row represents; it appears in the API docs for agents and people');
  if (spec.tenancy !== undefined && spec.tenancy !== 'tenant' && spec.tenancy !== 'global') bad('/tenancy', `must be "tenant" or "global" (got ${JSON.stringify(spec.tenancy)})`, '"tenant" rows are private per tenant; "global" is shared reference data');
  if (spec.classification !== undefined && !CLASSIFICATIONS.includes(spec.classification as Classification)) bad('/classification', `must be one of ${CLASSIFICATIONS.join(', ')}`, 'Use "personal" for data that identifies a person', didYouMean(String(spec.classification), CLASSIFICATIONS));

  const fields = spec.fields;
  const fieldNames: string[] = [];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length) {
    bad('/fields', 'must be an object with at least one field', 'Add e.g. "title": { "type": "text", "required": true, "description": "..." }');
  } else {
    for (const [fname, f] of Object.entries(fields as Record<string, unknown>)) {
      fieldNames.push(fname);
      validateField(fname, f, spec, models, bad);
    }
  }
  for (const list of ['unique', 'indexes'] as const) {
    const value = spec[list];
    if (value === undefined) continue;
    if (!Array.isArray(value)) { bad(`/${list}`, 'must be a list of field lists', 'Example: [["title"], ["status", "due_on"]]'); continue; }
    value.forEach((cols, i) => {
      if (!Array.isArray(cols) || !cols.length) { bad(`/${list}/${i}`, 'must be a non-empty list of field names', 'Example: ["title"]'); return; }
      for (const col of cols) {
        // nexus_user_id (the creator, set by Nexus) is valid here, e.g. one row per user and parent: [["todo", "nexus_user_id"]]
        if (col !== 'nexus_user_id' && !fieldNames.includes(String(col))) {
          const s = didYouMean(String(col), fieldNames);
          bad(`/${list}/${i}`, `unknown field "${String(col)}"`, s ? `Did you mean "${s}"?` : `Fields: ${[...fieldNames, 'nexus_user_id'].join(', ')}`, s);
        }
      }
    });
  }
  if (spec.access !== undefined) validateAccess(spec, fieldNames, models, bad);
  if (spec.stream !== undefined) validateStream(spec, models, bad);
  return out;
}

function validateStream(spec: Record<string, unknown>, models: Map<string, ModelSpec>, bad: Bad): void {
  const stream = spec.stream;
  if (!stream || typeof stream !== 'object' || Array.isArray(stream)) { bad('/stream', 'must be an object', 'Example: { "rooms": [{ "ref": "project" }] }'); return; }
  const s = stream as Record<string, unknown>;
  for (const key of Object.keys(s)) if (key !== 'rooms' && key !== 'events' && key !== 'emit') bad(`/stream/${key}`, `unknown key "${key}"`, 'Use "rooms", and optionally "events" and "emit"', didYouMean(key, ['rooms', 'events', 'emit']));
  if (s.events !== undefined && (!Array.isArray(s.events) || !s.events.length || s.events.some((e) => !(STREAM_EVENTS as readonly string[]).includes(String(e))))) bad('/stream/events', `must be a non-empty list of ${STREAM_EVENTS.join(', ')}`, 'Omit "events" to stream all three');
  if ((s.rooms !== undefined && !Array.isArray(s.rooms)) || (!(s.rooms as unknown[] | undefined)?.length && !s.emit)) { bad('/stream/rooms', 'must be a non-empty list of rooms', 'Rooms: { "ref": "<ref field>" } (the parent row), { "self": true }, { "tenant": true }, { "user": "<ref user field>" }'); return; }
  const fields = (spec.fields && typeof spec.fields === 'object' ? spec.fields : {}) as Record<string, FieldSpec>;
  const global = spec.tenancy === 'global';
  const seen = new Set<string>();
  const checkRoom = (room: unknown, at: string, dedupe: boolean): void => {
    if (!room || typeof room !== 'object' || Array.isArray(room) || Object.keys(room).length !== 1) { bad(at, 'each room is an object with exactly one key', 'Use { "ref": "project" }, { "self": true }, { "tenant": true } or { "user": "assignee" }'); return; }
    const [kind, value] = Object.entries(room)[0] as [string, unknown];
    if (dedupe && seen.has(`${kind}:${String(value)}`)) bad(at, 'duplicate room', 'List each room once');
    if (dedupe) seen.add(`${kind}:${String(value)}`);
    if (kind === 'self') { if (value !== true) bad(at, '"self" must be true', '{ "self": true }'); return; }
    if (kind === 'tenant') {
      if (value !== true) bad(at, '"tenant" must be true', '{ "tenant": true }');
      if (global) bad(at, 'global models have no tenant room', 'Global rows are reference data: stream them with { "self": true } and let every tenant join the row\'s room');
      return;
    }
    if (kind !== 'ref' && kind !== 'user') { bad(at, `unknown room kind "${kind}"`, 'Use ref, self, tenant or user', didYouMean(kind, ['ref', 'self', 'tenant', 'user'])); return; }
    if (kind === 'user' && global) { bad(at, 'global models cannot stream to a user', 'A global row belongs to no user'); return; }
    const field = typeof value === 'string' ? fields[value] : undefined;
    if (!field) { bad(at, `unknown field ${JSON.stringify(value)}`, `Name a field of this model: ${Object.keys(fields).join(', ')}`, typeof value === 'string' ? didYouMean(value, Object.keys(fields)) : undefined); return; }
    if (kind === 'ref') {
      if (!field.ref || field.ref === USER_REF) { bad(at, `field "${String(value)}" is not a reference to a model`, 'A ref room needs a "ref" field pointing at the model whose row is the room (the parent); use { "user": ... } for ref user fields'); return; }
      if (!field.required) bad(at, `field "${String(value)}" must be required`, 'Add "required": true so every row belongs to a room');
      if (!models.has(field.ref)) bad(at, `field "${String(value)}" points at unknown model "${field.ref}"`, 'Fix the ref first');
    } else if (field.ref !== USER_REF) bad(at, `field "${String(value)}" is not a "ref": "user" field`, 'A user room needs a field with "ref": "user"');
  };
  ((s.rooms as unknown[] | undefined) ?? []).forEach((room, i) => checkRoom(room, `/stream/rooms/${i}`, true));
  if (s.emit !== undefined) validateEmit(s.emit, spec, fields, models, checkRoom, bad);
}

const EVENT_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const ROW_EVENT_SUFFIXES = ['created', 'updated', 'deleted'];

// stream.emit: named events a row change causes. The condition becomes the trigger's WHEN clause, so it may only
// look at OLD/NEW columns (no subqueries) and `old` is not available on create, `new` not on delete.
function validateEmit(emit: unknown, spec: Record<string, unknown>, fields: Record<string, FieldSpec>, models: Map<string, ModelSpec>, checkRoom: (room: unknown, at: string, dedupe: boolean) => void, bad: Bad): void {
  if (!Array.isArray(emit) || !emit.length) { bad('/stream/emit', 'must be a non-empty list', 'Example: [{ "name": "task.completed", "on": "update", "when": "old.status <> \'done\' AND new.status = \'done\'", "room": { "ref": "project" }, "data": ["title"] }]'); return; }
  const names = new Set<string>();
  emit.forEach((entry, i) => {
    const at = `/stream/emit/${i}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { bad(at, 'must be an object', '{ "name": "task.completed", "on": "update", "when": "...", "room": { "ref": "project" }, "data": ["title"] }'); return; }
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) if (!['name', 'on', 'when', 'room', 'data'].includes(key)) bad(`${at}/${key}`, `unknown key "${key}"`, 'Use name, on, when, room and data', didYouMean(key, ['name', 'on', 'when', 'room', 'data']));
    if (typeof e.name !== 'string' || !EVENT_NAME.test(e.name) || e.name.length > 40) bad(`${at}/name`, 'must look like "task.completed" (lower case words joined by dots, at most 40 characters)', 'Name the thing and what happened: "order.shipped", "task.completed"');
    else if (ROW_EVENT_SUFFIXES.includes(e.name.split('.').pop() as string) && e.name.split('.')[0] === spec.name) bad(`${at}/name`, `"${e.name}" is already sent for ordinary row changes`, 'Pick a different name; created/updated/deleted events of this model are streamed through "rooms"');
    else if (names.has(e.name)) bad(`${at}/name`, `duplicate event name "${e.name}"`, 'Each event name once per model');
    else names.add(e.name);
    if (!(STREAM_EVENTS as readonly string[]).includes(String(e.on))) bad(`${at}/on`, `must be one of ${STREAM_EVENTS.join(', ')}`, '"on": "update" fires when a row is updated');
    if (e.room === undefined) bad(`${at}/room`, 'is required', 'Where to send it: { "ref": "project" }, { "self": true }, { "tenant": true } or { "user": "assignee" }');
    else checkRoom(e.room, `${at}/room`, false);
    if (e.data !== undefined) {
      if (!Array.isArray(e.data)) bad(`${at}/data`, 'must be a list of field names', '"data": ["title", "status"]');
      else e.data.forEach((f, j) => {
        const field = typeof f === 'string' ? (f === 'id' ? ({ type: 'integer' } as FieldSpec) : fields[f]) : undefined;
        if (!field) bad(`${at}/data/${j}`, `unknown field ${JSON.stringify(f)}`, `Name a field of this model: id, ${Object.keys(fields).join(', ')}`, typeof f === 'string' ? didYouMean(f, ['id', ...Object.keys(fields)]) : undefined);
        else if (field.classification === 'sensitive' || spec.classification === 'sensitive') bad(`${at}/data/${j}`, `"${String(f)}" is sensitive`, 'Events go to everyone in the room; leave sensitive fields out');
      });
    }
    if (e.when !== undefined) {
      if (typeof e.when !== 'string' || !e.when.trim()) { bad(`${at}/when`, 'must be a SQL condition', `Example: "old.status <> 'done' AND new.status = 'done'"`); return; }
      if (e.on === 'create' && /\bold\s*\./i.test(e.when)) bad(`${at}/when`, '"old" does not exist when a row is created', 'Use "new.<field>" only, or use "on": "update"');
      if (e.on === 'delete' && /\bnew\s*\./i.test(e.when)) bad(`${at}/when`, '"new" does not exist when a row is deleted', 'Use "old.<field>" only');
      if (typeof spec.name === 'string' && Object.keys(fields).length) {
        const result = compileCondition(e.when, spec as unknown as ModelSpec, (n) => models.get(n), [...models.keys()], ['old', 'new']);
        for (const issue of result.issues) bad(`${at}/when`, issue.detail, issue.hint, issue.suggestion);
        if (!result.issues.length && result.tables.length) bad(`${at}/when`, 'subqueries are not allowed here', 'Compare old/new columns of this row only; for anything more, use an extension with ctx.emit');
      }
    }
  });
}

function validateAccess(spec: Record<string, unknown>, fieldNames: string[], models: Map<string, ModelSpec>, bad: Bad): void {
  const access = spec.access;
  if (!access || typeof access !== 'object' || Array.isArray(access)) { bad('/access', 'must be an object', 'Example: { "read": "nexus_user_id = $caller" }'); return; }
  if (spec.tenancy === 'global') { bad('/access', 'global models cannot have access rules', 'Access rules limit rows within a tenant; global reference data is shared'); return; }
  for (const key of Object.keys(access)) {
    if (!(ACCESS_KEYS as readonly string[]).includes(key)) {
      const s = didYouMean(key, [...ACCESS_KEYS]);
      bad(`/access/${key}`, `unknown key "${key}"`, s ? `Did you mean "${s}"?` : 'Use "read" and "write"', s);
    }
  }
  if (typeof spec.name !== 'string' || !fieldNames.length) return;
  const own = spec as unknown as ModelSpec;
  const names = [...models.keys()];
  for (const key of ACCESS_KEYS) {
    const rule = (access as Record<string, unknown>)[key];
    if (rule === undefined) continue;
    const result = compileCondition(rule as string, own, (n) => (n === own.name ? own : models.get(n)), names);
    for (const issue of result.issues) bad(`/access/${key}`, issue.detail, issue.hint, issue.suggestion);
  }
}

function validateField(fname: string, raw: unknown, spec: Record<string, unknown>, models: Map<string, ModelSpec>, bad: Bad): void {
  const at = `/fields/${fname}`;
  if (!IDENT.test(fname)) bad(at, 'field names must be lower-case snake_case, at most 24 characters', 'Rename the field, e.g. "due_on"');
  if ((STANDARD_COLUMNS as readonly string[]).includes(fname)) bad(at, `"${fname}" is added by the framework`, 'Remove it from the spec');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { bad(at, 'must be an object', 'Example: { "type": "text", "description": "..." }'); return; }
  const f = raw as Record<string, unknown>;
  for (const key of Object.keys(f)) {
    if (!FIELD_KEYS.includes(key)) {
      const s = didYouMean(key, FIELD_KEYS);
      bad(`${at}/${key}`, `unknown key "${key}"`, s ? `Did you mean "${s}"?` : `Allowed keys: ${FIELD_KEYS.join(', ')}`, s);
    }
  }
  if (typeof f.description !== 'string' || !f.description.trim()) bad(`${at}/description`, 'is required', 'Say what the field means; agents and the API docs rely on it');
  const hasType = f.type !== undefined;
  const hasRef = f.ref !== undefined;
  if (hasType === hasRef) { bad(at, 'set exactly one of "type" or "ref"', 'Use "type" for plain values and "ref": "<model>" to point at another model'); return; }
  if (hasType) {
    if (!FIELD_TYPES.includes(f.type as FieldType)) {
      const s = didYouMean(String(f.type), FIELD_TYPES);
      bad(`${at}/type`, `unknown type ${JSON.stringify(f.type)}`, s ? `Did you mean "${s}"?` : `Types: ${FIELD_TYPES.join(', ')}`, s);
      return;
    }
  } else if (f.ref === USER_REF) {
    if ((spec.tenancy ?? 'tenant') === 'global') bad(`${at}/ref`, 'a global model cannot reference users', 'Make this model tenant-scoped, or drop the reference');
    if (f.onDelete !== undefined && !(ON_DELETE as readonly unknown[]).includes(f.onDelete)) bad(`${at}/onDelete`, `must be one of ${ON_DELETE.join(', ')}`, 'Default is "restrict"');
  } else {
    const target = typeof f.ref === 'string' ? models.get(f.ref) : undefined;
    if (!target) {
      const s = didYouMean(String(f.ref), [...models.keys()]);
      bad(`${at}/ref`, `unknown model ${JSON.stringify(f.ref)}`, s ? `Did you mean "${s}"?` : `Create models/${String(f.ref)}.json first, or use "user" to point at a person. Models: ${[...models.keys()].join(', ') || 'none'}`, s);
    } else if ((spec.tenancy ?? 'tenant') === 'global' && (target.tenancy ?? 'tenant') === 'tenant') {
      bad(`${at}/ref`, `a global model cannot reference tenant model "${target.name}"`, 'Make this model tenant-scoped, or drop the reference');
    }
    if (f.onDelete !== undefined && !(ON_DELETE as readonly unknown[]).includes(f.onDelete)) bad(`${at}/onDelete`, `must be one of ${ON_DELETE.join(', ')}`, 'Default is "restrict"');
    if (f.onDelete === 'set null' && f.required === true) bad(`${at}/onDelete`, '"set null" cannot be combined with "required": true', 'Use "restrict" or "cascade", or make the field optional');
  }
  const type = f.type as FieldType | undefined;
  for (const [rule, allowed] of Object.entries(RULE_TYPES)) {
    if (f[rule] !== undefined && (!type || !allowed.includes(type))) bad(`${at}/${rule}`, `"${rule}" only applies to ${allowed.join(', ')} fields`, `Remove "${rule}" or change the type`);
  }
  if (type && f.onDelete !== undefined) bad(`${at}/onDelete`, '"onDelete" only applies to "ref" fields', 'Remove it');
  if (type === 'enum' && (!Array.isArray(f.values) || !f.values.length || f.values.some((v) => typeof v !== 'string' || !v))) {
    bad(`${at}/values`, 'enum fields need a non-empty list of strings', 'Example: "values": ["open", "done"]');
  }
  if (typeof f.min === 'number' && typeof f.max === 'number' && f.min > f.max) bad(`${at}/min`, `min (${f.min}) is above max (${f.max})`, 'Swap them');
  if (typeof f.minLength === 'number' && typeof f.maxLength === 'number' && f.minLength > f.maxLength) bad(`${at}/minLength`, 'minLength is above maxLength', 'Swap them');
  if (typeof f.precision === 'number' && typeof f.scale === 'number' && f.scale > f.precision) bad(`${at}/scale`, `scale (${f.scale}) is above precision (${f.precision})`, 'Scale counts digits after the decimal point, within precision');
  if (f.default !== undefined && type && !defaultMatches(type, f)) bad(`${at}/default`, `${JSON.stringify(f.default)} does not match type ${type}`, defaultHint(type, f));
}

function defaultMatches(type: FieldType, f: Record<string, unknown>): boolean {
  const d = f.default;
  switch (type) {
    case 'integer': return Number.isInteger(d);
    case 'decimal': return typeof d === 'number';
    case 'boolean': return typeof d === 'boolean';
    case 'date': return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
    case 'timestamp': return typeof d === 'string' && !Number.isNaN(Date.parse(d));
    case 'enum': return typeof d === 'string' && Array.isArray(f.values) && f.values.includes(d);
    case 'json': return true;
    default: return typeof d === 'string';
  }
}

function defaultHint(type: FieldType, f: Record<string, unknown>): string {
  if (type === 'enum') return `Use one of: ${Array.isArray(f.values) ? f.values.join(', ') : '(add "values")'}`;
  if (type === 'date') return 'Use a date string like "2026-12-31"';
  if (type === 'timestamp') return 'Use an ISO timestamp like "2026-12-31T10:00:00Z"';
  return `Use a value of type ${type}`;
}
