import { problem, type Problem } from '../problem.js';
import { checks, columnDef, columnType, commentSql, constraintSql, foreignKeyName, foreignKeySql, indexName, indexSql, qi, registrySql, uniqueName, uniqueSql, viewSql, accessSql, dropAccessSql, streamSql, dropStreamSql, type Lookup } from './compile.js';
import { normalize, type FieldSpec, type ModelSpec } from './spec.js';

// Changes that cannot lose or reject data are generated directly. Changes that can are refused with a hint. In
// `generate` mode (the service) the caller may accept a named destructive change ("model" or "model.field"), and the SQL
// is generated; without it (the CLI project flow) the author writes a manual migration and records it with `--accept`.
const METADATA_KEYS = ['description', 'classification', 'examples', 'unit'];
const strip = (f: FieldSpec): Record<string, unknown> => Object.fromEntries(Object.entries(f).filter(([k]) => !METADATA_KEYS.includes(k)).sort(([a], [b]) => a.localeCompare(b)));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const key = (cols: string[]): string => cols.join(',');

export interface Destructive { model: string; change: 'drop_field' | 'tighten' | 'change_type' | 'drop_model'; field?: string; detail: string; rows?: number }
export interface DiffOptions { generate?: boolean; accept?: string[] }
export interface ModelChange { sql: string[]; problems: Problem[]; destructive: Destructive[] }

export const acceptHint = (target: string): string => `This can lose or reject data. Ask the user to confirm, then resend with "accept": ["${target}"] (CLI: nexus push --accept ${target}); the plan then lists the SQL and what is at risk`;

export function diffModel(beforeRaw: ModelSpec, afterRaw: ModelSpec, lookup: Lookup, options: DiffOptions = {}): ModelChange {
  const before = normalize(beforeRaw);
  const after = normalize(afterRaw);
  const name = after.name;
  const generate = options.generate === true;
  const accepted = (field: string): boolean => (options.accept ?? []).some((a) => a === name || a === `${name}.${field}`);
  const refuse = (detail: string, hint: string, target?: string): Problem => {
    const fix = generate ? (target ? `${hint}. ${acceptHint(target)}` : hint) : `${hint}, then run \`nexus generate --accept ${name}\` to record the spec as applied`;
    return problem('model_change_refused', `models/${name}.json: ${detail}`, fix, { location: { file: `models/${name}.json` } });
  };
  const problems: Problem[] = [];
  const destructive: Destructive[] = [];
  const sql: string[] = [];
  const t = `app.${qi(name)}`;
  const dropped = new Set<string>();
  let viewChanged = false;

  if (before.tenancy !== after.tenancy) problems.push(refuse(`tenancy changed from ${before.tenancy} to ${after.tenancy}, which would expose or hide existing rows`, generate ? 'Create a new model with the other tenancy and copy the data over' : 'Write a manual migration that moves the data'));

  for (const field of Object.keys(before.fields)) {
    if (field in after.fields) continue;
    if (!generate) { problems.push(refuse(`field "${field}" was removed or renamed, which would lose data`, `Write a manual migration (ALTER TABLE ${t} DROP/RENAME COLUMN)`)); continue; }
    if (!accepted(field)) { problems.push(refuse(`field "${field}" was removed or renamed, which would delete its data`, 'To keep the data under a new name, add the new field, copy the values, then remove the old one', `${name}.${field}`)); continue; }
    dropped.add(field);
    sql.push(`ALTER TABLE ${t} DROP COLUMN ${qi(field)};`);
    destructive.push({ model: name, change: 'drop_field', field, detail: `drops column ${field} and every value in it` });
    viewChanged = true;
  }

  for (const [field, f] of Object.entries(after.fields)) {
    const old = before.fields[field];
    if (!old) {
      if (f.required && f.default === undefined) {
        problems.push(refuse(`new required field "${field}" has no default, so existing rows would be invalid`, `Add a "default" to the field or make it optional`));
        continue;
      }
      sql.push(`ALTER TABLE ${t} ADD COLUMN ${columnDef(f, field)};`, ...constraintSql(after, field, lookup));
      viewChanged = true;
      continue;
    }
    if (same(strip(old), strip(f))) continue;
    if (old.type === 'enum' && f.type === 'enum' && same({ ...strip(old), values: 0 }, { ...strip(f), values: 0 }) && (old.values ?? []).every((v) => (f.values ?? []).includes(v))) {
      const check = checks(name, field, f).find((c) => c.name.endsWith('_enum'));
      if (check) sql.push(`ALTER TABLE ${t} DROP CONSTRAINT ${qi(check.name)};`, `ALTER TABLE ${t} ADD CONSTRAINT ${qi(check.name)} CHECK (${check.expr});`);
      continue;
    }
    if (!generate) {
      problems.push(refuse(`rules or type of field "${field}" changed, which could reject or rewrite existing rows`, `Write a manual migration for the new rules (type, required, default, min/max, length, pattern, unique, enum values removed)`));
      continue;
    }
    if (old.ref !== f.ref) {
      problems.push(refuse(`field "${field}" changed what it points to`, 'Add a new reference field, copy the values, then remove the old field (accepting its removal)'));
      continue;
    }
    const oldChecks = new Map(checks(name, field, old).map((c) => [c.name, c.expr]));
    const newChecks = new Map(checks(name, field, f).map((c) => [c.name, c.expr]));
    const dropChecks = [...oldChecks].filter(([n, e]) => newChecks.get(n) !== e).map(([n]) => n);
    const addChecks = [...newChecks].filter(([n, e]) => oldChecks.get(n) !== e);
    const typeChanged = columnType(old) !== columnType(f);
    const tightens = (!old.required && !!f.required) || (!old.unique && !!f.unique) || addChecks.length > 0 || typeChanged;
    if (tightens && !accepted(field)) {
      const what = [typeChanged ? 'the type' : '', !old.required && f.required ? 'required' : '', !old.unique && f.unique ? 'unique' : '', addChecks.length ? 'its value rules' : ''].filter(Boolean).join(', ');
      problems.push(refuse(`field "${field}" is now stricter (${what}), which could reject or rewrite existing rows`, 'Loosening a field (optional, no unique, fewer rules) needs no confirmation', `${name}.${field}`));
      continue;
    }
    if (tightens) destructive.push({ model: name, change: typeChanged ? 'change_type' : 'tighten', field, detail: typeChanged ? `converts ${field} to ${columnType(f)}; rows that cannot be converted make the change fail` : `adds rules to ${field}; existing rows that break them make the change fail` });
    for (const n of dropChecks) sql.push(`ALTER TABLE ${t} DROP CONSTRAINT ${qi(n)};`);
    if (typeChanged) {
      sql.push(`ALTER TABLE ${t} ALTER COLUMN ${qi(field)} DROP DEFAULT;`, `ALTER TABLE ${t} ALTER COLUMN ${qi(field)} TYPE ${columnType(f)} USING ${qi(field)}::${columnType(f)};`);
      viewChanged = true;
    }
    if (!!old.required !== !!f.required) sql.push(`ALTER TABLE ${t} ALTER COLUMN ${qi(field)} ${f.required ? 'SET' : 'DROP'} NOT NULL;`);
    if (typeChanged || !same(old.default, f.default)) {
      const col = columnDef(f, field);
      const def = / DEFAULT (.*)$/.exec(col)?.[1];
      if (def !== undefined) sql.push(`ALTER TABLE ${t} ALTER COLUMN ${qi(field)} SET DEFAULT ${def};`);
      else if (!typeChanged) sql.push(`ALTER TABLE ${t} ALTER COLUMN ${qi(field)} DROP DEFAULT;`);
    }
    for (const [n, e] of addChecks) sql.push(`ALTER TABLE ${t} ADD CONSTRAINT ${qi(n)} CHECK (${e});`);
    if (old.unique && !f.unique) sql.push(`ALTER TABLE ${t} DROP CONSTRAINT ${qi(uniqueName(name, [field]))};`);
    if (!old.unique && f.unique) sql.push(uniqueSql(after, [field]));
    if (f.ref !== undefined && old.onDelete !== f.onDelete) sql.push(`ALTER TABLE ${t} DROP CONSTRAINT ${qi(foreignKeyName(name, field))};`, foreignKeySql(after, field, lookup));
  }

  for (const kind of ['unique', 'indexes'] as const) {
    const was = new Set((before[kind] ?? []).map(key));
    const now = new Set((after[kind] ?? []).map(key));
    for (const cols of after[kind] ?? []) if (!was.has(key(cols))) sql.push(kind === 'unique' ? uniqueSql(after, cols) : indexSql(after, cols));
    for (const cols of before[kind] ?? []) {
      // Postgres removes constraints and indexes that contain a dropped column by itself.
      if (now.has(key(cols)) || cols.some((c) => dropped.has(c))) continue;
      sql.push(kind === 'unique' ? `ALTER TABLE ${t} DROP CONSTRAINT ${qi(uniqueName(name, cols))};` : `DROP INDEX app.${qi(indexName(name, cols))};`);
    }
  }

  if (problems.length) return { sql: [], problems, destructive: [] };
  if (!same(before.access ?? null, after.access ?? null)) {
    if (before.access) sql.push(dropAccessSql(before));
    viewChanged = true;
    sql.push(...accessSql(after, lookup));
  }
  if (!same(before.stream ?? null, after.stream ?? null)) {
    if (before.stream) sql.push(dropStreamSql(before));
    sql.push(...streamSql(after));
  }
  // The view selects the columns, so it has to go before columns are dropped or retyped and come back at the end.
  if (viewChanged) {
    sql.unshift(`DROP VIEW api.${qi(name)};`);
    sql.push(...viewSql(after, lookup));
  } else if (!same(before, after)) sql.push(...commentSql(after));
  if (!same(before, after)) sql.push(...registrySql(after), `NOTIFY pgrst, 'reload schema';`);
  return { sql, problems, destructive };
}
