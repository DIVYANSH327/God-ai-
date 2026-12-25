import { execFileSync } from 'node:child_process';
import { Client } from 'pg';

const env = process.env;
if (env.NODE_ENV !== 'test' || env.SQL_HOST !== '127.0.0.1' ||
    env.SQL_DB_NAME !== 'godx_test' || env.SQL_USER !== 'godx_test' ||
    !env.SQL_PASSWORD || !/^\d{1,5}$/.test(env.SQL_PORT ?? '') ||
    Number(env.SQL_PORT) < 1 || Number(env.SQL_PORT) > 65535) {
  throw new Error('Requires NODE_ENV=test, loopback, godx_test database and user, explicit port and password.');
}
const ddl = execFileSync(process.execPath, [
  'node_modules/drizzle-kit/bin.cjs', 'export', '--dialect', 'postgresql',
  '--schema', './src/db/schema.ts',
], { encoding: 'utf8' });
if (!ddl.includes('CREATE TABLE "dc_audit_events"')) throw new Error('Schema export failed.');
const client = new Client({
  host: env.SQL_HOST, port: Number(env.SQL_PORT), user: env.SQL_USER,
  database: env.SQL_DB_NAME, password: env.SQL_PASSWORD, ssl: false,
  connectionTimeoutMillis: 5000,
});
await client.connect();
try {
  await client.query('BEGIN');
  const { rowCount } = await client.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' LIMIT 1");
  if (rowCount) throw new Error('Use an empty godx_test database. Existing tables will not be overwritten.');
  await client.query('SET LOCAL search_path TO public');
  await client.query(ddl);
  await client.query('COMMIT');
} finally {
  await client.end();
}
