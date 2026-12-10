import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { problem, type Problem } from './problem.js';
import type { NexusUser } from './auth.js';
import type { ModelSpec, StreamRoom } from './models/spec.js';
import { qi } from './models/compile.js';

// Live updates over Server-Sent Events. Changes are written to events.outbox by a trigger in the same transaction;
// this hub wakes on NOTIFY, reads new outbox rows in id order and pushes them to whoever joined the room. A room is
// a row ("project:7"), "tenant" or "user:<id>", and you may join if you can read that row. Rows are fetched as each
// subscriber, so nobody receives data they could not have read through the data API.
export interface StreamOptions {
  /** Platform connection pool: reads the outbox and reads rows as the subscriber (SET LOCAL ROLE). */
  pool: pg.Pool;
  /** Opens the dedicated LISTEN connection. */
  listen: () => Promise<pg.Client>;
  loadSpecs: () => Promise<ModelSpec[]>;
  maxPerUser?: number;
  maxTotal?: number;
  maxRooms?: number;
  tickMs?: number;
}

interface OutboxRow { id: number; tenant_id: string | null; room: string; model: string; row_id: number | null; op: 'create' | 'update' | 'delete' | 'event'; at: Date; request_id: string | null; type: string | null; data: unknown; source: string | null }
const COLUMNS = 'id::float8 AS id, tenant_id, room, model, row_id::float8 AS row_id, op, at, request_id, type, data, source';
interface Sub {
  id: string;
  user: NexusUser;
  exp: number;
  rooms: Set<string>;
  res: http.ServerResponse;
  chain: Promise<void>;
  ready: boolean;
  pending: Array<{ row: OutboxRow; cache: Map<string, Promise<unknown>> }>;
  lastId: number;
  closed: boolean;
}

export interface Opened { problem?: Problem; takeover?: (res: http.ServerResponse) => void }

// The events a write would emit, computed from the rows it returned. Used by `try`, which rolls back, so nothing is in the outbox.
export function predictEvents(spec: ModelSpec, method: string, rows: unknown): Array<{ room: string; type: string; conditional?: boolean }> {
  const op = method === 'POST' ? 'create' : method === 'PATCH' ? 'update' : method === 'DELETE' ? 'delete' : undefined;
  const stream = spec.stream;
  if (!stream || !op || !Array.isArray(rows)) return [];
  const roomOf = (r: StreamRoom, row: Record<string, unknown>): string => 'ref' in r ? `${spec.fields[r.ref]?.ref}:${row[r.ref]}` : 'self' in r ? `${spec.name}:${row.id}` : 'tenant' in r ? 'tenant' : `user:${row[r.user]}`;
  const out: Array<{ room: string; type: string; conditional?: boolean }> = [];
  const valid = (room: string): boolean => !room.endsWith(':null') && !room.endsWith(':undefined');
  for (const row of rows as Array<Record<string, unknown>>) {
    if ((stream.events ?? ['create', 'update', 'delete']).includes(op)) {
      for (const r of stream.rooms) {
        const room = roomOf(r, row);
        if (valid(room)) out.push({ room, type: `${spec.name}.${op}d` });
      }
    }
    // A condition cannot be evaluated without the old row, so these are flagged: they fire only if "when" holds.
    for (const e of stream.emit ?? []) {
      const room = roomOf(e.room, row);
      if (e.on === op && valid(room)) out.push({ room, type: e.name, ...(e.when ? { conditional: true } : {}) });
    }
  }
  return out;
}
export interface Ticket { user: NexusUser; exp: number; rooms: string[] }

const ROOM = /^(tenant|user:[0-9a-f-]{36}|[a-z][a-z0-9_]*:[0-9]{1,18})$/;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_BUFFER_BYTES = 1024 * 1024;
const EVENT_NAMES = { create: 'created', update: 'updated', delete: 'deleted' } as const;
const TICKET_TTL_MS = 30_000;

export function createStreamHub(options: StreamOptions) {
  const maxPerUser = options.maxPerUser ?? 20;
  const maxTotal = options.maxTotal ?? 5000;
  const maxRooms = options.maxRooms ?? 20;
  const subs = new Set<Sub>();
  const tickets = new Map<string, Ticket & { until: number }>();
  let cursor = 0;
  let draining = false;
  let again = false;
  let listener: pg.Client | undefined;
  let stopped = false;
  let specCache: { at: number; list: ModelSpec[] } | undefined;

  const specs = async (): Promise<ModelSpec[]> => {
    if (!specCache || Date.now() - specCache.at > 2000) specCache = { at: Date.now(), list: await options.loadSpecs() };
    return specCache.list;
  };

  // One short transaction as the subscriber: the same role, tenant and rules as a data API read.
  async function readAs<T>(user: NexusUser, sql: string, params: unknown[]): Promise<T[]> {
    const client = await options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout = 5000');
      await client.query(`SET LOCAL ROLE ${user.role}`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('app.source', 'stream', true)`, [JSON.stringify({ role: user.role, sub: user.id, ...(user.tenantId ? { nexus_tenant_id: user.tenantId } : {}), source: 'stream' })]);
      await client.query('SELECT api.request_context()');
      const result = await client.query(sql, params);
      await client.query('COMMIT');
      return result.rows as T[];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  const fetchRow = async (user: NexusUser, model: string, id: number): Promise<Record<string, unknown> | null> =>
    (await readAs<{ row: Record<string, unknown> }>(user, `SELECT to_jsonb(v) AS row FROM api.${qi(model)} v WHERE id = $1`, [id]))[0]?.row ?? null;

  // Join rule: you may be in a room if you can read the row it names.
  async function mayJoin(user: NexusUser, room: string): Promise<boolean> {
    if (room === 'tenant') return !!user.tenantId;
    if (room.startsWith('user:')) return room === `user:${user.id}`;
    const [model, id] = room.split(':') as [string, string];
    if (!(await specs()).some((s) => s.name === model)) return false;
    try { return (await fetchRow(user, model, Number(id))) !== null; } catch { return false; }
  }

  const matches = (sub: Sub, row: OutboxRow): boolean =>
    sub.rooms.has(row.room) && (!sub.user.tenantId || row.tenant_id === null || row.tenant_id === sub.user.tenantId);

  function write(sub: Sub, frame: string): void {
    if (sub.closed) return;
    sub.res.write(frame);
    if (sub.res.writableLength > MAX_BUFFER_BYTES) {
      sub.res.write('event: overflow\ndata: {"detail":"Too slow to keep up; reconnect and refetch"}\n\n');
      close(sub);
    }
  }

  function close(sub: Sub, event?: { name: string; data: unknown }): void {
    if (sub.closed) return;
    sub.closed = true;
    subs.delete(sub);
    if (event) sub.res.write(`event: ${event.name}\ndata: ${JSON.stringify(event.data)}\n\n`);
    sub.res.end();
  }

  async function payload(sub: Sub, row: OutboxRow, cache: Map<string, Promise<unknown>>): Promise<Record<string, unknown> | undefined> {
    if (row.op === 'delete' || row.op === 'event' || row.row_id === null) return undefined;
    const spec = (await specs()).find((s) => s.name === row.model);
    if (!spec) return undefined;
    // Without access rules every member of the tenant may read the row, so it is fetched once and shared.
    const key = `${row.model}:${row.row_id}:${spec.tenancy === 'global' ? 'g' : spec.access?.read ? `u:${sub.user.id}` : `t:${sub.user.tenantId ?? '*'}`}`;
    if (!cache.has(key)) cache.set(key, fetchRow(sub.user, row.model, row.row_id).catch(() => null));
    const found = (await cache.get(key)) as Record<string, unknown> | null;
    if (!found || JSON.stringify(found).length > MAX_EVENT_BYTES) return undefined;
    return found;
  }

  // The frame is the same for every subscriber that gets the same row, so it is serialised once per row.
  const frames = new WeakMap<object, string>();
  const withheldFrames = new WeakMap<object, string>();

  async function dataWithheld(sub: Sub, row: OutboxRow, cache: Map<string, Promise<unknown>>): Promise<boolean> {
    if (row.row_id === null || row.source === 'api' || row.data === null || typeof row.data !== 'object' || !Object.keys(row.data as object).length) return false;
    const spec = (await specs()).find((s) => s.name === row.model);
    if (!spec?.access?.read) return false;
    const key = `${row.model}:${row.row_id}:u:${sub.user.id}`;
    if (!cache.has(key)) cache.set(key, fetchRow(sub.user, row.model, row.row_id).catch(() => null));
    return (await cache.get(key)) === null;
  }

  async function deliver(sub: Sub, row: OutboxRow, cache: Map<string, Promise<unknown>>): Promise<void> {
    if (sub.closed || row.id <= sub.lastId) return;
    sub.lastId = row.id;
    if (row.op === 'event') {
      // Event data is chosen by the model author for the whole room; if the row sits behind read rules, only those who can read it get the data.
      const withheld = await dataWithheld(sub, row, cache);
      const store = withheld ? withheldFrames : frames;
      let frame = store.get(row);
      if (frame === undefined) { frame = `id: ${row.id}\nevent: ${row.type}\ndata: ${JSON.stringify({ type: row.type, room: row.room, model: row.model, ...(row.row_id !== null ? { id: row.row_id } : {}), source: row.source, data: withheld ? null : row.data, ...(withheld ? { data_withheld: true } : {}), at: row.at, ...(row.request_id ? { request_id: row.request_id } : {}) })}\n\n`; store.set(row, frame); }
      write(sub, frame);
      return;
    }
    let full: Record<string, unknown> | undefined;
    try { full = await payload(sub, row, cache); } catch { /* id-only notification */ }
    const shared = full ?? row;
    let frame = frames.get(shared);
    if (frame === undefined) {
      const data: Record<string, unknown> = { model: row.model, id: row.row_id, op: row.op, room: row.room, at: row.at, ...(row.request_id ? { request_id: row.request_id } : {}), ...(full ? { row: full } : {}) };
      frame = `id: ${row.id}\nevent: ${row.model}.${EVENT_NAMES[row.op]}\ndata: ${JSON.stringify(data)}\n\n`;
      frames.set(shared, frame);
    }
    write(sub, frame);
  }

  function enqueue(sub: Sub, row: OutboxRow, cache: Map<string, Promise<unknown>>): void {
    if (!sub.ready) { sub.pending.push({ row, cache }); return; }
    sub.chain = sub.chain.then(() => deliver(sub, row, cache)).catch(() => undefined);
  }

  async function drain(): Promise<void> {
    if (draining) { again = true; return; }
    draining = true;
    try {
      do {
        again = false;
        for (;;) {
          const rows = (await options.pool.query(`SELECT ${COLUMNS} FROM events.outbox WHERE id > $1 ORDER BY id LIMIT 500`, [cursor])).rows as OutboxRow[];
          if (!rows.length) break;
          for (const row of rows) {
            const cache = new Map<string, Promise<unknown>>();
            let warmed = false;
            for (const sub of subs) {
              if (!matches(sub, row)) continue;
              // Start the row fetch now: subscribers deliver in order, so without this each row waits for the previous one's fetch.
              if (!warmed) { warmed = true; void payload(sub, row, cache).catch(() => undefined); }
              enqueue(sub, row, cache);
            }
            cursor = row.id;
          }
        }
      } while (again);
    } catch (error) {
      console.error('stream drain failed', error);
    } finally {
      draining = false;
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    try {
      const client = await options.listen();
      listener = client;
      client.on('notification', () => { void drain(); });
      const lost = (): void => { if (listener === client) { listener = undefined; setTimeout(() => { void connect(); }, 1000).unref(); } };
      client.on('error', lost);
      client.on('end', lost);
      await client.query('LISTEN nexus_stream');
      await drain();
    } catch (error) {
      console.error('stream listen failed', error);
      setTimeout(() => { void connect(); }, 1000).unref();
    }
  }

  async function start(): Promise<void> {
    cursor = Number((await options.pool.query('SELECT coalesce(max(id), 0)::float8 AS m FROM events.outbox')).rows[0].m);
    await connect();
  }

  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    for (const sub of [...subs]) {
      if (Date.now() >= sub.exp) { close(sub, { name: 'auth_expired', data: { detail: 'The token expired; reconnect with a fresh token and Last-Event-ID' } }); continue; }
      if (ticks % 4 === 0) write(sub, ': ping\n\n');
    }
    if (ticks % 12 === 0) for (const sub of [...subs]) void recheck(sub);
    for (const [t, v] of tickets) if (v.until < Date.now()) tickets.delete(t);
  }, options.tickMs ?? 5000);
  timer.unref();

  // Access can be taken away while a stream is open: leave rooms the user can no longer read.
  async function recheck(sub: Sub): Promise<void> {
    for (const room of [...sub.rooms]) {
      if (sub.closed) return;
      if (await mayJoin(sub.user, room)) continue;
      sub.rooms.delete(room);
      write(sub, `event: left\ndata: ${JSON.stringify({ room, detail: 'You can no longer read this room' })}\n\n`);
    }
    if (!sub.rooms.size) close(sub, { name: 'closed', data: { detail: 'No rooms left' } });
  }

  async function open(input: { user: NexusUser; exp: number; rooms: string[]; after?: string | undefined; requestId: string }): Promise<Opened> {
    const { user } = input;
    const rooms = [...new Set(input.rooms)];
    if (!['web_user', 'integration', 'service'].includes(user.role)) return { problem: problem('permission_denied', 'This token cannot use live streams', 'Use a token with the role web_user, integration or service') };
    if (!rooms.length) return { problem: problem('validation_failed', 'No room given', 'Add ?room=project:7 (several: room=a,b). A room is <model>:<id>, "tenant" or "user:<your id>"', { location: { pointer: '/room' } }) };
    if (rooms.length > maxRooms) return { problem: problem('validation_failed', `More than ${maxRooms} rooms`, 'Subscribe to fewer rooms, or open a second stream') };
    for (const room of rooms) {
      if (!ROOM.test(room)) return { problem: problem('validation_failed', `"${room}" is not a room name`, 'Rooms look like project:7, tenant or user:<your id>', { location: { pointer: '/room' } }) };
    }
    const mine = [...subs].filter((s) => s.user.id === user.id).length;
    if (mine >= maxPerUser || subs.size >= maxTotal) return { problem: problem('too_many_streams', `${mine >= maxPerUser ? `You already have ${mine} open streams` : 'The server has too many open streams'}`, 'Close a stream or put all rooms on one connection') };
    const joined = await Promise.all(rooms.map((room) => mayJoin(user, room)));
    const denied = rooms.filter((_, i) => !joined[i]);
    // Same answer whether the row is missing or invisible: never reveal that it exists.
    if (denied.length) return { problem: problem('not_found', `No such room: ${denied.join(', ')}`, 'A room is a row you can read, e.g. project:7. Read the row through the data API first; "tenant" and your own "user:<id>" are always open to you', { location: { pointer: '/room' } }) };

    const after = input.after !== undefined && /^[0-9]+$/.test(input.after) ? Number(input.after) : undefined;
    const sub: Sub = { id: randomUUID(), user, exp: input.exp, rooms: new Set(rooms), res: undefined as unknown as http.ServerResponse, chain: Promise.resolve(), ready: after === undefined, pending: [], lastId: after ?? 0, closed: false };
    return {
      takeover: (res) => {
        sub.res = res;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-request-id': input.requestId });
        res.write(`retry: 3000\n: connected to ${rooms.join(', ')}\n\n`);
        subs.add(sub);
        res.on('close', () => { sub.closed = true; subs.delete(sub); });
        if (after === undefined) return;
        void (async () => {
          try {
            const pruned = Number((await options.pool.query(`SELECT value::float8 AS v FROM events.state WHERE key = 'pruned_up_to'`)).rows[0]?.v ?? 0);
            if (after < pruned) { write(sub, 'event: reset\ndata: {"detail":"Events before this point were removed; refetch the data you show"}\n\n'); sub.lastId = cursor; }
            else {
              const rows = (await options.pool.query(`SELECT ${COLUMNS} FROM events.outbox WHERE id > $1 AND room = ANY($2) AND ($3::uuid IS NULL OR tenant_id IS NULL OR tenant_id = $3) ORDER BY id LIMIT 1000`, [after, rooms, user.tenantId ?? null])).rows as OutboxRow[];
              const cache = new Map<string, Promise<unknown>>();
              for (const row of rows) sub.chain = sub.chain.then(() => deliver(sub, row, cache)).catch(() => undefined);
            }
          } catch (error) { console.error('stream replay failed', error); }
          sub.ready = true;
          for (const { row, cache } of sub.pending.splice(0)) sub.chain = sub.chain.then(() => deliver(sub, row, cache)).catch(() => undefined);
        })();
      }
    };
  }

  function issueTicket(user: NexusUser, exp: number, rooms: string[]): string {
    const ticket = randomUUID() + randomUUID().replace(/-/g, '');
    tickets.set(ticket, { user, exp, rooms, until: Date.now() + TICKET_TTL_MS });
    return ticket;
  }

  function redeem(ticket: string): Ticket | undefined {
    const found = tickets.get(ticket);
    tickets.delete(ticket);
    return found && found.until >= Date.now() ? found : undefined;
  }

  return {
    start,
    open,
    issueTicket,
    redeem,
    get connections(): number { return subs.size; },
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      for (const sub of [...subs]) close(sub);
      const l = listener;
      listener = undefined;
      await l?.end().catch(() => undefined);
    }
  };
}

export type StreamHub = ReturnType<typeof createStreamHub>;
