import pg from 'pg';

export const DATABASE = process.env.DB_NAME ?? 'nexus';

export function connectionConfig(user: string, password: string, database = DATABASE): pg.ClientConfig {
  return {
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user,
    password,
    database
  };
}

export async function withClient<T>(config: pg.ClientConfig, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(config);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
