import { ConfigError } from './config.js';
import { MigrationError } from './migrate.js';

// One error shape for every part of the framework (CLI, validators, later the API): RFC 9457-style problem
// details. Agents branch on `code` and fix what `hint` says. Codes are stable: never rename or reuse one.
export interface FieldError {
  field: string;
  rule?: string;
  expected?: unknown;
  message: string;
  hint?: string;
}

export interface Problem {
  code: string;
  title: string;
  detail: string;
  hint: string;
  type?: string;
  status?: number;
  suggestion?: string;
  // WHERE it went wrong: file/pointer in the manifest, or the model/field/rule/step involved.
  location?: { file?: string; pointer?: string; model?: string; field?: string; rule?: string; step?: number; line?: number };
  // WHAT WAS GOING ON: the request, who sent it, expected vs actual, the relevant part of the model.
  context?: Record<string, unknown>;
  errors?: FieldError[];
}

export const PROBLEM_BASE = '/api/v1/problems';

// status = HTTP status when the problem is returned by the API; fix = default hint (also served by the catalog endpoint).
export const CATALOG = {
  migration_name: { title: 'Invalid migration file name', status: 400, fix: 'Name migrations NNN_description.sql with a unique number' },
  migration_duplicate: { title: 'Two migrations share a number', status: 400, fix: 'Give each migration a unique number' },
  migration_modified: { title: 'An applied migration was changed', status: 409, fix: 'Never edit an applied migration; add a new one' },
  migration_transaction: { title: 'Migration controls its own transaction', status: 400, fix: 'Remove BEGIN/COMMIT; each migration already runs in a transaction' },
  migration_failed: { title: 'A migration failed', status: 400, fix: 'Fix the SQL named in the detail' },
  config_invalid: { title: 'Configuration is invalid', status: 500, fix: 'Fix the environment variable named in the detail' },
  database_unavailable: { title: 'The database is unreachable', status: 503, fix: 'Retry shortly; if it persists, check that the database is running' },
  database_error: { title: 'The database rejected a statement', status: 400, fix: 'Fix the statement named in the detail' },
  project_not_found: { title: 'Project directory not found', status: 404, fix: 'Run from the project directory or pass --project <dir>' },
  spec_unreadable: { title: 'A model spec is not valid JSON', status: 400, fix: 'Fix the JSON syntax at the position in the detail' },
  spec_invalid: { title: 'A model spec is invalid', status: 422, fix: 'Fix each listed problem; see contract/v1/model.schema.json' },
  model_change_refused: { title: 'A model change cannot be generated safely', status: 409, fix: 'Write a manual migration, then generate with --accept' },
  models_not_generated: { title: 'Model specs have ungenerated changes', status: 409, fix: 'Run `nexus generate` and commit the result' },
  model_sql_failed: { title: 'The SQL generated for a model failed', status: 422, fix: 'Fix the spec so the generated SQL is valid' },
  generated_test_failed: { title: 'A generated model test failed', status: 422, fix: 'Fix the model so the failing guarantee holds' },
  manifest_invalid: { title: 'The manifest is invalid', status: 422, fix: 'Fix the file named in the location; layout: nexus.manifest.json, models/*.json, tests/*.json' },
  saved_test_failed: { title: 'A saved test failed', status: 422, fix: 'Either fix the model so the case behaves as expected, or update the expectation in tests/<file>.json if the new behaviour is intended' },
  manifest_drift: { title: 'The service changed since you last synced', status: 409, fix: 'Run `nexus pull <dir>` to bring the service state into your folder, review it in git, then push again (or push with --force, which also deletes everything on the service that is not in your folder; on a shared service use POST /api/v1/admin/apply instead, which never prunes)' },
  validation_failed: { title: 'A value failed validation', status: 422, fix: 'Correct the fields listed in errors and resend' },
  extension_invalid: { title: 'An extension file is invalid', status: 422, fix: 'Fix what the detail and location name; an extension default-exports defineEndpoint({ route, method, role, summary, handler }) from "@nexus/sdk" and imports nothing else' },
  extension_type_error: { title: 'An extension has a type error', status: 422, fix: 'Fix the TypeScript error at the line shown; ctx.db.<model> rows have exactly the fields of your models, so a wrong model or field name is reported here before the code runs' },
  extension_failed: { title: 'The extension code failed', status: 500, fix: 'Read context.stack and context.logs, fix the handler at the file and line shown, and try again' },
  fetch_host_unapproved: { title: 'An extension wants to call a host nobody approved', status: 422, fix: 'Ask a human whether the extension may call that host; if yes, repeat the request with accept: ["fetch:<host>"]' },
  extension_timeout: { title: 'The extension took too long', status: 504, fix: 'Remove unbounded loops or slow work, or raise timeoutMs (maximum 10000) in the declaration' },
  extension_output_invalid: { title: 'The extension returned data that does not match its output schema', status: 500, fix: 'Return what the declared output schema describes, or correct the schema' },
  conflict: { title: 'The value must be unique', status: 409, fix: 'Use a different value, or update the existing row instead' },
  reference_invalid: { title: 'Referenced row does not exist', status: 422, fix: 'Reference an id that exists in your data (GET the target model first)' },
  reference_in_use: { title: 'Row is still referenced', status: 409, fix: 'Delete or change the rows that reference it first' },
  unauthorized: { title: 'Authentication required', status: 401, fix: 'Send a valid bearer token (see /api/v1/guide)' },
  permission_denied: { title: 'Not allowed', status: 403, fix: 'Your role may not do this; check the endpoint roles and writable columns in the guide' },
  not_found: { title: 'Not found', status: 404, fix: 'Check the model name and id' },
  too_many_streams: { title: 'Too many live connections', status: 429, fix: 'Reuse one stream connection for all rooms (up to 20 per connection) and close streams you no longer need' },
  too_many_events: { title: 'Too many events published', status: 429, fix: 'Publish fewer events per minute, or combine information into one event' },
  internal_error: { title: 'Unexpected failure', status: 500, fix: 'Report this with the request id' }
} as const;
export type ProblemCode = keyof typeof CATALOG;

export interface ProblemExtra { suggestion?: string; location?: Problem['location']; errors?: FieldError[]; context?: Record<string, unknown> }

export function problem(code: ProblemCode, detail: string, hint: string, extra: ProblemExtra = {}): Problem {
  const { suggestion, location, errors, context } = extra;
  return {
    code, title: CATALOG[code].title, detail, hint, type: `${PROBLEM_BASE}/${code}`, status: CATALOG[code].status,
    ...(suggestion ? { suggestion } : {}), ...(location ? { location } : {}), ...(context ? { context } : {}), ...(errors?.length ? { errors } : {})
  };
}
export function fromError(error: unknown, file?: string): Problem {
  if (error instanceof MigrationError) {
    return problem(error.code as ProblemCode, error.detail, error.hint, file ? { location: { file } } : {});
  }
  if (error instanceof ConfigError) return problem('config_invalid', error.message, 'Fix the environment variable named in the detail');
  const e = error as NodeJS.ErrnoException;
  if (e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND') {
    return problem('database_unavailable', e.message, 'Start the stack with `npm run stack:up` and set NEXUS_ADMIN_URL or DB_HOST/DB_PORT/POSTGRES_PASSWORD');
  }
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return problem('database_error', e.message, 'Fix the SQL statement named in the detail');
  return problem('internal_error', e.message ?? String(error), 'Report this with the command you ran');
}

// Closest candidate by edit distance, for "did you mean" hints. Undefined when nothing is close.
export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = levenshtein(input.toLowerCase(), name.toLowerCase());
    if (!best || distance < best.distance) best = { name, distance };
  }
  return best && best.distance <= Math.max(2, Math.floor(input.length / 3)) ? best.name : undefined;
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}
