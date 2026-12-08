# Nexus

A safe, opinionated backend framework on PostgreSQL that AI agents can extend without being able to change the framework.

The framework is published as versioned Docker images. A project is a separate repository that only contains its own models, extensions and configuration, and pins a framework version. Upgrading the framework never touches project code.

## Quick start

Requires Docker, Node 22 and git.

```
npm install && npm link          # gives you the `nexus` command
nexus up                         # starts the stack (picks free ports), prints the URL and a dev token
nexus init my-app                # creates an empty project with AGENTS.md
cd my-app                        # open your AI agent here and describe the app you want
```

The agent reads `AGENTS.md` and `<service>/api/v1/guide`, writes `models/`, `extensions/` and `tests/`, and loops with `nexus push . --mode check` until it is ok, then `--mode apply`. Other commands: `nexus status`, `nexus token`, `nexus down [--wipe]` (`--wipe` deletes the data).

## Core capabilities

1. **Data models:** JSON specs generate tables, views, grants and constraints.
2. **REST API:** PostgREST over tenant-scoped views, behind one HTTP edge.
3. **Events:** transactional outbox, delivered over SSE.
4. **Change log:** before/after audit of every change and an append-only access log.
5. **Backup:** incremental PostgreSQL snapshots with verified restore.

On top of these:

- **Extensions:** custom endpoints written in TypeScript (usually by an AI agent) in the project repo. They run as the caller, so tenancy and grants still apply.
- **Agent-to-agent:** node identity, declared exposure and audited calls between Nexus nodes.
- **CRA by default:** secure defaults, SBOM, vulnerability scanning and signed releases are part of the release pipeline.

## Principles

- PostgreSQL does the work (constraints, views, triggers, `LISTEN/NOTIFY`). Code outside the database is only for what SQL can't do.
- The framework and the project are separate artifacts with separate migration tracks and a versioned public contract.
- An agent can only add to the project. It can't change the framework, its security settings or its dependencies.
- Every change has fast feedback: validate, test against a scratch database, read structured errors, retry.

## Status

Starting from scratch. The previous prototype (`pg-intent-single-container`) is kept as reference for ideas only.
