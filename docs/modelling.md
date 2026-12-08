# Modelling

A model is one JSON file, `models/<name>.json`. It produces a table (`app.<name>`), a REST view (`api.<name>`), grants, constraints and auto-generated tenancy tests. Nothing else to write.

## Loop

1. Edit `models/<name>.json`.
2. `nexus plan` shows the exact SQL and REST endpoints (nothing is applied).
3. `nexus generate` verifies on a throwaway database and writes `migrations/NNN_models_*.sql` plus `models/_snapshot/`.
4. `nexus check` applies all migrations to a scratch DB and runs generated tests (~0.3 s). Add `--json` for machine output.

Commit `models/`, `models/_snapshot/` and `migrations/` together.

## Example

```json
{
  "name": "invoice",
  "description": "An invoice sent to a customer",
  "fields": {
    "customer": { "ref": "customer", "description": "Billed customer", "required": true },
    "amount": { "type": "integer", "description": "Amount in cents", "min": 0, "default": 0 },
    "status": { "type": "enum", "values": ["draft", "sent", "paid"], "default": "draft", "description": "Lifecycle state" }
  },
  "unique": [["customer", "status"]]
}
```

## Rules

- `description` is required on the model and every field.
- Field is either `type` (`text integer decimal boolean date timestamp email url enum json`) or `ref` (another model).
- Names: `^[a-z][a-z0-9_]{0,23}$`; file name equals `name`.
- `tenancy`: `tenant` (default; rows are isolated per tenant, the tenant comes from the token and cannot be chosen by clients) or `global` (shared; readable by all, writable only by `service`). A global model cannot reference a tenant model.
- Standard columns are added for you: `id`, `nexus_tenant_id` (owning tenant; tenant models only), `nexus_user_id` (creating user), `external_id`, `created_at`, `updated_at`. Do not declare them.
- Rules by type: `values` (enum), `min`/`max` (integer, decimal), `minLength`/`maxLength` (text, email, url), `pattern` (text, PostgreSQL regex), `precision`/`scale` (decimal).
- Use `examples` (first is used) or `default` if a field's type-based sample would fail its rules; generated tests need a valid row.

## Changing a model

Safe changes are generated automatically: add a field (required fields need a `default`), add enum values, add/remove `unique`/`indexes`, change descriptions.

Refused with `model_change_refused`: changing tenancy, removing/renaming a field, changing a field's type or rules. Write a migration by hand in `migrations/`, then run `nexus generate --accept <model>` to record the spec as applied.

## Generated tests

Per tenant model: each tenant sees only its own rows; tenants cannot update/delete each other's rows; a tenant cannot choose `nexus_tenant_id`; `id` is not writable; `service` sees all; cross-tenant references are rejected. Per global model: tenants read but cannot write.
