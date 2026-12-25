import fs from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import type { PoolConfig } from 'pg';
import { isManagedContainerRuntime } from '../server/localRuntime.ts';

export type PostgresSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

const VALID_SSL_MODES = new Set<PostgresSslMode>(['disable', 'require', 'verify-ca', 'verify-full']);

function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim();
}

function readPemInput(
  env: NodeJS.ProcessEnv,
  inlineKey: string,
  pathKey: string,
  label: string
): string | undefined {
  const inlineVal = env[inlineKey]?.trim();
  const pathVal = env[pathKey]?.trim();

  if (inlineVal) {
    const pem = normalizePem(inlineVal);
    if (!pem.includes('-----BEGIN ')) {
      throw new Error(
        `Invalid PostgreSQL TLS ${label}: ${inlineKey} does not contain a valid PEM block.`
      );
    }
    return pem;
  }

  if (pathVal) {
    let contents: string;
    try {
      contents = fs.readFileSync(pathVal, 'utf8').trim();
    } catch (err) {
      throw new Error(
        `Failed to read PostgreSQL TLS ${label} from ${pathKey} (${pathVal}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (!contents.includes('-----BEGIN ')) {
      throw new Error(
        `Invalid PostgreSQL TLS ${label}: file at ${pathKey} does not contain a valid PEM block.`
      );
    }
    return contents;
  }

  return undefined;
}

export function isCloudSqlProxySocketPath(host: string | undefined): boolean {
  if (!host) return false;
  const trimmed = host.trim();
  return trimmed.startsWith('/cloudsql/') || trimmed.startsWith('/app/cloudsql/');
}

export function isCloudSqlUnixSocketHost(host: string | undefined): boolean {
  if (!host) return false;
  const trimmed = host.trim();
  return isCloudSqlProxySocketPath(trimmed) || trimmed.startsWith('/var/run/postgresql');
}

export interface ResolvedPostgresTlsConfig {
  mode: PostgresSslMode;
  ssl: false | ConnectionOptions;
  isProduction: boolean;
  unixSocketTransport: boolean;
}

/**
 * Resolves and validates PostgreSQL TLS configuration from environment variables.
 *
 * Production fail-closed rules (`NODE_ENV === 'production'`):
 * - Defaults to `verify-full` for TCP hosts.
 * - Rejects `SQL_SSL_MODE=disable` on TCP hosts (only permitted on Cloud SQL Auth Proxy Unix sockets
 *   when `SQL_ALLOW_UNIX_SOCKET_NO_TLS=true`, or by default in managed Cloud Run runtimes on
 *   `/cloudsql/` or `/app/cloudsql/` sockets where the proxy sidecar terminates mTLS).
 * - Rejects `SQL_SSL_REJECT_UNAUTHORIZED=false` in production.
 * - Requires a valid CA PEM bundle when `SQL_SSL_MODE=verify-ca` or `SQL_SSL_REQUIRE_CA=true`.
 * - Rejects incomplete mutual-TLS config (cert without key or key without cert).
 */
export function resolvePostgresTlsConfig(
  env: NodeJS.ProcessEnv = process.env
): ResolvedPostgresTlsConfig {
  const isProduction = (env.NODE_ENV || 'development').trim().toLowerCase() === 'production';
  const host = env.SQL_HOST?.trim();
  const proxySocketTransport = isCloudSqlProxySocketPath(host);
  const unixSocketTransport = isCloudSqlUnixSocketHost(host);
  const allowUnixSocketNoTls =
    env.SQL_ALLOW_UNIX_SOCKET_NO_TLS === 'true' ||
    (proxySocketTransport && isManagedContainerRuntime(env));

  const rawMode = env.SQL_SSL_MODE?.trim().toLowerCase();
  let mode: PostgresSslMode;

  if (!rawMode) {
    if (isProduction) {
      mode = unixSocketTransport && allowUnixSocketNoTls ? 'disable' : 'verify-full';
    } else {
      mode = 'disable';
    }
  } else if (VALID_SSL_MODES.has(rawMode as PostgresSslMode)) {
    mode = rawMode as PostgresSslMode;
  } else {
    throw new Error(
      `Unsupported SQL_SSL_MODE "${rawMode}". Allowed values: disable, require, verify-ca, verify-full.`
    );
  }

  if (mode === 'disable') {
    if (isProduction && !(unixSocketTransport && allowUnixSocketNoTls)) {
      throw new Error(
        'Production PostgreSQL TLS requirement not met: SQL_SSL_MODE=disable is forbidden over TCP in production. Set SQL_SSL_MODE=verify-full (or use a Cloud SQL Auth Proxy Unix socket with SQL_ALLOW_UNIX_SOCKET_NO_TLS=true).'
      );
    }
    return {
      mode: 'disable',
      ssl: false,
      isProduction,
      unixSocketTransport,
    };
  }

  const rejectUnauthorizedRaw = env.SQL_SSL_REJECT_UNAUTHORIZED?.trim().toLowerCase();
  if (isProduction && rejectUnauthorizedRaw === 'false') {
    throw new Error(
      'Production PostgreSQL TLS requirement not met: SQL_SSL_REJECT_UNAUTHORIZED=false is forbidden in production.'
    );
  }

  const ca = readPemInput(env, 'SQL_SSL_CA', 'SQL_SSL_CA_PATH', 'CA certificate');
  const cert = readPemInput(env, 'SQL_SSL_CERT', 'SQL_SSL_CERT_PATH', 'client certificate');
  const key = readPemInput(env, 'SQL_SSL_KEY', 'SQL_SSL_KEY_PATH', 'client private key');

  if ((cert && !key) || (!cert && key)) {
    throw new Error(
      'Incomplete PostgreSQL mutual-TLS configuration: both client certificate (SQL_SSL_CERT/PATH) and private key (SQL_SSL_KEY/PATH) must be provided together.'
    );
  }

  const requireCaExplicit = env.SQL_SSL_REQUIRE_CA === 'true';
  if ((mode === 'verify-ca' || requireCaExplicit) && !ca) {
    throw new Error(
      `PostgreSQL TLS mode "${mode}" requires a trusted CA certificate bundle via SQL_SSL_CA or SQL_SSL_CA_PATH.`
    );
  }

  const rejectUnauthorized =
    isProduction
      ? true
      : mode === 'verify-full' || mode === 'verify-ca'
        ? true
        : rejectUnauthorizedRaw !== 'false';

  const tlsOptions: ConnectionOptions = {
    rejectUnauthorized,
    minVersion: 'TLSv1.2',
  };

  if (ca) tlsOptions.ca = ca;
  if (cert && key) {
    tlsOptions.cert = cert;
    tlsOptions.key = key;
  }

  const servername = env.SQL_SSL_SERVERNAME?.trim();
  if (servername) {
    tlsOptions.servername = servername;
  }

  // In verify-ca mode, certificate chain is verified against CA while hostname check is skipped per libpq semantics
  if (mode === 'verify-ca') {
    tlsOptions.checkServerIdentity = () => undefined;
  }

  return {
    mode,
    ssl: tlsOptions,
    isProduction,
    unixSocketTransport,
  };
}

export function buildPostgresPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const tls = resolvePostgresTlsConfig(env);
  const rawPort = env.SQL_PORT?.trim();
  let port: number | undefined;

  if (rawPort) {
    const parsedPort = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(`Invalid SQL_PORT "${rawPort}". Must be an integer between 1 and 65535.`);
    }
    port = parsedPort;
  }

  return {
    host: env.SQL_HOST,
    port,
    user: env.SQL_USER,
    password: env.SQL_PASSWORD,
    database: env.SQL_DB_NAME,
    ssl: tls.ssl,
    max: 10,
    connectionTimeoutMillis: 15000,
  };
}
