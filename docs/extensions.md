# Extensions: where Nexus ends and your logic begins

Models give you CRUD. An **extension** adds what a model cannot say: decisions, calculations, multi-step operations, and endpoints that touch no data. Extensions are TypeScript files in the manifest, run by Nexus in a sandbox.

Contract v1 is three things: `sdk/index.ts` (the types you write against, published as `@nexus/sdk`), `contract/v1/extension.schema.json` (what Nexus validates), and this page. Worked examples are in `sdk/examples/` and are compiled by the framework's typecheck, so they cannot rot.

**Status: contract only. The runner is not built yet.** v1 contains endpoints only; see "Planned" at the end.

## The boundary

| Nexus owns (code cannot change it) | Extensions own |
|---|---|
| Identity, tenant isolation, grants | Business decisions and calculations |
| Schema and every DDL statement | Custom endpoints, including ones with no data |
| Transactions, audit | |
| Validation of stored data, error format | |
| Sandbox and limits | |

Code gets a `ctx` object with capabilities. It never gets raw SQL, a database connection, the schema, or another tenant's data.

## Manifest layout

```
extensions/<name>.ts     one endpoint per file; <name> is lowercase letters, digits and -
```

Each file default-exports `defineEndpoint({...})`. At check time Nexus loads the file in the sandbox *without running the handler*, takes the declaration, validates it against `extension.schema.json`, and uses it to generate OpenAPI, the guide and the typed client. Custom endpoints are as discoverable as CRUD.

## Endpoints

`defineEndpoint({ route, method, role, summary, input?, output?, timeoutMs?, access?, handler })`

- Served at `/api/v1/x<route>`, with the same auth, problem format and request ids as the data API.
- `input` is JSON Schema for the query (GET) or body (others). Nexus validates it before the handler runs and answers `validation_failed` with the field, so handlers receive clean input.
- `output` documents the response and is checked in `check` and `try`.
- `role` lists who may call it. Anything else gets 403 without running code.
- A handler without `access` is a pure endpoint (health, pricing, format conversion, ...).

## What `ctx` offers

- `ctx.caller`: `{ sub, role, scope, tenantId }`. `sub` and `tenantId` are Nexus ids; `scope` is the tenant key from your identity provider.
- `ctx.db.<model>`: `list`, `get`, `count`, `create`, `update`, `remove`, **as the caller**, only for what `access` declares (see below).
- `ctx.tx(fn)`: a part of the call that may fail and be recovered from; if `fn` throws, only its writes are undone.
- `throw ctx.fail(code, detail, { hint, field })`: stops and returns a problem. Codes are `validation_failed`, `conflict`, `permission_denied`, `not_found`, or your own starting with `x_`. Always write `throw ctx.fail(...)` so TypeScript knows nothing runs after it.
- `ctx.log(message, data)`: appears in `try` and `check` output.

## Database access

Extensions never get a connection, credentials or SQL. They send operations to Nexus, which runs them in Postgres as the caller.

- **Runs as the caller.** Same request role, tenant and user claims, `api` views and column grants as the data API. Another tenant's rows are invisible (`get` returns null; `update` and `remove` give `not_found`). `nexus_tenant_id` and `nexus_user_id` are set by Nexus and cannot be written. Constraint failures come back as the usual problems.
- **Declared `access`, deny by default.** `access: { ticket: ['read', 'update'], comment: ['create'] }`. Operations: `read` (list, get, count), `create`, `update`, `delete` (remove). Without it there is no `ctx.db`. `plan` and `check` show it for review and fail when it names an unknown model or operation, so an agent cannot quietly widen what code may touch. Nexus enforces it on every call too; a denial says which line to add.
- **One transaction per call.** It commits when the handler returns a valid result (output schema included) and rolls back when the handler fails, times out or returns bad output. Calls inside one invocation run in order.
- **Limits.** The call timeout also bounds every statement; 200 operations per call; 1000 rows per `list` (default 100); 1 MiB per result.
- **`try` and saved tests.** `try` runs on an empty scratch copy of the live models inside a transaction that is never committed, and reports `db.operations` and `db.writes`. Saved tests run each file in one rolled-back transaction, so later steps see earlier writes.
- **How it works.** The runner only relays: each `ctx.db` call becomes a line on the runner's response stream, the Nexus process that started the call executes it on its own pooled connection (`SET LOCAL ROLE` to the caller's role, without inheriting rights) and posts the answer back. The runner holds no database credentials and has no route to the database.

## Relationships and models

Relationships stay declarative in the models (a many-to-many is a junction model with two refs and a unique pair), because that keeps them tenant-safe and generated. Extensions never alter the schema.

## Sandbox and limits

The runner is a separate container: Node, hardened, non-root, read-only filesystem, no secrets, network only to Nexus internals. Each call is stateless and runs with a short-lived token for the caller. Default timeout 2 s (max 10 s), memory and CPU capped, request and response size capped. The only importable module is `@nexus/sdk`; no npm packages in v1. A limit breach returns a problem naming the limit. The sandbox sits behind one interface, so it can be replaced (for example by V8 isolates) without changing the contract.

## The agent loop

- `check`: typechecks every extension against the SDK, validates declarations, and runs the saved tests below on the scratch database with the real runner.
- Saved tests gain a step with `"endpoint"` instead of `"model"`: `{"method":"POST","endpoint":"/close-project","body":{"project":"$p"},"as":{"scope":"acme"},"expect":{"ok":true}}`. `expect` also accepts `"body"` to assert fields of the response. `save`, `as` and `$name` work unchanged.
- `try` runs an endpoint and rolls everything back.
- Problems carry `location.file` and `line` for TypeScript errors, and for runtime failures the extension name, the request, the caller and the stack, in the same what/where/context shape as every other problem.

## Versioning and deployment

Extensions deploy with the manifest: `apply` checks, then stores the code with a content hash next to the models, atomically. Rolling back means pushing the previous manifest. Contract changes inside v1 are additive only.

## Scheduled jobs

`defineJob({ summary, schedule, access, handler })` is a second extension kind: no route, role or input. `schedule` is a 5-field UTC cron or an interval (`5m`, `2h`, `1d`, min 1 m). The scheduler runs inside the gateway (it owns the pooled database path, the runner client and secrets), once per tenant as role `integration` with the tenant's "Nexus jobs" user as creator. A run claims its slot with one atomic update of `core.job_state.next_run`, so several gateways never double-run; runs never overlap per tenant, missed runs are skipped, failures retry 3 times (5 s, 15 s, 45 s). History (30 days) is in `core.job_runs` and `GET /api/v1/admin/jobs`. Saved tests run a job with the step `{"method":"POST","endpoint":"/jobs/<name>"}`. `JOBS_ENABLED=false` turns the scheduler off on an instance.

## Planned, not in v1

- Protected models (writes only through extensions), `nexus types` (typed `ctx.db`), `seed` data for `try`, the audit trail of every write.
- Hooks before and after writes, code that reacts to events.
- (Done) `ctx.fetch` to declared hosts and `ctx.secret`: hosts are declared in the extension (`fetch: [...]`) and approved by a human on apply (`accept: ["fetch:<host>"]`); the host makes the call, https only, no private addresses, max 5 calls/request. Secrets are per tenant, set through `POST /api/v1/admin/secrets`, encrypted in the application (AES-256-GCM, key from `SECRETS_KEY`, default derived from `JWT_SECRET`), never exported. `try` and saved tests use `fetch_mocks` and never reach the network.
- npm dependencies from an allowlist.
