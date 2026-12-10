import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import type { DbReply } from './ext-db.js';

// Outbound HTTP and secrets for extensions. The runner has no network: ctx.fetch and ctx.secret are relayed to the host,
// which only talks to hosts the extension declared (and an admin approved), over https, never to private addresses.
export type OutboundCall =
  | { kind: 'fetch'; url: string; method?: string; headers?: Record<string, string>; body?: string }
  | { kind: 'secret'; name: string };

export interface FetchMock { host: string; method?: string; path?: string; status?: number; headers?: Record<string, string>; body?: unknown }
export interface FetchResponse { status: number; ok: boolean; headers: Record<string, string>; body: string }

export interface OutboundOptions {
  /** Hosts declared with `fetch: [...]` in the extension. */
  declared: string[];
  /** Hosts an admin approved; only enforced when the call is live. */
  approved: string[];
  /** Secret names declared with `secrets: [...]`. */
  secrets: string[];
  tenantId?: string;
  /** `mock`: try and saved tests, never touch the network or real secrets. */
  mode: 'live' | 'mock';
  mocks?: FetchMock[];
  testSecrets?: Record<string, string>;
  readSecret?: (tenantId: string, name: string) => Promise<string | undefined>;
  /** Replaces the https transport (tests). */
  transport?: (url: URL, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<FetchResponse>;
}

export const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,39}$/;
const MAX_CALLS = 5;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CALL_TIMEOUT_MS = 5000;
const DROPPED_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'proxy-authorization']);

const fail = (code: string, detail: string, hint: string, status = 403): DbReply => ({ ok: false, error: { code, detail, hint, status } });

export const hostAllowed = (host: string, list: string[]): boolean =>
  list.some((h) => h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)) && host.length > h.length - 1));

export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || a >= 224;
  }
  const v6 = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6)?.[1];
  if (mapped) return isPrivateAddress(mapped);
  return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}

// Resolution is checked in the connection's own lookup, so the address that was checked is the address that is used.
const safeLookup = ((hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '' as string);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad || !list.length) return callback(Object.assign(new Error(`${hostname} resolves to a private or unusable address`), { code: 'ENOTFOUND' }), '' as string);
    return options.all ? callback(null, list) : callback(null, list[0]!.address, list[0]!.family);
  });
}) as unknown as net.LookupFunction;

function httpsTransport(url: URL, init: { method: string; headers: Record<string, string>; body?: string }): Promise<FetchResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: init.method, headers: init.headers, lookup: safeLookup, timeout: CALL_TIMEOUT_MS }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) { req.destroy(new Error(`The response is larger than ${MAX_RESPONSE_BYTES} bytes`)); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && k !== 'set-cookie') headers[k] = Array.isArray(v) ? v.join(', ') : v;
        const status = res.statusCode ?? 0;
        resolve({ status, ok: status >= 200 && status < 300, headers, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`No answer within ${CALL_TIMEOUT_MS} ms`)));
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

const mockResponse = (m: FetchMock): FetchResponse => {
  const status = m.status ?? 200;
  const isText = typeof m.body === 'string';
  return { status, ok: status >= 200 && status < 300, headers: { ...(isText ? {} : { 'content-type': 'application/json' }), ...(m.headers ?? {}) }, body: isText ? (m.body as string) : JSON.stringify(m.body ?? null) };
};

export function createOutbound(o: OutboundOptions): (call: OutboundCall) => Promise<DbReply> {
  let calls = 0;
  return async (call) => {
    if (call.kind === 'secret') {
      const name = String(call.name);
      if (!o.secrets.includes(name)) return fail('permission_denied', `This endpoint did not declare the secret "${name}"`, `Add secrets: ['${name}'] to defineEndpoint, then check again`);
      if (o.mode === 'mock') return { ok: true, value: o.testSecrets?.[name] ?? `test-secret-${name.toLowerCase()}` };
      const value = o.tenantId && o.readSecret ? await o.readSecret(o.tenantId, name) : undefined;
      if (value === undefined) return fail('secret_not_set', `The secret ${name} is not set for this tenant`, `An admin sets it with POST /api/v1/admin/secrets {"name":"${name}","value":"...","scope":"<tenant>"}`, 424);
      return { ok: true, value };
    }

    let url: URL;
    try { url = new URL(String(call.url)); } catch { return fail('validation_failed', `"${String(call.url)}" is not a valid absolute URL`, 'Use a full https URL such as https://api.example.com/v1/items', 422); }
    const host = url.hostname.toLowerCase();
    if (!hostAllowed(host, o.declared)) {
      return fail('permission_denied', `This endpoint did not declare the host "${host}"`, `Add fetch: ['${host}'] to defineEndpoint, check again, and ask a human to approve the host`);
    }
    if (++calls > MAX_CALLS) return fail('limit_exceeded', `At most ${MAX_CALLS} ctx.fetch calls per request`, 'Make fewer calls, or move the work into a scheduled job', 429);
    const method = String(call.method ?? 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return fail('validation_failed', `Method ${method} is not allowed`, 'Use GET, POST, PUT, PATCH or DELETE', 422);
    if (call.body !== undefined && Buffer.byteLength(String(call.body)) > MAX_REQUEST_BYTES) return fail('validation_failed', `The request body is larger than ${MAX_REQUEST_BYTES} bytes`, 'Send less data', 413);

    if (o.mode === 'mock') {
      const mock = (o.mocks ?? []).find((m) => m.host === host && (!m.method || m.method.toUpperCase() === method) && (!m.path || url.pathname.startsWith(m.path)));
      if (!mock) return fail('fetch_not_mocked', `${method} ${url.origin}${url.pathname} has no mock`, `Pass fetch_mocks: [{"host":"${host}","status":200,"body":{...}}] to try, or "fetch_mocks" on the saved-test step. try and tests never call the real host.`, 424);
      return { ok: true, value: mockResponse(mock) };
    }

    if (!hostAllowed(host, o.approved)) return fail('fetch_host_unapproved', `The host "${host}" is declared but not approved`, `A human approves it by applying with accept: ["fetch:${host}"]`);
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password) return fail('validation_failed', 'Only https URLs on the default port without credentials are allowed', 'Use https://host/path and send credentials in headers from ctx.secret', 422);
    if (net.isIP(host)) return fail('validation_failed', 'IP addresses are not allowed', 'Use the host name', 422);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(call.headers ?? {})) if (!DROPPED_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = String(v);
    try {
      const response = await (o.transport ?? httpsTransport)(url, { method, headers, ...(call.body !== undefined ? { body: String(call.body) } : {}) });
      return { ok: true, value: response };
    } catch (e) {
      return fail('fetch_failed', `${method} ${url.origin}${url.pathname} failed: ${(e as Error).message}`, 'The remote service did not answer correctly; retry, or fail the request with ctx.fail', 502);
    }
  };
}
