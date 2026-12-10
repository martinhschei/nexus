import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createScratch, type Scratch } from './scratch.js';
import { createAll } from './models/plan.js';
import { normalize, type ModelSpec } from './models/spec.js';
import { identity } from './models/tests.js';
import { createGateway } from './gateway.js';
import { signJwt } from './token.js';
import { createStreamHub, type StreamHub } from './stream.js';

// Real HTTP against the gateway with a real hub: join checks, per-subscriber payloads, replay and tickets.
let scratch: Scratch;
let pool: pg.Pool;
let hub: StreamHub;
let server: http.Server;
let base = '';
let dbConfig: pg.ClientConfig;

const specs: ModelSpec[] = ([
  { name: 'project', description: 'A project', fields: { title: { type: 'text', description: 'Title' } } },
  { name: 'task', description: 'A task', fields: { project: { ref: 'project', required: true, description: 'Parent' }, title: { type: 'text', description: 'Title' } }, stream: { rooms: [{ ref: 'project' }] } },
  { name: 'note', description: 'A private note', fields: { project: { ref: 'project', required: true, description: 'Parent' }, body: { type: 'text', description: 'Body' } }, access: { read: 'nexus_user_id = $caller' }, stream: { rooms: [{ ref: 'project' }] } },
  { name: 'alert', description: 'A tenant-wide notice', fields: { text: { type: 'text', description: 'Text' } }, stream: { rooms: [{ tenant: true }] } },
  { name: 'secret', description: 'A private memo that announces itself', fields: { project: { ref: 'project', required: true, description: 'Parent' }, body: { type: 'text', description: 'Body' } }, access: { read: 'nexus_user_id = $caller' }, stream: { rooms: [{ ref: 'project' }], events: ['delete'], emit: [{ name: 'secret.added', on: 'create', room: { ref: 'project' }, data: ['body'] }] } },
  { name: 'shipment', description: 'A shipment', fields: { status: { type: 'enum', values: ['packing', 'shipped'], default: 'packing', description: 'Status' } }, stream: { rooms: [{ self: true }], events: ['create'], emit: [{ name: 'shipment.shipped', on: 'update', when: "old.status <> 'shipped' AND new.status = 'shipped'", room: { self: true }, data: ['status'] }] } }
] as unknown as ModelSpec[]).map(normalize);

const resolveUser = async ({ sub, tenant }: { sub: string; tenant?: string }) => {
  const who = await identity(scratch.client, 'web_user', tenant ?? null, sub);
  return { id: who.sub, disabled: false, ...(who.nexus_tenant_id ? { tenantId: who.nexus_tenant_id } : {}) };
};

before(async () => {
  scratch = (await createScratch()).scratch;
  await scratch.client.query(createAll(specs).join('\n'));
  const cp = (scratch.client as unknown as { connectionParameters: pg.ClientConfig }).connectionParameters;
  const config = { host: cp.host, port: cp.port, user: cp.user, password: cp.password, database: cp.database };
  dbConfig = config;
  pool = new pg.Pool({ ...config, max: 10 });
  hub = createStreamHub({ pool, listen: async () => { const c = new pg.Client(config); await c.connect(); return c; }, loadSpecs: async () => specs, tickMs: 50 });
  await hub.start();
  server = createGateway({ postgrestUrl: 'http://127.0.0.1:1', jwtSecret: 'x'.repeat(40), development: true,   loadSpecs: async () => specs, resolveUser, stream: hub, publishEvent: async (e) => Number((await pool.query('SELECT events.publish_api($1, $2, $3, $4::jsonb) AS id', [e.tenant, e.room, e.type, JSON.stringify(e.data)])).rows[0].id) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await hub.stop(); server.closeAllConnections(); server.close(); await pool.end(); await scratch.drop(); });

async function token(sub: string, tenant: string): Promise<string> {
  return ((await (await fetch(`${base}/api/v1/dev/token?role=web_user&sub=${sub}&scope=${tenant}`)).json()) as { token: string }).token;
}

// Writes as a real user and commits, so the trigger's NOTIFY fires.
async function insert(sub: string, tenant: string, table: string, columns: Record<string, unknown>): Promise<number> {
  const who = await identity(scratch.client, 'web_user', tenant, sub);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE web_user');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'web_user', ...who })]);
    await client.query('SELECT api.request_context()');
    const names = Object.keys(columns);
    const result = await client.query(`INSERT INTO api.${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(columns));
    await client.query('COMMIT');
    return Number(result.rows[0].id);
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

interface Frame { id?: string; event?: string; data?: any }
interface Listener { frames: Frame[]; waitFor(match: (f: Frame) => boolean, ms?: number): Promise<Frame>; close(): void; status: number; body: string }

function listen(path: string, headers: Record<string, string>): Promise<Listener> {
  return new Promise((resolve) => {
    const req = http.get(`${base}${path}`, { headers }, (res) => {
      const frames: Frame[] = [];
      let buffer = '';
      let raw = '';
      const waiting: Array<() => void> = [];
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        raw += chunk;
        if (res.statusCode !== 200) return;
        buffer += chunk;
        let at: number;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const frame: Frame = {};
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) frame.id = line.slice(4);
            else if (line.startsWith('event: ')) frame.event = line.slice(7);
            else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
          }
          if (frame.event) { frames.push(frame); waiting.forEach((w) => w()); }
        }
      });
      const listener: Listener = {
        frames, status: res.statusCode ?? 0,
        get body() { return raw; },
        close: () => req.destroy(),
        async waitFor(match, ms = 3000) {
          const until = Date.now() + ms;
          for (;;) {
            const found = frames.find(match);
            if (found) return found;
            if (Date.now() > until) throw new Error(`timed out; got ${JSON.stringify(frames)}`);
            await new Promise<void>((r) => { waiting.push(r); setTimeout(r, 50); });
          }
        }
      };
      resolve(listener);
    });
    req.on('error', () => undefined);
  });
}

const auth = async (sub: string, tenant = 'acme') => ({ authorization: `Bearer ${await token(sub, tenant)}` });

describe('live stream', () => {
  it('a service token publishes into a room; users and unknown rooms are refused', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'P' });
    const stream = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    const service = ((await (await fetch(`${base}/api/v1/dev/token?role=service&sub=backend`)).json()) as { token: string }).token;
    const publish = (tokenValue: string, body: unknown) => fetch(`${base}/api/v1/events`, { method: 'POST', headers: { authorization: `Bearer ${tokenValue}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ok = await publish(service, { tenant: 'acme', room: `project:${project}`, type: 'import.finished', data: { rows: 3 } });
    assert.equal(ok.status, 201);
    const frame = await stream.waitFor((f) => f.event === 'import.finished');
    assert.equal(frame.data.source, 'api');
    assert.deepEqual(frame.data.data, { rows: 3 });
    stream.close();
    assert.equal((await publish(await token('alice', 'acme'), { tenant: 'acme', room: 'tenant', type: 'import.finished' })).status, 403);
    assert.equal((await publish(service, { tenant: 'acme', room: 'project:999999', type: 'import.finished' })).status, 404);
    assert.equal((await publish(service, { tenant: 'nobody', room: 'tenant', type: 'import.finished' })).status, 404);
    assert.equal((await publish(service, { tenant: 'acme', room: 'tenant', type: 'Bad' })).status, 422);
    assert.equal((await publish(service, { tenant: 'acme', room: 'tenant', type: 'a.b', data: { x: 'y'.repeat(9000) } })).status, 413);
    const other = await insert('bob', 'globex', 'project', { title: 'Other' });
    assert.equal((await publish(service, { tenant: 'acme', room: `project:${other}`, type: 'import.finished' })).status, 404, 'a room of another tenant does not exist for this tenant');
  });

  it('delivers named events sent by the system, to the room, with only the declared data', async () => {
    const shipment = await insert('alice', 'acme', 'shipment', { status: 'packing' });
    const stream = await listen(`/api/v1/stream?room=shipment:${shipment}`, await auth('alice'));
    assert.equal(stream.status, 200);
    const who = await identity(scratch.client, 'web_user', 'acme', 'alice');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE web_user');
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'web_user', ...who })]);
      await client.query('SELECT api.request_context()');
      await client.query('UPDATE api.shipment SET status = $1 WHERE id = $2', ['shipped', shipment]);
      await client.query('COMMIT');
    } finally { client.release(); }
    const frame = await stream.waitFor((f) => f.event === 'shipment.shipped');
    assert.equal(frame.data.source, 'system');
    assert.equal(frame.data.room, `shipment:${shipment}`);
    assert.deepEqual(frame.data.data, { status: 'shipped' });
    assert.equal(frame.data.row, undefined);
    assert.equal(stream.frames.some((f) => f.event === 'shipment.updated'), false, 'only the declared events');
    stream.close();
  });

  it('pushes a change to a room as the full row', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'P' });
    const stream = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    assert.equal(stream.status, 200);
    const task = await insert('alice', 'acme', 'task', { project, title: 'T' });
    const frame = await stream.waitFor((f) => f.event === 'task.created');
    assert.equal(frame.data.id, task);
    assert.equal(frame.data.room, `project:${project}`);
    assert.equal(frame.data.row.title, 'T');
    stream.close();
  });

  it('hides rooms the caller cannot read, in the same way as missing ones', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Mine' });
    const other = await listen(`/api/v1/stream?room=project:${project}`, await auth('mallory', 'evil'));
    assert.equal(other.status, 404);
    const missing = await listen('/api/v1/stream?room=project:999999', await auth('mallory', 'evil'));
    assert.equal(missing.status, 404);
    assert.equal(JSON.parse(other.body).detail.replace(/\d+/, 'N'), JSON.parse(missing.body).detail.replace(/\d+/, 'N'));
    assert.equal((await listen('/api/v1/stream?room=user:00000000-0000-0000-0000-000000000000', await auth('alice'))).status, 404);
    assert.equal((await listen('/api/v1/stream', await auth('alice'))).status, 422);
    assert.equal((await listen(`/api/v1/stream?room=project:${project}`, {})).status, 401);
  });

  it('sends the row only to those who may read it, an id-only notice to the rest', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Shared' });
    const alice = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    const bob = await listen(`/api/v1/stream?room=project:${project}`, await auth('bob'));
    const note = await insert('alice', 'acme', 'note', { project, body: 'secret text' });
    const mine = await alice.waitFor((f) => f.event === 'note.created');
    const theirs = await bob.waitFor((f) => f.event === 'note.created');
    assert.equal(mine.data.row.body, 'secret text');
    assert.equal(theirs.data.id, note);
    assert.equal(theirs.data.row, undefined);
    assert.ok(!JSON.stringify(bob.frames).includes('secret text'));
    alice.close(); bob.close();
  });

  it('named event data is withheld from room members who cannot read the row', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Shared again' });
    const alice = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    const bob = await listen(`/api/v1/stream?room=project:${project}`, await auth('bob'));
    await insert('alice', 'acme', 'secret', { project, body: 'for alice only' });
    const mine = await alice.waitFor((f) => f.event === 'secret.added');
    const theirs = await bob.waitFor((f) => f.event === 'secret.added');
    assert.equal(mine.data.data.body, 'for alice only');
    assert.equal(theirs.data.data, null);
    assert.equal(theirs.data.data_withheld, true);
    assert.ok(!JSON.stringify(bob.frames).includes('for alice only'));
    alice.close(); bob.close();
  });

  it('tenant rooms stay inside the tenant', async () => {
    const mine = await listen('/api/v1/stream?room=tenant', await auth('alice'));
    const theirs = await listen('/api/v1/stream?room=tenant', await auth('mallory', 'evil'));
    await insert('alice', 'acme', 'alert', { text: 'hello' });
    const frame = await mine.waitFor((f) => f.event === 'alert.created');
    assert.equal(frame.data.row.text, 'hello');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(theirs.frames, []);
    mine.close(); theirs.close();
  });

  it('replays missed events from Last-Event-ID, then continues live', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Replay' });
    const first = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    await insert('alice', 'acme', 'task', { project, title: 'one' });
    const seen = await first.waitFor((f) => f.event === 'task.created');
    first.close();
    await insert('alice', 'acme', 'task', { project, title: 'two' });
    const again = await listen(`/api/v1/stream?room=project:${project}`, { ...(await auth('alice')), 'last-event-id': seen.id as string });
    const replayed = await again.waitFor((f) => f.event === 'task.created');
    assert.equal(replayed.data.row.title, 'two');
    await insert('alice', 'acme', 'task', { project, title: 'three' });
    await again.waitFor((f) => f.data?.row?.title === 'three');
    assert.deepEqual(again.frames.map((f) => f.data.row.title), ['two', 'three']);
    again.close();
  });

  it('tells a subscriber when a room is no longer readable, then closes', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Going away' });
    const stream = await listen(`/api/v1/stream?room=project:${project}`, await auth('alice'));
    await scratch.client.query('DELETE FROM app.project WHERE id = $1', [project]);
    const left = await stream.waitFor((f) => f.event === 'left');
    assert.equal(left.data.room, `project:${project}`);
    await stream.waitFor((f) => f.event === 'closed');
    stream.close();
  });

  it('closes with auth_expired when the token runs out', async () => {
    const short = signJwt({ sub: 'alice', role: 'web_user', scope_identifier: 'acme' }, 'x'.repeat(40), 1);
    const stream = await listen('/api/v1/stream?room=tenant', { authorization: `Bearer ${short}` });
    assert.equal(stream.status, 200);
    await stream.waitFor((f) => f.event === 'auth_expired', 4000);
    stream.close();
  });

  it('limits open streams per user', async () => {
    const small = createStreamHub({ pool, listen: async () => { const c = new pg.Client(dbConfig); await c.connect(); return c; }, loadSpecs: async () => specs, maxPerUser: 2, tickMs: 50 });
    const gw = createGateway({ postgrestUrl: 'http://127.0.0.1:1', jwtSecret: 'x'.repeat(40), development: true, loadSpecs: async () => specs, resolveUser, stream: small });
    await new Promise<void>((resolve) => gw.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(gw.address() as AddressInfo).port}/api/v1/stream?room=tenant`;
    const headers = await auth('limited');
    const open: http.ClientRequest[] = [];
    const status = (): Promise<number> => new Promise((resolve) => { const r = http.get(url, { headers }, (res) => { resolve(res.statusCode ?? 0); if (res.statusCode === 200) open.push(r); else res.resume(); }); r.on('error', () => undefined); });
    try {
      assert.deepEqual([await status(), await status(), await status()], [200, 200, 429]);
    } finally { open.forEach((r) => r.destroy()); gw.closeAllConnections(); gw.close(); }
  });

  it('a ticket opens a stream once, without a header', async () => {
    const project = await insert('alice', 'acme', 'project', { title: 'Ticket' });
    const res = await fetch(`${base}/api/v1/stream/ticket`, { method: 'POST', headers: { ...(await auth('alice')), 'content-type': 'application/json' }, body: JSON.stringify({ rooms: [`project:${project}`] }) });
    const { ticket } = (await res.json()) as { ticket: string };
    const stream = await listen(`/api/v1/stream?ticket=${ticket}`, {});
    assert.equal(stream.status, 200);
    stream.close();
    assert.equal((await listen(`/api/v1/stream?ticket=${ticket}`, {})).status, 401);
  });
});
