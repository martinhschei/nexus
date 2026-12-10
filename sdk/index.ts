// @nexus/sdk, contract v1 for custom logic. Extensions are TypeScript files in `extensions/` of the manifest.
// Each file default-exports one endpoint made with defineEndpoint, or one scheduled job made with defineJob.
// Nexus owns identity, tenancy, grants, transactions, schema, audit and limits; code only receives the
// capabilities on `ctx`. Nothing here gives raw SQL, DDL, or access outside the caller's tenant.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Role = 'web_user' | 'integration' | 'service';

/** Who is calling. `sub` is the Nexus user id and `tenantId` the Nexus tenant id (absent only for `service`); `scope` is the tenant's key in your identity provider. */
export interface Caller { sub: string; role: Role; scope?: string; tenantId?: string }

/** Every row has these columns; the rest are the model's own fields. */
export interface BaseRow { id: string; external_id: string | null; created_at: string; updated_at: string }
/** Untyped row, used until your models are known. With models, `ctx.db.<model>` rows contain exactly the model's fields. */
export interface Row extends BaseRow { [field: string]: unknown }

/** A value means equals; an object combines operators. */
export type Condition = Json | { eq?: Json; neq?: Json; gt?: Json; gte?: Json; lt?: Json; lte?: Json; in?: Json[]; like?: string; is_null?: boolean };
export type Where<R = Row> = { [K in keyof R]?: Condition };
export interface ListOptions<R = Row> { where?: Where<R>; order?: string; limit?: number; offset?: number }

/** Reads and writes one model as the caller: tenant isolation, grants and constraints apply exactly as on the data API.
 *  Only the models and operations declared in `access` are allowed; `get` returns null when the row is missing or invisible, `update` and `remove` fail with `not_found`. */
export interface Table<R extends BaseRow = Row> {
  list(options?: ListOptions<R>): Promise<R[]>;
  get(id: string): Promise<R | null>;
  count(where?: Where<R>): Promise<number>;
  create(values: Partial<R>): Promise<R>;
  update(id: string, patch: Partial<R>): Promise<R>;
  remove(id: string): Promise<void>;
}

/** Filled in by Nexus from your models when it checks an extension (`try`, `check`, `apply`), so `ctx.db.task` is typed and a wrong model or field name is a type error. Empty when you have no models. */
export interface Models {}
export type Db = [keyof Models] extends [never] ? { [model: string]: Table } : { [M in keyof Models]: Table<Models[M] & BaseRow> };

export type Operation = 'read' | 'create' | 'update' | 'delete';
/** model -> operations: `read` allows list/get/count, `create`, `update`, and `delete` allows remove. */
export type Access = Record<string, Operation[]>;

export type FailCode = 'validation_failed' | 'conflict' | 'permission_denied' | 'not_found' | `x_${string}`;
export interface FailOptions { hint?: string; field?: string }

export interface Capabilities {
  caller: Caller;
  db: Db;
  /** Everything in one call is already ONE transaction: it commits when the handler returns and rolls back when it fails.
   *  Use tx for a part that can fail and be recovered from: if `fn` throws, only its writes are undone. */
  tx<T>(fn: (tx: { db: Db }) => Promise<T>): Promise<T>;
  /** Stops the handler and returns an RFC 9457 problem. Write `throw ctx.fail(...)` so TypeScript knows the code after it is unreachable. Extension codes start with `x_`. */
  fail(code: FailCode, detail: string, options?: FailOptions): never;
  log(message: string, data?: Json): void;
  /** Pushes a named event (declared in `emits`) to everyone in a room, e.g. ctx.emit('project:7', 'task.completed', { title }).
   *  The caller must be able to read the room's row. Part of the call's transaction: no event if the call fails. Data goes to every room member, so send only what they may all see. */
  emit(room: string, type: string, data?: Record<string, Json>): Promise<void>;
  /** Calls an external https API from Nexus (the sandbox itself has no network). The host must be listed in `fetch` and approved by a human on apply. A non-JSON `body` is sent as JSON. Max 5 calls per request, 1 MiB response, 5 s each; redirects are not followed. In `try` and saved tests calls are answered from `fetch_mocks`, never the real host. */
  fetch(url: string, init?: FetchInit): Promise<FetchResult>;
  /** The tenant's secret (set by an admin; names declared in `secrets`). Use it for headers such as authorization; never return or log it. In `try` and tests it is a placeholder. */
  secret(name: string): Promise<string>;
}

export interface FetchInit { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: string | Json }
export interface FetchResult { status: number; ok: boolean; headers: Record<string, string>; text(): string; json(): any }

export interface EndpointDeclaration<I = Json, O = Json> {
  kind: 'endpoint';
  /** Mounted at /api/v1/x<route>. */
  route: `/${string}`;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Roles allowed to call it. */
  role: Role | Role[];
  summary: string;
  description?: string;
  /** JSON Schema for the query (GET) or body (others). Validated by Nexus before the handler runs. */
  input?: Record<string, unknown>;
  /** JSON Schema of the response. Documents the endpoint and is checked in `check` and `try`. */
  output?: Record<string, unknown>;
  /** Default 2000, maximum 10000. */
  timeoutMs?: number;
  /** What `ctx.db` may touch, as the caller. Deny by default: without `access` there is no database access. Shown in the plan. */
  access?: Access;
  /** Named events the handler may publish with `ctx.emit`. Deny by default. Shown in the plan. */
  emits?: string[];
  /** External hosts `ctx.fetch` may call, e.g. ['api.stripe.com'] (exact names, or '*.example.com'). Deny by default; an admin must approve them on apply. */
  fetch?: string[];
  /** Secret names `ctx.secret` may read, e.g. ['STRIPE_KEY'] (upper case). The tenant's admin sets the values. */
  secrets?: string[];
  handler(ctx: Capabilities, input: I): Promise<O> | O;
}

/** Runs on a timer, once per tenant, with no user present. It acts as that tenant's job identity (role `integration`, `ctx.caller.tenantId` is the tenant), so tenancy and grants apply as for any caller. Declare `access`, `emits`, `fetch` and `secrets` like an endpoint. */
export interface JobDeclaration {
  kind: 'job';
  summary: string;
  description?: string;
  /** UTC. Either a 5-field cron expression ('0 3 * * *' = daily 03:00) or an interval: '5m', '2h', '1d' (minimum 1m). Missed runs are not caught up. */
  schedule: string;
  /** Default 2000, maximum 10000. */
  timeoutMs?: number;
  access?: Access;
  emits?: string[];
  fetch?: string[];
  secrets?: string[];
  /** Returns a small JSON summary (kept in the run history, at most 1 MiB). A failed run is retried up to 3 times with backoff, so make it safe to repeat. */
  handler(ctx: Capabilities): Promise<Json | void> | Json | void;
}

export type Extension = EndpointDeclaration<any, any> | JobDeclaration;

export const defineEndpoint = <I = Json, O = Json>(declaration: Omit<EndpointDeclaration<I, O>, 'kind'>): EndpointDeclaration<I, O> => ({ kind: 'endpoint', ...declaration });
export const defineJob = (declaration: Omit<JobDeclaration, 'kind'>): JobDeclaration => ({ kind: 'job', ...declaration });

// Planned, not in v1: defineHook (before/after writes) and code that reacts to events.
