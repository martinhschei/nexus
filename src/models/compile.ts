import { createHash } from 'node:crypto';
import { DEFAULT_WRITE, compileCondition } from './access.js';
import { USER_REF, normalize, type FieldSpec, type ModelSpec, type StreamRoom } from './spec.js';

// Spec -> SQL. Tables live in schema `app` (never exposed); the REST surface is the view `api.<name>`.
// Every generated statement is deterministic so snapshots and diffs stay stable.
export type Lookup = (name: string) => ModelSpec | undefined;

export const qi = (s: string): string => `"${s.replace(/"/g, '""')}"`;
export const ql = (s: string): string => `'${s.replace(/'/g, "''")}'`;

// Postgres identifiers are limited to 63 bytes; long multi-column names get a hash suffix.
export function ident(...parts: string[]): string {
  const name = parts.join('_');
  return name.length <= 63 ? name : `${name.slice(0, 54)}_${createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
}

export const isTenant = (spec: ModelSpec): boolean => (spec.tenancy ?? 'tenant') === 'tenant';
export const fieldColumns = (spec: ModelSpec): string[] => Object.keys(spec.fields);

export function columnType(f: FieldSpec): string {
  if (f.ref === USER_REF) return 'uuid';
  if (f.ref !== undefined) return 'bigint';
  switch (f.type) {
    case 'integer': return 'bigint';
    case 'decimal': return `numeric(${f.precision ?? 18}, ${f.scale ?? 2})`;
    case 'boolean': return 'boolean';
    case 'date': return 'date';
    case 'timestamp': return 'timestamptz';
    case 'json': return 'jsonb';
    default: return 'text';
  }
}

function literal(f: FieldSpec, v: unknown): string {
  switch (f.type) {
    case 'integer':
    case 'decimal': return String(v);
    case 'boolean': return v ? 'true' : 'false';
    case 'json': return `${ql(JSON.stringify(v))}::jsonb`;
    default: return ql(String(v));
  }
}

export function checks(table: string, field: string, f: FieldSpec): Array<{ name: string; expr: string }> {
  const col = qi(field);
  const out: Array<{ name: string; expr: string }> = [];
  const add = (suffix: string, expr: string) => out.push({ name: ident(table, field, suffix), expr });
  if (f.type === 'email') add('email', `${col} ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'`);
  if (f.type === 'url') add('url', `${col} ~ '^https?://'`);
  if (f.type === 'enum') add('enum', `${col} IN (${(f.values ?? []).map(ql).join(', ')})`);
  if (f.min !== undefined) add('min', `${col} >= ${f.min}`);
  if (f.max !== undefined) add('max', `${col} <= ${f.max}`);
  if (f.minLength !== undefined) add('minlength', `char_length(${col}) >= ${f.minLength}`);
  if (f.maxLength !== undefined) add('maxlength', `char_length(${col}) <= ${f.maxLength}`);
  if (f.pattern !== undefined) add('pattern', `${col} ~ ${ql(f.pattern)}`);
  return out;
}

export const uniqueName = (table: string, cols: string[]): string => ident(table, ...cols, 'key');
export const indexName = (table: string, cols: string[]): string => ident(table, ...cols, 'idx');

export function columnDef(f: FieldSpec, field: string): string {
  let def = `${qi(field)} ${columnType(f)}`;
  if (f.required) def += ' NOT NULL';
  if (f.default !== undefined) def += ` DEFAULT ${literal(f, f.default)}`;
  return def;
}

export const foreignKeyName = (table: string, field: string): string => ident(table, field, 'fkey');

function foreignKey(spec: ModelSpec, field: string, f: FieldSpec, lookup: Lookup): string {
  const table = spec.name;
  const action = (f.onDelete ?? 'restrict').toUpperCase();
  const name = foreignKeyName(table, field);
  if (f.ref === USER_REF) {
    // Composite key: a row can only point at a user of its own tenant.
    const onDelete = action === 'SET NULL' ? `SET NULL (${qi(field)})` : action;
    return `CONSTRAINT ${qi(name)} FOREIGN KEY (nexus_tenant_id, ${qi(field)}) REFERENCES core.users (tenant_id, id) ON DELETE ${onDelete}`;
  }
  const target = lookup(f.ref as string);
  const targetTable = `app.${qi(f.ref as string)}`;
  if (isTenant(spec) && target && isTenant(target)) {
    // Composite key: a row can only point at a row of its own tenant.
    const onDelete = action === 'SET NULL' ? `SET NULL (${qi(field)})` : action;
    return `CONSTRAINT ${qi(name)} FOREIGN KEY (nexus_tenant_id, ${qi(field)}) REFERENCES ${targetTable} (nexus_tenant_id, id) ON DELETE ${onDelete}`;
  }
  return `CONSTRAINT ${qi(name)} FOREIGN KEY (${qi(field)}) REFERENCES ${targetTable} (id) ON DELETE ${action}`;
}

export const foreignKeySql = (spec: ModelSpec, field: string, lookup: Lookup): string => `ALTER TABLE app.${qi(spec.name)} ADD ${foreignKey(spec, field, spec.fields[field] as FieldSpec, lookup)};`;

export function constraintSql(spec: ModelSpec, field: string, lookup: Lookup): string[] {
  const f = spec.fields[field] as FieldSpec;
  const t = `app.${qi(spec.name)}`;
  const out = checks(spec.name, field, f).map((c) => `ALTER TABLE ${t} ADD CONSTRAINT ${qi(c.name)} CHECK (${c.expr});`);
  if (f.ref !== undefined) out.push(`ALTER TABLE ${t} ADD ${foreignKey(spec, field, f, lookup)};`);
  if (f.unique) out.push(uniqueSql(spec, [field]));
  return out;
}

export function uniqueSql(spec: ModelSpec, cols: string[]): string {
  const list = [...(isTenant(spec) ? ['nexus_tenant_id'] : []), ...cols].map(qi).join(', ');
  return `ALTER TABLE app.${qi(spec.name)} ADD CONSTRAINT ${qi(uniqueName(spec.name, cols))} UNIQUE (${list});`;
}

export function indexSql(spec: ModelSpec, cols: string[]): string {
  const list = [...(isTenant(spec) ? ['nexus_tenant_id'] : []), ...cols].map(qi).join(', ');
  return `CREATE INDEX ${qi(indexName(spec.name, cols))} ON app.${qi(spec.name)} (${list});`;
}

function rule(spec: ModelSpec, text: string, lookup: Lookup): string {
  const result = compileCondition(text, spec, lookup, []);
  if (!result.sql) throw new Error(`invalid access rule on ${spec.name}: ${result.issues.map((i) => i.detail).join('; ')}`);
  return result.sql;
}

// Row-level write rule: checked by triggers on the table, so it holds for every path that reaches it.
export function accessSql(spec: ModelSpec, lookup: Lookup): string[] {
  if (!spec.access) return [];
  const t = `app.${qi(spec.name)}`;
  const fn = `app.${qi(ident(spec.name, 'access'))}`;
  const write = rule(spec, spec.access.write ?? DEFAULT_WRITE, lookup);
  return [
    `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $nexus$
DECLARE rid bigint;
BEGIN
  IF authz.is_service() THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP = 'DELETE' OR TG_WHEN = 'BEFORE' THEN rid := OLD.id; ELSE rid := NEW.id; END IF;
  IF NOT EXISTS (SELECT 1 FROM ${t} AS ${qi(spec.name)} WHERE ${qi(spec.name)}.id = rid AND (${write})) THEN
    RAISE EXCEPTION 'access rule for ${spec.name} denies this change' USING ERRCODE = '42501', HINT = 'The model rule access.write is not satisfied for this row by the calling user';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $nexus$;`,
    `REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC;`,
    `CREATE TRIGGER nexus_access_before BEFORE UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
    `CREATE TRIGGER nexus_access_after AFTER INSERT OR UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${fn}();`
  ];
}

export const dropAccessSql = (spec: ModelSpec): string => `DROP FUNCTION IF EXISTS app.${qi(ident(spec.name, 'access'))}() CASCADE;`;

// Live stream: one trigger writes the change to the outbox for every room the model declares.
export function streamSql(input: ModelSpec): string[] {
  const spec = normalize(input);
  if (!spec.stream) return [];
  const descriptor = (room: StreamRoom): Record<string, string | undefined> => {
    if ('ref' in room) return { k: 'ref', f: room.ref, m: spec.fields[room.ref]?.ref };
    if ('user' in room) return { k: 'user', f: room.user };
    return { k: 'self' in room ? 'self' : 'tenant' };
  };
  const out: string[] = [];
  if (spec.stream.rooms.length) {
    const ops = (spec.stream.events ?? []).map((e) => ({ create: 'INSERT', update: 'UPDATE', delete: 'DELETE' })[e]).join(' OR ');
    out.push(`CREATE TRIGGER nexus_stream AFTER ${ops} ON app.${qi(spec.name)} FOR EACH ROW EXECUTE FUNCTION events.emit_change(${ql(JSON.stringify(spec.stream.rooms.map(descriptor)))});`);
  }
  // Named events: the condition is the trigger's WHEN clause, so a change that does not match costs nothing.
  for (const e of spec.stream.emit ?? []) {
    const when = e.when ? compileCondition(e.when, spec, () => undefined, [], ['old', 'new']).sql : undefined;
    out.push(`CREATE TRIGGER ${qi(emitTrigger(e.name))} AFTER ${({ create: 'INSERT', update: 'UPDATE', delete: 'DELETE' })[e.on]} ON app.${qi(spec.name)} FOR EACH ROW${when ? ` WHEN (${when})` : ''} EXECUTE FUNCTION events.emit_named(${ql(JSON.stringify({ name: e.name, room: descriptor(e.room), data: e.data ?? [] }))});`);
  }
  return out;
}

const emitTrigger = (name: string): string => `nexus_emit_${name.replace(/\./g, '_')}`.slice(0, 63);

export const dropStreamSql = (spec: ModelSpec): string =>
  [`DROP TRIGGER IF EXISTS nexus_stream ON app.${qi(spec.name)};`, ...(spec.stream?.emit ?? []).map((e) => `DROP TRIGGER IF EXISTS ${qi(emitTrigger(e.name))} ON app.${qi(spec.name)};`)].join('\n');

export function viewSql(spec: ModelSpec, lookup: Lookup): string[] {
  const cols = ['id', ...(isTenant(spec) ? ['nexus_tenant_id'] : []), 'nexus_user_id', 'external_id', ...fieldColumns(spec), 'created_at', 'updated_at'].map(qi).join(', ');
  const read = spec.access?.read ? ` AND (authz.is_service() OR (${rule(spec, spec.access.read, lookup)}))` : '';
  const where = isTenant(spec) ? ` WHERE authz.tenant_visible(nexus_tenant_id)${read}` : '';
  const v = `api.${qi(spec.name)}`;
  const out = [`CREATE VIEW ${v} WITH (security_barrier = true) AS SELECT ${cols} FROM app.${qi(spec.name)}${where} WITH CHECK OPTION;`];
  if (isTenant(spec)) out.push(`ALTER VIEW ${v} ALTER COLUMN nexus_tenant_id SET DEFAULT authz.current_tenant();`);
  out.push(`ALTER VIEW ${v} ALTER COLUMN nexus_user_id SET DEFAULT authz.current_user_id();`);
  return [...out, ...grantSql(spec), ...commentSql(spec, true)];
}

export function grantSql(spec: ModelSpec): string[] {
  const v = `api.${qi(spec.name)}`;
  const writable = ['external_id', ...fieldColumns(spec)].map(qi).join(', ');
  const all = 'web_user, integration, service';
  if (isTenant(spec)) {
    return [
      `GRANT SELECT, DELETE ON ${v} TO ${all};`,
      `GRANT INSERT (${writable}), UPDATE (${writable}) ON ${v} TO ${all};`,
      // Only the service role may choose the tenant; everyone else gets it from the token.
      `GRANT INSERT (nexus_tenant_id) ON ${v} TO service;`
    ];
  }
  return [
    `GRANT SELECT ON ${v} TO ${all};`,
    `GRANT DELETE ON ${v} TO service;`,
    `GRANT INSERT (${writable}), UPDATE (${writable}) ON ${v} TO service;`
  ];
}

export function commentSql(spec: ModelSpec, viewOnly = false): string[] {
  const out: string[] = [];
  const targets = viewOnly ? [`VIEW api.${qi(spec.name)}`] : [`TABLE app.${qi(spec.name)}`, `VIEW api.${qi(spec.name)}`];
  for (const target of targets) {
    const prefix = target.startsWith('VIEW') ? `api.${qi(spec.name)}` : `app.${qi(spec.name)}`;
    out.push(`COMMENT ON ${target} IS ${ql(spec.description)};`);
    for (const [field, f] of Object.entries(spec.fields)) out.push(`COMMENT ON COLUMN ${prefix}.${qi(field)} IS ${ql(f.description)};`);
  }
  return out;
}

export function registrySql(spec: ModelSpec): string[] {
  return [
    `INSERT INTO core.models (name, description, tenancy, classification, spec) VALUES (${ql(spec.name)}, ${ql(spec.description)}, ${ql(spec.tenancy ?? 'tenant')}, ${ql(spec.classification ?? 'internal')}, ${ql(JSON.stringify(spec))}::jsonb) ` +
    `ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description, tenancy = EXCLUDED.tenancy, classification = EXCLUDED.classification, spec = EXCLUDED.spec, updated_at = now();`
  ];
}

// Everything needed for a new model. The trailing NOTIFY makes PostgREST reload its schema cache on commit.
// Split in two so that models whose access rules read each other can create all tables before any view.
export function createSql(input: ModelSpec, lookup: Lookup): string[] {
  const parts = createParts(input, lookup);
  return [...parts.tables, ...parts.views];
}

export function createParts(input: ModelSpec, lookup: Lookup): { tables: string[]; views: string[] } {
  const spec = normalize(input);
  const t = `app.${qi(spec.name)}`;
  const defs = [
    'id bigint GENERATED ALWAYS AS IDENTITY',
    ...(isTenant(spec) ? ['nexus_tenant_id uuid NOT NULL REFERENCES core.tenants (id)'] : []),
    'nexus_user_id uuid NOT NULL REFERENCES core.users (id)',
    'external_id text',
    ...Object.entries(spec.fields).map(([field, f]) => columnDef(f, field)),
    'created_at timestamptz NOT NULL DEFAULT now()',
    'updated_at timestamptz NOT NULL DEFAULT now()',
    `CONSTRAINT ${qi(ident(spec.name, 'pkey'))} PRIMARY KEY (id)`,
    ...(isTenant(spec)
      ? [`CONSTRAINT ${qi(ident(spec.name, 'tenant_id', 'key'))} UNIQUE (nexus_tenant_id, id)`, `CONSTRAINT ${qi(ident(spec.name, 'tenant_external_id', 'key'))} UNIQUE (nexus_tenant_id, external_id)`]
      : [`CONSTRAINT ${qi(ident(spec.name, 'external_id', 'key'))} UNIQUE (external_id)`])
  ];
  const out = [`CREATE TABLE ${t} (\n  ${defs.join(',\n  ')}\n);`];
  for (const field of fieldColumns(spec)) out.push(...constraintSql(spec, field, lookup));
  for (const cols of spec.unique ?? []) out.push(uniqueSql(spec, cols));
  for (const cols of spec.indexes ?? []) out.push(indexSql(spec, cols));
  out.push(`CREATE TRIGGER ${qi(ident(spec.name, 'touch'))} BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();`);
  out.push(`CREATE TRIGGER nexus_audit AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION audit.log_change();`);
  out.push(...accessSql(spec, lookup));
  out.push(...streamSql(spec));
  const views = [...viewSql(spec, lookup), ...commentSql(spec).filter((s) => s.startsWith('COMMENT ON TABLE') || s.includes(` ON COLUMN app.`)), ...registrySql(spec), `NOTIFY pgrst, 'reload schema';`];
  return { tables: out, views };
}
