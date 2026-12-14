import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';
import { buildPostgresPoolConfig, resolvePostgresTlsConfig } from './postgresConfig.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export { buildPostgresPoolConfig, resolvePostgresTlsConfig };

export const createPool = () => {
  if (!global._postgresPool) {
    const poolConfig = buildPostgresPoolConfig(process.env);
    global._postgresPool = new Pool(poolConfig);

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err.message);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });
