import { loadModule, parseSync } from '@libpg-query/parser';
import { didYouMean } from '../problem.js';
import type { ModelSpec } from './spec.js';

await loadModule();

// A model's `access` rules are plain SQL conditions over one row of the model (e.g. "who may see or change it").
// They are parsed with the real Postgres parser and only a small, side-effect-free subset is accepted. Tables named
// in subqueries are model names; they are replaced by the tenant's rows of that model, so a rule can never see
// another tenant's data. `$caller` is the id of the user making the request.
export const ACCESS_KEYS = ['read', 'write'] as const;
export const DEFAULT_WRITE = 'nexus_user_id = $caller';

const PREFIX = 'SELECT 1 WHERE ';
const CALLER = '_caller';
const OPERATORS = ['=', '<>', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '||', '~~', '!~~', '~~*', '!~~*'];
const FUNCTIONS = ['lower', 'upper', 'length', 'abs', 'now'];
const TYPES = ['uuid', 'text', 'int4', 'int8', 'bool', 'numeric', 'date', 'timestamptz'];
const SYSTEM_COLUMNS = ['id', 'external_id', 'nexus_tenant_id', 'nexus_user_id', 'created_at', 'updated_at'];
const BANNED_CLAUSES = ['groupClause', 'havingClause', 'sortClause', 'limitCount', 'limitOffset', 'lockingClause', 'withClause', 'intoClause', 'windowClause', 'distinctClause', 'valuesLists', 'larg', 'rarg'];
const hasBanned = (select: Record<string, unknown>): string[] => BANNED_CLAUSES.filter((k) => select[k] !== undefined && select[k] !== null && !(Array.isArray(select[k]) && !(select[k] as unknown[]).length));

export interface AccessIssue { detail: string; hint: string; suggestion?: string }
export interface CompiledCondition { sql?: string; issues: AccessIssue[]; tables: string[] }

type Node = Record<string, any>;
interface Splice { at: number; length: number; text: string }

const columnsOf = (spec: ModelSpec): string[] => [...SYSTEM_COLUMNS.filter((c) => c !== 'nexus_tenant_id' || (spec.tenancy ?? 'tenant') === 'tenant'), ...Object.keys(spec.fields)];
const kindOf = (node: Node): string => Object.keys(node)[0] as string;

export function compileCondition(raw: string, own: ModelSpec, lookup: (name: string) => ModelSpec | undefined, modelNames: string[], qualifiers?: string[]): CompiledCondition {
  const issues: AccessIssue[] = [];
  const tables = new Set<string>();
  const splices: Splice[] = [];
  const bad = (detail: string, hint: string, suggestion?: string) => { issues.push({ detail, hint, ...(suggestion ? { suggestion } : {}) }); };

  if (typeof raw !== 'string' || !raw.trim()) return { issues: [{ detail: 'the rule must be a non-empty SQL condition', hint: 'Example: "nexus_user_id = $caller"' }], tables: [] };
  const text = PREFIX + raw.replace(/\$caller\b/g, CALLER);
  if (/\$\d|--|\/\*|;/.test(raw)) bad('comments, semicolons and parameters are not allowed', 'Write one SQL condition without ";", "--" or "/* */"; use $caller for the current user');
  let ast: Node;
  try { ast = parseSync(text) as Node; } catch (error) {
    return { issues: [{ detail: `not valid SQL: ${(error as Error).message}`, hint: 'Write a boolean SQL condition, e.g. "nexus_user_id = $caller OR EXISTS (SELECT 1 FROM note_share s WHERE s.note = note.id AND s.person = $caller)"' }], tables: [] };
  }
  const stmts = ast.stmts as Node[];
  const select = stmts.length === 1 ? (stmts[0] as Node).stmt?.SelectStmt as Node | undefined : undefined;
  if (!select || select.fromClause || hasBanned(select).length) {
    return { issues: [{ detail: 'the rule must be a single condition', hint: 'Remove everything except the boolean condition itself' }], tables: [] };
  }

  type Scope = Map<string, ModelSpec>;
  const top: Scope = new Map((qualifiers ?? [own.name]).map((q) => [q, own] as [string, ModelSpec]));

  const unknownColumn = (name: string, candidates: string[], where: string) => {
    const s = didYouMean(name, candidates);
    bad(`unknown column "${name}"${where}`, s ? `Did you mean "${s}"?` : `Columns: ${candidates.join(', ')}`, s);
  };

  function column(node: Node, scopes: Scope[]): void {
    const parts = (node.fields as Node[]).map((f) => (f.String ? (f.String.sval as string) : '*'));
    const loc = node.location as number;
    if (parts.length === 1 && parts[0] === CALLER) {
      if (text.substr(loc, CALLER.length) === CALLER) splices.push({ at: loc, length: CALLER.length, text: 'authz.current_user_id()' });
      return;
    }
    if (parts.includes('*')) { if (parts.length === 1) return; }
    if (parts.length === 1 && qualifiers) { bad(`column "${parts[0]}" needs old. or new.`, `Write ${qualifiers.map((q) => `${q}.${parts[0]}`).join(' or ')}`); return; }
    if (parts.length === 1) {
      const name = parts[0] as string;
      for (const scope of scopes) {
        if ([...scope.values()].some((spec) => columnsOf(spec).includes(name))) return;
      }
      unknownColumn(name, [...new Set(scopes.flatMap((s) => [...s.values()].flatMap(columnsOf)))], '');
      return;
    }
    if (parts.length === 2) {
      const [qualifier, name] = parts as [string, string];
      const spec = scopes.map((s) => s.get(qualifier)).find(Boolean);
      if (!spec) {
        const names = scopes.flatMap((s) => [...s.keys()]);
        const s = didYouMean(qualifier, names);
        bad(`unknown table or alias "${qualifier}"`, s ? `Did you mean "${s}"?` : `Use one of: ${names.join(', ')}`, s);
      } else if (name !== '*' && !columnsOf(spec).includes(name)) unknownColumn(name, columnsOf(spec), ` on "${qualifier}"`);
      return;
    }
    bad('schema-qualified names are not allowed', 'Use "model.column" or "alias.column"');
  }

  function range(node: Node, inner: Scope): void {
    const kind = kindOf(node);
    if (kind === 'JoinExpr') {
      const j = node.JoinExpr as Node;
      range(j.larg, inner); range(j.rarg, inner);
      if (!['JOIN_INNER', 'JOIN_LEFT'].includes(j.jointype)) bad('only inner and left joins are allowed', 'Use JOIN or LEFT JOIN, or move the condition into WHERE');
      return;
    }
    if (kind !== 'RangeVar') { bad(`"${kind}" is not allowed in FROM`, 'Select only from model tables, e.g. FROM note_share s'); return; }
    const rv = node.RangeVar as Node;
    const name = rv.relname as string;
    if (rv.schemaname || rv.catalogname) { bad('schema-qualified tables are not allowed', 'Use the model name, e.g. note_share'); return; }
    const spec = lookup(name);
    if (!spec) {
      const s = didYouMean(name, modelNames);
      bad(`unknown model "${name}" in FROM`, s ? `Did you mean "${s}"?` : `Models: ${modelNames.join(', ') || 'none'}. Create that model first`, s);
      return;
    }
    if (!rv.alias?.aliasname) { bad(`"${name}" needs an alias`, `Write FROM ${name} ${name.charAt(0)} and refer to its columns as ${name.charAt(0)}.column`); return; }
    if (text.substr(rv.location as number, name.length) !== name) { bad(`do not quote "${name}"`, 'Use plain lower-case names'); return; }
    tables.add(name);
    inner.set(rv.alias.aliasname as string, spec);
    const replacement = (spec.tenancy ?? 'tenant') === 'tenant'
      ? `(SELECT * FROM app."${name}" WHERE nexus_tenant_id = authz.current_tenant())`
      : `app."${name}"`;
    splices.push({ at: rv.location as number, length: name.length, text: replacement });
  }

  function sublink(node: Node, scopes: Scope[]): void {
    const type = node.subLinkType as string;
    if (!['EXISTS_SUBLINK', 'ANY_SUBLINK', 'EXPR_SUBLINK'].includes(type)) { bad('only EXISTS, IN (SELECT ...) and scalar subqueries are allowed', 'Use EXISTS (SELECT 1 FROM ...)'); return; }
    const sub = (node.subselect as Node).SelectStmt as Node;
    const disallowed = hasBanned(sub);
    if (disallowed.length) { bad(`subqueries may only use SELECT, FROM and WHERE (found ${disallowed.join(', ')})`, 'Remove GROUP BY, ORDER BY, LIMIT, WITH and similar clauses'); return; }
    const inner: Scope = new Map();
    for (const from of (sub.fromClause as Node[] | undefined) ?? []) range(from, inner);
    const next = [inner, ...scopes];
    for (const t of (sub.targetList as Node[] | undefined) ?? []) expr((t.ResTarget as Node).val, next);
    if (node.testexpr) expr(node.testexpr, scopes);
    if (sub.whereClause) expr(sub.whereClause, next);
  }

  function expr(node: Node | undefined, scopes: Scope[]): void {
    if (!node) return;
    const kind = kindOf(node);
    const n = node[kind] as Node;
    switch (kind) {
      case 'BoolExpr': for (const a of n.args as Node[]) expr(a, scopes); return;
      case 'A_Expr': {
        const k = n.kind as string;
        const op = ((n.name as Node[])[0] as Node).String.sval as string;
        if (['AEXPR_OP', 'AEXPR_IN', 'AEXPR_LIKE', 'AEXPR_ILIKE', 'AEXPR_BETWEEN', 'AEXPR_NOT_BETWEEN', 'AEXPR_DISTINCT', 'AEXPR_NOT_DISTINCT'].includes(k) && (k !== 'AEXPR_OP' || OPERATORS.includes(op))) {
          expr(n.lexpr as Node, scopes); expr(n.rexpr as Node, scopes);
        } else bad(`operator "${op}" is not allowed`, `Allowed: ${OPERATORS.join(' ')} IN LIKE ILIKE BETWEEN IS [NOT] DISTINCT FROM`);
        return;
      }
      case 'List': for (const a of n.items as Node[]) expr(a, scopes); return;
      case 'NullTest': expr(n.arg as Node, scopes); return;
      case 'BooleanTest': expr(n.arg as Node, scopes); return;
      case 'ColumnRef': column(n, scopes); return;
      case 'A_Const': {
        const s = (n.sval as Node | undefined)?.sval;
        if (typeof s === 'string' && s.includes('authz')) bad('string constants may not mention internals', 'Remove it');
        return;
      }
      case 'SubLink': sublink(n, scopes); return;
      case 'CoalesceExpr': for (const a of n.args as Node[]) expr(a, scopes); return;
      case 'SQLValueFunction': return;
      case 'TypeCast': {
        const names = ((n.typeName as Node).names as Node[]).map((x) => x.String.sval as string).filter((x) => x !== 'pg_catalog');
        if (names.length !== 1 || !TYPES.includes(names[0] as string)) bad(`cast to "${names.join('.')}" is not allowed`, `Allowed types: ${TYPES.join(', ')}`);
        expr(n.arg as Node, scopes);
        return;
      }
      case 'FuncCall': {
        const names = (n.funcname as Node[]).map((x) => x.String.sval as string);
        if (names.length !== 1 || !FUNCTIONS.includes(names[0] as string) || n.agg_star || n.agg_filter || n.over || n.agg_distinct || n.agg_order || n.func_variadic) {
          bad(`function "${names.join('.')}" is not allowed`, `Allowed functions: ${FUNCTIONS.join(', ')}`);
        } else for (const a of (n.args as Node[] | undefined) ?? []) expr(a, scopes);
        return;
      }
      default: bad(`"${kind}" is not allowed in a rule`, 'Use comparisons, AND/OR/NOT, IN, IS NULL, EXISTS (SELECT 1 FROM <model> alias WHERE ...) and $caller');
    }
  }

  expr(select.whereClause as Node, [top]);
  if (issues.length) return { issues, tables: [...tables] };

  let out = text;
  for (const s of [...splices].sort((a, b) => b.at - a.at)) out = out.slice(0, s.at) + s.text + out.slice(s.at + s.length);
  return { sql: out.slice(PREFIX.length), issues, tables: [...tables] };
}

// Models whose tables a spec's rules read; used to create tables in a workable order.
export function accessDependencies(spec: ModelSpec, lookup: (name: string) => ModelSpec | undefined, modelNames: string[]): string[] {
  const found = new Set<string>();
  for (const rule of [spec.access?.read, spec.access?.write]) {
    if (typeof rule === 'string') for (const t of compileCondition(rule, spec, lookup, modelNames).tables) if (t !== spec.name) found.add(t);
  }
  return [...found];
}
