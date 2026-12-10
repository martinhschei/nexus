import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';

type Queryable = pg.ClientBase | pg.Pool;
import { SECRET_NAME } from './outbound.js';

// Secrets are encrypted in the application (AES-256-GCM) before they reach the database, one row per tenant and name.
// They are never exported in the manifest and never returned by the API; only the names can be listed.
export const MAX_SECRET_BYTES = 4096;

export function secretsKey(env: NodeJS.ProcessEnv): Buffer {
  return createHash('sha256').update(env.SECRETS_KEY ? `nexus-secrets:${env.SECRETS_KEY}` : `nexus-secrets:jwt:${env.JWT_SECRET ?? ''}`).digest();
}

export function encryptSecret(key: Buffer, name: string, value: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decryptSecret(key: Buffer, name: string, blob: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8');
}

export const validSecretName = (name: unknown): name is string => typeof name === 'string' && SECRET_NAME.test(name);

export async function setSecret(db: Queryable, key: Buffer, tenantId: string, name: string, value: string): Promise<void> {
  await db.query(
    `INSERT INTO core.secrets (tenant_id, name, ciphertext) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`, [tenantId, name, encryptSecret(key, name, value)]);
}

export async function listSecrets(db: Queryable, tenantId: string): Promise<Array<{ name: string; updated_at: string }>> {
  return (await db.query('SELECT name, updated_at FROM core.secrets WHERE tenant_id = $1 ORDER BY name', [tenantId])).rows as Array<{ name: string; updated_at: string }>;
}

export async function deleteSecret(db: Queryable, tenantId: string, name: string): Promise<boolean> {
  return ((await db.query('DELETE FROM core.secrets WHERE tenant_id = $1 AND name = $2', [tenantId, name])).rowCount ?? 0) > 0;
}

export async function readSecret(db: Queryable, key: Buffer, tenantId: string, name: string): Promise<string | undefined> {
  const row = (await db.query('SELECT ciphertext FROM core.secrets WHERE tenant_id = $1 AND name = $2', [tenantId, name])).rows[0] as { ciphertext: Buffer } | undefined;
  return row ? decryptSecret(key, name, row.ciphertext) : undefined;
}
