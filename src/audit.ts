import type pg from 'pg';
import type { NexusUser } from './auth.js';

// Writes are audited by a trigger inside the database. Reads cannot be, so the gateway records them here.
export interface ReadEvent { user: NexusUser; requestId: string; model: string; ids: number[]; meta: Record<string, unknown> }

export async function recordRead(pool: pg.Pool, event: ReadEvent): Promise<void> {
  const claims = JSON.stringify({ sub: event.user.id, role: event.user.role, ...(event.user.tenantId ? { nexus_tenant_id: event.user.tenantId } : {}) });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('app.request_id', $2, true), set_config('app.source', 'data_api', true)`, [claims, event.requestId]);
    await client.query('SELECT audit.record_read($1, $2::bigint[], $3::jsonb)', [event.model, event.ids, JSON.stringify(event.meta)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
