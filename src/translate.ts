import type { ModelSpec } from './models/spec.js';
import { checks, uniqueName, ident } from './models/compile.js';
import { didYouMean, problem, type FieldError, type Problem } from './problem.js';

// Turns a Postgres error raised by a write into a problem an agent can act on. Constraint names come from the
// compiler, so they map back to the model field and rule. Unknown errors never leak database internals.
interface PgError { code?: string; message?: string; constraint?: string; column?: string; table?: string; detail?: string }

interface Known { field: string; rule: string; expected?: unknown; message: string; hint: string }

const RULE_TEXT: Record<string, (f: string, e: unknown) => { message: string; hint: string }> = {
  email: (f) => ({ message: `${f} must be an email address`, hint: `Send ${f} like "name@example.com"` }),
  url: (f) => ({ message: `${f} must start with http:// or https://`, hint: `Send ${f} as a full URL` }),
  enum: (f, e) => ({ message: `${f} must be one of ${JSON.stringify(e)}`, hint: `Use one of: ${(e as string[]).join(', ')}` }),
  min: (f, e) => ({ message: `${f} must be >= ${String(e)}`, hint: `Send a value of at least ${String(e)}` }),
  max: (f, e) => ({ message: `${f} must be <= ${String(e)}`, hint: `Send a value of at most ${String(e)}` }),
  minlength: (f, e) => ({ message: `${f} must have at least ${String(e)} characters`, hint: `Send at least ${String(e)} characters` }),
  maxlength: (f, e) => ({ message: `${f} must have at most ${String(e)} characters`, hint: `Send at most ${String(e)} characters` }),
  pattern: (f, e) => ({ message: `${f} must match ${String(e)}`, hint: `Send a value matching the regular expression ${String(e)}` })
};

function constraintIndex(specs: ModelSpec[]): { checks: Map<string, Known>; unique: Map<string, string[]>; refs: Map<string, { field: string; ref: string }> } {
  const checkMap = new Map<string, Known>();
  const unique = new Map<string, string[]>();
  const refs = new Map<string, { field: string; ref: string }>();
  for (const spec of specs) {
    for (const [field, f] of Object.entries(spec.fields)) {
      for (const c of checks(spec.name, field, f)) {
        const rule = ['email', 'url', 'enum', 'min', 'max', 'minlength', 'maxlength', 'pattern'].find((r) => c.name === ident(spec.name, field, r)) ?? 'check';
        const expected = rule === 'enum' ? f.values : rule === 'min' ? f.min : rule === 'max' ? f.max : rule === 'minlength' ? f.minLength : rule === 'maxlength' ? f.maxLength : rule === 'pattern' ? f.pattern : undefined;
        const text = RULE_TEXT[rule]?.(field, expected) ?? { message: `${field} is invalid`, hint: `Check the rules for ${field} in the model` };
        checkMap.set(c.name, { field, rule, ...(expected !== undefined ? { expected } : {}), ...text });
      }
      if (f.unique) unique.set(uniqueName(spec.name, [field]), [field]);
      if (f.ref) refs.set(ident(spec.name, field, 'fkey'), { field, ref: f.ref });
    }
    for (const cols of spec.unique ?? []) unique.set(uniqueName(spec.name, cols), cols);
    unique.set(ident(spec.name, 'scope_external_id', 'key'), ['external_id']);
    unique.set(ident(spec.name, 'external_id', 'key'), ['external_id']);
  }
  return { checks: checkMap, unique, refs };
}

function translateInner(error: unknown, specs: ModelSpec[], model?: string): Problem {
  const e = error as PgError;
  const idx = constraintIndex(specs);
  const names = specs.map((s) => s.name);
  const where = model ? ` on ${model}` : '';

  switch (e.code) {
    case '23502': {
      const field = e.column ?? 'unknown';
      return problem('validation_failed', `${field} is required${where}`, `Send a value for ${field}`, {
        errors: [{ field, rule: 'required', message: `${field} is required`, hint: `Send a value for ${field}` }]
      });
    }
    case '23514': {
      const known = e.constraint ? idx.checks.get(e.constraint) : undefined;
      const fe: FieldError = known
        ? { field: known.field, rule: known.rule, ...(known.expected !== undefined ? { expected: known.expected } : {}), message: known.message, hint: known.hint }
        : { field: 'unknown', message: `A rule was violated (${e.constraint ?? 'check'})`, hint: 'Check the field rules in GET /api/v1/models' };
      return problem('validation_failed', fe.message, fe.hint ?? '', { errors: [fe] });
    }
    case '23505': {
      const fields = (e.constraint ? idx.unique.get(e.constraint) : undefined) ?? [];
      const label = fields.map((f) => (f === 'nexus_user_id' ? 'calling user' : f)).join(', ') || 'the unique field(s)';
      return problem('conflict', `A row with the same ${label} already exists${where}`, fields.includes('nexus_user_id') ? 'This caller already has such a row: PATCH the existing row instead of creating another' : `Use a different value for ${label}, or PATCH the existing row`, {
        errors: fields.filter((f) => f !== 'nexus_user_id').map((field) => ({ field, rule: 'unique', message: `${field} must be unique`, hint: `Use a different ${field}` }))
      });
    }
    case '23503': {
      if (/still referenced/.test(e.detail ?? '') || /still referenced/.test(e.message ?? '')) {
        return problem('reference_in_use', `Other rows still reference this row${where}`, 'Delete or change the referencing rows first, or set onDelete in the model');
      }
      const ref = e.constraint ? idx.refs.get(e.constraint) : undefined;
      const field = ref?.field ?? 'a reference field';
      return problem('reference_invalid', `${field} points to a row that does not exist in your data`, ref ? `Send an id that exists in ${ref.ref} (GET /api/v1/data/${ref.ref} to list ids)` : 'Send an id that exists', {
        errors: ref ? [{ field, rule: 'reference', message: `${field} must reference an existing ${ref.ref}`, hint: `Use an id from ${ref.ref}` }] : []
      });
    }
    case '22P02':
    case '22003':
    case '22007':
    case '22008':
    case '22001':
      return problem('validation_failed', `A value has the wrong type or is out of range: ${e.message ?? ''}`, 'Check each field type in GET /api/v1/models (integers as numbers, dates as ISO 8601)', {
        errors: [{ field: 'unknown', message: e.message ?? 'wrong type', hint: 'Match the field type' }]
      });
    case '42501':
    case '428C9':
      return problem('permission_denied', 'This role cannot write that column or perform that action', 'Only the writable columns listed for the endpoint can be sent; tenant, id and timestamps are set by Nexus');
    case '42703': {
      const bad = /column "([^"]+)"/.exec(e.message ?? '')?.[1];
      const known = specs.find((s) => s.name === model);
      const suggestion = bad && known ? didYouMean(bad, Object.keys(known.fields)) : undefined;
      return problem('validation_failed', `Unknown field ${bad ?? ''}${where}`, suggestion ? `Did you mean "${suggestion}"?` : 'Use only fields defined in the model', { ...(suggestion ? { suggestion } : {}) });
    }
    case '42P01': {
      const bad = /"([^"]+)"/.exec(e.message ?? '')?.[1]?.replace(/^.*\./, '');
      const suggestion = bad ? didYouMean(bad, names) : undefined;
      return problem('not_found', `Unknown model ${bad ?? ''}`, suggestion ? `Did you mean "${suggestion}"?` : `Known models: ${names.join(', ') || '(none)'}`, { ...(suggestion ? { suggestion } : {}) });
    }
    case 'PT401':
      return problem('unauthorized', 'No valid identity on the request', 'Send a bearer token');
    case 'PT403':
      return problem('permission_denied', 'Your role is not allowed here', 'Use a token with the role named in the endpoint list');
    default:
      return problem('internal_error', 'The request failed unexpectedly', 'Retry; if it persists, report the request id');
  }
}

// What the caller was doing when it failed; attached to every problem so the agent sees the whole situation.
export interface RequestContext {
  request?: { method: string; model: string; query?: string; body?: unknown };
  as?: { role?: string; scope?: string };
}

// Adds WHERE (model, field, rule) and CONTEXT (the request, who sent it, the offending value, the model's rule for that field).
export function translatePgError(error: unknown, specs: ModelSpec[], model?: string, ctx: RequestContext = {}): Problem {
  const p = translateInner(error, specs, model);
  return enrich(p, error as PgError, specs, model, ctx);
}

export function enrich(p: Problem, e: PgError, specs: ModelSpec[], model: string | undefined, ctx: RequestContext): Problem {
  const first = p.errors?.[0];
  const field = first?.field && first.field !== 'unknown' ? first.field : undefined;
  const fieldSpec = field ? specs.find((s) => s.name === model)?.fields[field] : undefined;
  const body = ctx.request?.body as Record<string, unknown> | undefined;
  const internal = p.code === 'internal_error';
  const location = { ...p.location, ...(model ? { model } : {}), ...(field ? { field } : {}), ...(first?.rule ? { rule: first.rule } : {}) };
  const context = {
    ...ctx,
    ...(!internal && e.code ? { sql_state: e.code } : {}),
    ...(!internal && e.constraint ? { constraint: e.constraint } : {}),
    ...(first?.expected !== undefined ? { expected: first.expected } : {}),
    ...(field && body && field in body ? { actual: body[field] } : {}),
    ...(fieldSpec ? { field_spec: fieldSpec } : {})
  };
  return { ...p, ...(Object.keys(location).length ? { location } : {}), ...(Object.keys(context).length ? { context } : {}) };
}