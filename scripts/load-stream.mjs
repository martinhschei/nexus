// Load spike for the live stream: many SSE subscribers on one room, concurrent writers, and the cost of streaming.
// Usage: node scripts/load-stream.mjs [--url http://localhost:8091] [--clients 1000] [--writes 300] [--writers 10]
// Needs a development stack. Creates the models lt_room, lt_msg (streamed) and lt_plain (not streamed).
import http from 'node:http';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const base = arg('url', 'http://localhost:8091');
const CLIENTS = Number(arg('clients', 1000));
const WRITES = Number(arg('writes', 300));
const WRITERS = Number(arg('writers', 10));
const tenant = `load${Date.now().toString(36)}`;
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

const json = async (path, options = {}) => {
  const res = await fetch(`${base}${path}`, options);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const token = async (role, sub, scope) => (await json(`/api/v1/dev/token?role=${role}&sub=${sub}${scope ? `&scope=${scope}` : ''}`)).body.token;
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const stats = (values) => { const s = [...values].sort((a, b) => a - b); return s.length ? `p50 ${pct(s, 0.5).toFixed(0)} ms, p95 ${pct(s, 0.95).toFixed(0)} ms, p99 ${pct(s, 0.99).toFixed(0)} ms, max ${s[s.length - 1].toFixed(0)} ms` : 'n/a'; };

const text = (description) => ({ type: 'text', description });
const models = [
  { name: 'lt_room', description: 'Load test room', tenancy: 'tenant', fields: { name: text('Name') } },
  { name: 'lt_msg', description: 'Streamed message', tenancy: 'tenant', fields: { room: { ref: 'lt_room', required: true, description: 'Room' }, body: text('Body') }, stream: { rooms: [{ ref: 'room' }], events: ['create'] } },
  { name: 'lt_plain', description: 'Same as lt_msg without a stream', tenancy: 'tenant', fields: { room: { ref: 'lt_room', required: true, description: 'Room' }, body: text('Body') } }
];

async function setup() {
  const admin = await token('admin', 'root');
  const result = await json('/api/v1/admin/apply', { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ models, accept: ['lt_room', 'lt_msg', 'lt_plain'] }) });
  if (result.status >= 400 || result.body.problems?.length) throw new Error(`apply failed: ${JSON.stringify(result.body).slice(0, 400)}`);
  await new Promise((r) => setTimeout(r, 2500)); // PostgREST reloads its schema
}

const writeAs = async (tok, model, body) => {
  const t0 = performance.now();
  const res = await fetch(`${base}/api/v1/data/${model}`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (res.status >= 300) throw new Error(`write failed ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return { ms: performance.now() - t0, row: Array.isArray(data) ? data[0] : data };
};

// Writes with W concurrent writers; `stamp` puts the send time in the body so subscribers can measure delay.
async function writeLoad(tok, model, roomId, stamp) {
  const times = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(Array.from({ length: WRITERS }, async () => {
    while (next < WRITES) {
      next += 1;
      const { ms } = await writeAs(tok, model, { room: roomId, body: stamp ? String(performance.timeOrigin + performance.now()) : 'x' });
      times.push(ms);
    }
  }));
  return { perSecond: WRITES / ((performance.now() - started) / 1000), times };
}

function subscribe(tok, room, onEvent) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const ready = (req) => { if (!resolved) { resolved = true; resolve(req); } };
    const req = http.get(`${base}/api/v1/stream?room=${room}`, { agent, headers: { authorization: `Bearer ${tok}`, accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`subscribe ${res.statusCode}`)); return; }
      ready(req);
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const received = performance.timeOrigin + performance.now();
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (line) onEvent(received, JSON.parse(line.slice(6)));
        }
      });
    });
    req.on('error', (e) => { if (!resolved) reject(e); });
  });
}

console.log(`Load spike against ${base}: ${CLIENTS} subscribers, ${WRITES} writes, ${WRITERS} concurrent writers, tenant ${tenant}\n`);
await setup();

const writer = await token('web_user', `writer-${tenant}`, tenant);
const room = (await writeAs(writer, 'lt_room', { name: 'load' })).row.id;

// Baseline without subscribers: the same write with and without a stream trigger (and its advisory lock).
const plain = await writeLoad(writer, 'lt_plain', room, false);
const streamedNoListeners = await writeLoad(writer, 'lt_msg', room, false);
console.log('Write throughput, no subscribers');
console.log(`  not streamed : ${plain.perSecond.toFixed(0)} writes/s, latency ${stats(plain.times)}`);
console.log(`  streamed     : ${streamedNoListeners.perSecond.toFixed(0)} writes/s, latency ${stats(streamedNoListeners.times)}\n`);

// Subscribers: 20 per user (the per-user limit), one tenant.
const delays = [];
const requests = [];
let received = 0;
const connectStart = performance.now();
const tokens = await Promise.all(Array.from({ length: Math.ceil(CLIENTS / 20) }, (_, i) => token('web_user', `sub${i}-${tenant}`, tenant)));
for (let i = 0; i < CLIENTS; i += 50) {
  requests.push(...await Promise.all(Array.from({ length: Math.min(50, CLIENTS - i) }, (_, j) => subscribe(tokens[Math.floor((i + j) / 20)], `lt_room:${room}`, (at, event) => {
    const sent = Number(event.row?.body);
    if (sent > 1e12) { delays.push(at - sent); received += 1; }
  }))));
}
console.log(`Connected ${requests.length} subscribers in ${((performance.now() - connectStart) / 1000).toFixed(1)} s\n`);

const live = await writeLoad(writer, 'lt_msg', room, true);
await new Promise((r) => setTimeout(r, 3000));
const expected = WRITES * requests.length;
console.log(`Write throughput with ${requests.length} subscribers: ${live.perSecond.toFixed(0)} writes/s, latency ${stats(live.times)}`);
console.log(`Delivered ${received} of ${expected} expected events (${((received / expected) * 100).toFixed(1)} %)`);
console.log(`Write-to-client delay: ${stats(delays)}\n`);

for (const req of requests) req.destroy();
agent.destroy();
