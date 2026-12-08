import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FRAMEWORK_ROOT, devToken, readEnvValue } from './up.js';

export const CONNECTION_FILE = '.nexus.json';

// Where the CLI finds the service: flags, then environment, then the project's .nexus.json, then the local stack.
export async function resolveUrl(flag: string | undefined, dir = '.'): Promise<string> {
  if (flag) return flag;
  if (process.env.NEXUS_URL) return process.env.NEXUS_URL;
  for (const base of [dir, '.']) {
    const file = join(base, CONNECTION_FILE);
    if (existsSync(file)) {
      const url = (JSON.parse(await readFile(file, 'utf8')) as { url?: string }).url;
      if (url) return url;
    }
  }
  return localStackUrl();
}

export async function localStackUrl(): Promise<string> {
  const file = join(FRAMEWORK_ROOT, 'config', 'stack.env');
  const port = existsSync(file) ? readEnvValue(await readFile(file, 'utf8'), 'API_PORT') : undefined;
  return `http://localhost:${port ?? 8090}`;
}

// An explicit token wins; in development the service hands out admin tokens, so the agent never handles one.
export async function resolveToken(flag: string | undefined, url: string, dir = '.'): Promise<string> {
  if (flag) return flag;
  if (process.env.NEXUS_TOKEN) return process.env.NEXUS_TOKEN;
  for (const base of [dir, '.']) {
    const file = join(base, '.env.local');
    if (existsSync(file)) {
      const token = readEnvValue(await readFile(file, 'utf8'), 'NEXUS_TOKEN');
      if (token) return token;
    }
  }
  return (await devToken(url)) ?? '';
}

export const agentsMd = (name: string, url: string): string => `# ${name}: instructions for AI agents

This project is an application built on **Nexus**, a ready-made backend service running at ${url}.
You build the backend by writing files here; Nexus checks them and makes them live. You never write SQL or server code.

## Start here
1. Read ${url}/api/v1/guide (short form: ${url}/llms.txt). It is the full reference: file formats, examples, the loop, errors.
2. Ask the user what the app must do, then write it as files in this folder.

## What you may edit
- \`models/<name>.json\`: data models (tables, fields, rules, who may see them).
- \`extensions/<name>.ts\`: custom endpoints, only for logic a model cannot express.
- \`tests/<name>.json\`: saved test cases. Add one for every behaviour you want to keep.
Do not edit anything else, and never edit \`nexus.lock.json\` by hand.

## The loop (repeat until it is ok)
\`\`\`
nexus push . --mode check     # validates, applies to a throwaway copy, runs all tests; changes nothing
nexus try --file extensions/<name>.ts --input-file input.json     # run an unsaved endpoint and see the result
nexus push . --mode apply     # make it live (only after check is ok)
nexus pull .                  # bring the service state back if push reports manifest_drift
\`\`\`
The CLI finds the service from \`.nexus.json\` and gets a development token itself. Add \`--json\` for machine-readable output.

## Query the data API before writing any endpoint
Every model already has list, get, create, update and delete with filters, sorting, paging, column selection and embedded related rows, for example \`GET /api/v1/data/todo?select=*,todo_read(*)&order=created_at.desc\`. The database limits rows to the tenant and the model's \`access\` rules. Try the query with \`POST /api/v1/try\`, then save it as a test in \`tests/\`. Write an extension only for what a query cannot express (computation, several writes that must succeed together, other systems), and say why in its \`description\`.

## Paging
Lists are newest first. Page with \`?limit=20&offset=40\`; always send \`limit\` for lists that can grow, because a list is cut at 1000 rows. For a total send the header \`Prefer: count=exact\` and read \`Content-Range: 40-59/137\`. Offsets drift if rows are added while paging; for an endless feed filter on the last row seen (\`?created_at=lt.<value>&limit=20\`).

## Removing and destructive changes
\`nexus push\` sends the whole folder, so an endpoint or saved test you delete from the folder is removed from the service. Removing a field or model, making a field required, adding a unique or check, or changing a type can lose or reject data: Nexus refuses it and says what to accept. STOP and ask the user first, show them the plan (SQL and rows at risk), and only after they confirm run \`nexus push . --mode apply --accept <model or model.field>\`. Loosening (required to optional, dropping a unique) needs no accept. \`unique\` and \`indexes\` may include \`nexus_user_id\` (one row per user).

## Reading errors
Every problem has \`code\`, \`detail\`, \`hint\` (the exact change to make) and often \`suggestion\` (did you mean) and \`location\` (file and pointer). Follow the hint, then run the loop again.

## Rules Nexus enforces for you
Every row belongs to a tenant and a creating user, access is checked in the database, extensions only touch the models they declare in \`access\`, and every change is audited (\`GET /api/v1/audit\`). Mark personal or secret fields with \`"classification": "sensitive"\` so they never reach the audit trail.

**Name endpoints for what they return.** The name is the contract and people read it: use \`todos-with-readers\` (todos I created, each with its readers), not \`my-todo-reads\` (reads as "todos I have read"). Reads: \`<what is returned>[-with-<extra>|-by-<filter>]\`; actions: \`<verb>-<object>\` (\`mark-todo-read\`). Avoid \`my-\`, \`get-\`, \`data\`, \`info\` and names that can mean the reverse. State exactly who and what is included in the endpoint's \`description\`. Before writing an endpoint, check the data API: listing, filtering and embedding related rows (\`?select=*,todo_read(*)\`) is built in, and access rules already limit rows to the caller.

**Never send who the caller is.** The authenticated user is known from the token. Never put a user id, tenant id, email or role of the caller in a request body, query string or endpoint input (for example \`userId\`, \`owner_id\`, \`created_by\`, \`tenant_id\`): the client could send someone else's, and that is an impersonation hole. Read it from \`ctx.caller.sub\` in an extension, and let \`nexus_user_id\` fill itself in on data rows. Filter "my rows" with an access rule (\`$caller\`), not with a client-supplied id. A user id is only accepted as input when it names a *different* user (for example whom to share with), and then it must be a \`ref: "user"\` field.

**Live updates need no code.** To push changes to people watching something (a board, an order, a feed, prices), add \`"stream": {"rooms": [...]}\` to the model; see "Live updates" in \`/api/v1/guide\`. Do not poll or write an extension for it.
`;

export interface InitResult { ok: boolean; dir: string; files: string[]; message: string }

export async function runInit(target: string, options: { url?: string; git?: boolean } = {}): Promise<InitResult> {
  const dir = resolve(target);
  if (existsSync(join(dir, 'nexus.manifest.json'))) return { ok: false, dir, files: [], message: `${dir} already contains a Nexus project (nexus.manifest.json exists). Choose another folder.` };
  if (existsSync(dir) && (await readdir(dir)).length) return { ok: false, dir, files: [], message: `${dir} is not empty. Use an empty or new folder.` };
  const name = basename(dir).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
  const url = options.url ?? (await localStackUrl());
  const files: Record<string, string> = {
    'nexus.manifest.json': JSON.stringify({ name, contract: 1 }, null, 2) + '\n',
    [CONNECTION_FILE]: JSON.stringify({ url }, null, 2) + '\n',
    'AGENTS.md': agentsMd(name, url),
    '.gitignore': '.env.local\nnode_modules/\n',
    'models/.gitkeep': '',
    'extensions/.gitkeep': '',
    'tests/.gitkeep': ''
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  if (options.git !== false) spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return { ok: true, dir, files: Object.keys(files), message: `Created ${dir}\nNext: open your AI agent in that folder and describe the app you want. It will read AGENTS.md and ${url}/api/v1/guide.` };
}
