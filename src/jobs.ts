import type pg from 'pg';
import { invokeEndpoint, JOB_ROLE, type OutboundContext } from './extensions.js';
import { jobsOf, type StoredExtension, type StoredJob } from './admin.js';
import type { DbProvider } from './ext-db.js';
import { nextRun, parseSchedule } from './schedule.js';

// Scheduled jobs. Every job (a defineJob extension) runs once per tenant on its schedule, as that tenant's job identity
// (a core.users row, role integration), so tenancy, grants and audit apply exactly as for a user. State lives in the
// database: a run is claimed by moving core.job_state.next_run forward in one UPDATE, so several gateways never run a
// slot twice and missed slots (an outage) are skipped, not replayed. A failed run is retried with backoff.
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
const MAX_CONCURRENT = 4;
const MAX_CLAIMS_PER_JOB = 200;
const OVERLAP_WINDOW = '3 minutes';
const MAX_STORED_RESULT = 64 * 1024;
const HISTORY = '30 days';

export interface JobSchedulerOptions {
  pool: pg.Pool;
  loadExtensions: () => Promise<StoredExtension[]>;
  runnerUrl: string;
  extensionDb: DbProvider;
  readSecret?: OutboundContext['readSecret'];
  retryDelaysMs?: number[];
  concurrency?: number;
  log?: (message: string, data?: unknown) => void;
}

export interface JobRun { id: number; job: string; tenantId: string; status: 'ok' | 'failed'; attempts: number }

export interface JobScheduler {
  /** Claims every due run and executes it; resolves when those runs have finished. */
  tick(now?: Date): Promise<JobRun[]>;
  start(intervalMs?: number): void;
  stop(): void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const capped = (value: unknown): string | null => {
  if (value === undefined) return null;
  const json = JSON.stringify(value);
  return json.length > MAX_STORED_RESULT ? JSON.stringify({ truncated: true, bytes: json.length }) : json;
};

export function createJobScheduler(o: JobSchedulerOptions): JobScheduler {
  const delays = o.retryDelaysMs ?? RETRY_DELAYS_MS;
  const log = o.log ?? ((m, d) => console.error(m, d ?? ''));
  let running = 0;
  const waiting: Array<() => void> = [];
  let timer: NodeJS.Timeout | undefined;
  let cleanup: NodeJS.Timeout | undefined;

  const slot = async (): Promise<() => void> => {
    if (running >= (o.concurrency ?? MAX_CONCURRENT)) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    return () => { running--; waiting.shift()?.(); };
  };

  async function jobUser(tenantId: string): Promise<string> {
    const r = await o.pool.query(
      `INSERT INTO core.users (provider, sub, name, tenant_id) VALUES ('nexus', $1, 'Nexus jobs', $2)
       ON CONFLICT (provider, sub) DO UPDATE SET last_seen_at = now() RETURNING id`, [`jobs:${tenantId}`, tenantId]);
    return r.rows[0].id as string;
  }

  async function execute(ext: StoredJob, tenantId: string, scheduledFor: Date): Promise<JobRun> {
    const release = await slot();
    try {
      const created = await o.pool.query('INSERT INTO core.job_runs (job, tenant_id, scheduled_for) VALUES ($1, $2, $3) RETURNING id', [ext.name, tenantId, scheduledFor]);
      const id = Number(created.rows[0].id);
      const started = Date.now();
      let attempts = 0;
      let outcome: Awaited<ReturnType<typeof invokeEndpoint>> | undefined;
      try {
        const sub = await jobUser(tenantId);
        const scope = (await o.pool.query('SELECT external_key FROM core.tenants WHERE id = $1', [tenantId])).rows[0]?.external_key as string | undefined;
        for (;;) {
          attempts++;
          outcome = await invokeEndpoint({
            runnerUrl: o.runnerUrl, file: ext.file, bundle: { code: ext.bundle }, declaration: ext.declaration, input: {},
            caller: { sub, role: JOB_ROLE, tenantId, ...(scope ? { scope } : {}) }, requestId: `job-${id}`,
            outbound: { mode: 'live', approved: ext.approved ?? [], ...(o.readSecret ? { readSecret: o.readSecret } : {}) }, db: o.extensionDb
          });
          if (outcome.ok || attempts > delays.length) break;
          await sleep(delays[attempts - 1] as number);
        }
      } catch (e) {
        outcome = { ok: false, problems: [{ code: 'extension_failed', title: 'The job could not run', detail: (e as Error).message, hint: 'Retry; if it persists, check the database and runner services', status: 500 }], logs: [], duration_ms: 0 };
      }
      const failed = !outcome?.ok;
      await o.pool.query(
        `UPDATE core.job_runs SET finished_at = now(), status = $2, attempts = $3, duration_ms = $4, result = $5::jsonb, problem = $6::jsonb, logs = $7::jsonb WHERE id = $1`,
        [id, failed ? 'failed' : 'ok', attempts, Date.now() - started, failed ? null : capped(outcome?.result), failed ? capped(outcome?.problems[0]) : null, capped(outcome?.logs ?? [])]);
      if (failed) log(`job ${ext.name} failed for tenant ${tenantId} after ${attempts} attempt(s)`, outcome?.problems[0]?.detail);
      return { id, job: ext.name, tenantId, status: failed ? 'failed' : 'ok', attempts };
    } finally {
      release();
    }
  }

  async function tick(now = new Date()): Promise<JobRun[]> {
    const jobs = jobsOf(await o.loadExtensions());
    if (!jobs.length) return [];
    const parsed = jobs.flatMap((j) => { const s = parseSchedule(j.declaration.schedule).schedule; return s ? [{ job: j, schedule: s }] : []; });
    // Every job gets a state row per active tenant; a changed schedule restarts its clock.
    await o.pool.query(
      `INSERT INTO core.job_state (job, tenant_id, schedule, next_run)
       SELECT j.job, t.id, j.schedule, j.next_run FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS j(job, schedule, next_run)
       CROSS JOIN core.tenants t WHERE t.disabled_at IS NULL
       ON CONFLICT (job, tenant_id) DO UPDATE SET schedule = EXCLUDED.schedule, next_run = EXCLUDED.next_run WHERE core.job_state.schedule <> EXCLUDED.schedule`,
      [parsed.map((p) => p.job.name), parsed.map((p) => p.job.declaration.schedule), parsed.map((p) => nextRun(p.schedule, now))]);

    const runs: Array<Promise<JobRun>> = [];
    for (const { job, schedule } of parsed) {
      const due = await o.pool.query(
        `SELECT s.tenant_id, s.next_run FROM core.job_state s JOIN core.tenants t ON t.id = s.tenant_id
         WHERE s.job = $1 AND s.next_run <= $2 AND t.disabled_at IS NULL ORDER BY s.next_run LIMIT ${MAX_CLAIMS_PER_JOB}`, [job.name, now]);
      for (const row of due.rows as Array<{ tenant_id: string; next_run: Date }>) {
        const claimed = await o.pool.query('UPDATE core.job_state SET next_run = $4 WHERE job = $1 AND tenant_id = $2 AND next_run = $3', [job.name, row.tenant_id, row.next_run, nextRun(schedule, now)]);
        if (!claimed.rowCount) continue;
        const busy = await o.pool.query(`SELECT 1 FROM core.job_runs WHERE job = $1 AND tenant_id = $2 AND status = 'running' AND started_at > now() - interval '${OVERLAP_WINDOW}'`, [job.name, row.tenant_id]);
        if (busy.rowCount) continue;
        runs.push(execute(job, row.tenant_id, row.next_run));
      }
    }
    return Promise.all(runs);
  }

  return {
    tick,
    start(intervalMs = 15_000) {
      if (timer) return;
      timer = setInterval(() => { tick().catch((e) => log('job scheduler tick failed', (e as Error).message)); }, intervalMs);
      timer.unref();
      cleanup = setInterval(() => { o.pool.query(`DELETE FROM core.job_runs WHERE started_at < now() - interval '${HISTORY}'`).catch(() => undefined); }, 3600_000);
      cleanup.unref();
    },
    stop() { if (timer) clearInterval(timer); if (cleanup) clearInterval(cleanup); timer = cleanup = undefined; }
  };
}

export interface JobSummary { name: string; summary: string; schedule: string; tenants: number; next_run: string | null; last_run: { status: string; finished_at: string | null; attempts: number } | null }
export interface JobRunRecord { id: number; job: string; tenant: string | null; scheduled_for: string; started_at: string; finished_at: string | null; status: string; attempts: number; duration_ms: number | null; result: unknown; problem: unknown; logs: unknown }

// Admin view: what is scheduled and how recent runs went. `scope` limits runs to one tenant (by its external key).
export async function listJobs(live: pg.Client, filter: { job?: string; scope?: string; status?: string; limit?: number } = {}): Promise<{ jobs: JobSummary[]; runs: JobRunRecord[] }> {
  const exts = (await live.query("SELECT name, declaration FROM core.extensions WHERE declaration->>'kind' = 'job' ORDER BY name")).rows as Array<{ name: string; declaration: { summary: string; schedule: string } }>;
  const jobs: JobSummary[] = [];
  for (const e of exts) {
    const state = (await live.query('SELECT count(*)::int AS tenants, min(next_run) AS next_run FROM core.job_state WHERE job = $1', [e.name])).rows[0] as { tenants: number; next_run: Date | null };
    const last = (await live.query('SELECT status, finished_at, attempts FROM core.job_runs WHERE job = $1 ORDER BY id DESC LIMIT 1', [e.name])).rows[0] as { status: string; finished_at: Date | null; attempts: number } | undefined;
    jobs.push({ name: e.name, summary: e.declaration.summary, schedule: e.declaration.schedule, tenants: state.tenants, next_run: state.next_run?.toISOString() ?? null, last_run: last ? { status: last.status, finished_at: last.finished_at?.toISOString() ?? null, attempts: last.attempts } : null });
  }
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 200);
  const rows = (await live.query(
    `SELECT r.id, r.job, t.external_key AS tenant, r.scheduled_for, r.started_at, r.finished_at, r.status, r.attempts, r.duration_ms, r.result, r.problem, r.logs
     FROM core.job_runs r LEFT JOIN core.tenants t ON t.id = r.tenant_id
     WHERE ($1::text IS NULL OR r.job = $1) AND ($2::text IS NULL OR t.external_key = $2) AND ($3::text IS NULL OR r.status = $3)
     ORDER BY r.id DESC LIMIT $4`, [filter.job ?? null, filter.scope ?? null, filter.status ?? null, limit])).rows as Array<Record<string, unknown>>;
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  return { jobs, runs: rows.map((r) => ({ ...r, scheduled_for: iso(r.scheduled_for), started_at: iso(r.started_at), finished_at: iso(r.finished_at) }) as unknown as JobRunRecord) };
}
