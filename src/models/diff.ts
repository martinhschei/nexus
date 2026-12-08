import { problem, type Problem } from '../problem.js';
import { checks, columnDef, commentSql, constraintSql, indexName, indexSql, qi, registrySql, uniqueName, uniqueSql, viewSql, accessSql, dropAccessSql, type Lookup } from './compile.js';
import { normalize, type FieldSpec, type ModelSpec } from './spec.js';

// Generated changes are limited to ones that cannot lose or rewrite data. Everything else is refused with
// a hint: the author writes a manual migration, then records the spec with `nexus generate --accept <model>`.
const METADATA_KEYS = ['description', 'classification', 'examples', 'unit'];
const strip = (f: FieldSpec): Record<string, unknown> => Object.fromEntries(Object.entries(f).filter(([k]) => !METADATA_KEYS.includes(k)).sort(([a], [b]) => a.localeCompare(b)));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const key = (cols: string[]): string => cols.join(',');

export interface ModelChange { sql: string[]; problems: Problem[] }

export function diffModel(beforeRaw: ModelSpec, afterRaw: ModelSpec, lookup: Lookup): ModelChange {
  const before = normalize(beforeRaw);
  const after = normalize(afterRaw);
  const name = after.name;
  const refuse = (detail: string, hint: string): Problem => problem('model_change_refused', `models/${name}.json: ${detail}`, `${hint}, then run \`nexus generate --accept ${name}\` to record the spec as applied`, { location: { file: `models/${name}.json` } });
  const problems: Problem[] = [];
  const sql: string[] = [];
  const t = `app.${qi(name)}`;
  let viewChanged = false;

  if (before.tenancy !== after.tenancy) problems.push(refuse(`tenancy changed from ${before.tenancy} to ${after.tenancy}, which would expose or hide existing rows`, 'Write a manual migration that moves the data'));

  for (const field of Object.keys(before.fields)) {
    if (!(field in after.fields)) problems.push(refuse(`field "${field}" was removed or renamed, which would lose data`, `Write a manual migration (ALTER TABLE ${t} DROP/RENAME COLUMN)`));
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
    problems.push(refuse(`rules or type of field "${field}" changed, which could reject or rewrite existing rows`, `Write a manual migration for the new rules (type, required, default, min/max, length, pattern, unique, enum values removed)`));
  }

  for (const kind of ['unique', 'indexes'] as const) {
    const was = new Set((before[kind] ?? []).map(key));
    const now = new Set((after[kind] ?? []).map(key));
    for (const cols of after[kind] ?? []) if (!was.has(key(cols))) sql.push(kind === 'unique' ? uniqueSql(after, cols) : indexSql(after, cols));
    for (const cols of before[kind] ?? []) {
      if (now.has(key(cols))) continue;
      sql.push(kind === 'unique' ? `ALTER TABLE ${t} DROP CONSTRAINT ${qi(uniqueName(name, cols))};` : `DROP INDEX app.${qi(indexName(name, cols))};`);
    }
  }

  if (problems.length) return { sql: [], problems };
  if (!same(before.access ?? null, after.access ?? null)) {
    if (before.access) sql.push(dropAccessSql(before));
    viewChanged = true;
    sql.push(...accessSql(after, lookup));
  }
  if (viewChanged) sql.push(`DROP VIEW api.${qi(name)};`, ...viewSql(after, lookup));
  else if (!same(before, after)) sql.push(...commentSql(after));
  if (!same(before, after)) sql.push(...registrySql(after), `NOTIFY pgrst, 'reload schema';`);
  return { sql, problems };
}
