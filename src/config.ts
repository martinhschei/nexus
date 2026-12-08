export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const PLACEHOLDER = /replace-this|replace-with|changeme/i;
export const DB_SECRETS = ['POSTGRES_PASSWORD', 'PLATFORM_DB_PASSWORD', 'POSTGREST_DB_PASSWORD', 'BACKUP_DB_PASSWORD', 'MODELER_DB_PASSWORD'] as const;

// Secure by default: production (the default mode) refuses placeholder and short secrets.
// Each service passes only the secrets it is given, so a service never needs (or sees) the others.
export function checkSecrets(env: NodeJS.ProcessEnv, required: readonly string[] = DB_SECRETS): void {
  for (const name of required) {
    if (!env[name]) throw new ConfigError(`Missing required environment variable: ${name}`);
  }
  const mode = env.PLATFORM_MODE ?? 'production';
  if (mode !== 'production' && mode !== 'development') {
    throw new ConfigError(`PLATFORM_MODE must be "production" or "development" (got "${mode}")`);
  }
  if (mode === 'development') return;
  for (const name of required) {
    const value = env[name] ?? '';
    if (PLACEHOLDER.test(value)) throw new ConfigError(`${name} still has a placeholder value; set a real secret or use PLATFORM_MODE=development`);
    if (value.length < 16) throw new ConfigError(`${name} must be at least 16 characters when PLATFORM_MODE=production`);
  }
  if (required.includes('JWT_SECRET') && (env.JWT_SECRET ?? '').length < 32) throw new ConfigError('JWT_SECRET must be at least 32 characters');
}
