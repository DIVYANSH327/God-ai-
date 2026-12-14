import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface ServerRuntimeState {
  pid: number;
  host: string;
  port: number;
  url: string;
  startedAt: string;
  logFile: string;
  mode: 'foreground' | 'detached';
  browserOpened: boolean;
}

export interface HealthProbePayload {
  ok?: boolean;
  status?: string;
  name?: string;
  version?: string;
  uptimeSeconds?: number;
  bindHost?: string;
  port?: number;
  geminiConfigured?: boolean;
  modules?: Record<string, boolean | string>;
}

export interface HealthProbeResult {
  healthy: boolean;
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number;
  payload?: HealthProbePayload;
  error?: string;
}

export interface ResolveRuntimeDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

/**
 * Resolves the local GOD-X runtime metadata & logs directory:
 * - Honors GOD_RUNTIME_DIR override (used for custom installs and isolated tests).
 * - Windows default: %LOCALAPPDATA%\GOD-X\runtime
 * - POSIX default: $XDG_STATE_HOME/godx/runtime or ~/.local/share/godx/runtime
 */
export function resolveRuntimeDir(options?: ResolveRuntimeDirOptions): string {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const configured = env.GOD_RUNTIME_DIR?.trim();
  if (configured) {
    return pathMod.normalize(configured);
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.win32.join(localAppData, 'GOD-X', 'runtime');
    }
    const profile = env.USERPROFILE?.trim() || options?.homeDir || os.homedir();
    return path.win32.join(profile, 'AppData', 'Local', 'GOD-X', 'runtime');
  }

  const xdgState = env.XDG_STATE_HOME?.trim();
  if (xdgState) {
    return path.posix.join(xdgState, 'godx', 'runtime');
  }
  const home = env.HOME?.trim() || options?.homeDir || os.homedir();
  return path.posix.join(home, '.local', 'share', 'godx', 'runtime');
}

export function ensureRuntimeDir(runtimeDir: string): void {
  fs.mkdirSync(runtimeDir, { recursive: true });
}

export function getStateFilePath(runtimeDir: string): string {
  return path.join(runtimeDir, 'server-state.json');
}

export function getLogFilePath(runtimeDir: string): string {
  return path.join(runtimeDir, 'godx-server.log');
}

export function readServerState(runtimeDir: string): ServerRuntimeState | null {
  const filePath = getStateFilePath(runtimeDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ServerRuntimeState>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number' &&
      typeof parsed.url === 'string'
    ) {
      return {
        pid: parsed.pid,
        host: parsed.host,
        port: parsed.port,
        url: parsed.url,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date().toISOString(),
        logFile: typeof parsed.logFile === 'string' ? parsed.logFile : getLogFilePath(runtimeDir),
        mode: parsed.mode === 'detached' ? 'detached' : 'foreground',
        browserOpened: Boolean(parsed.browserOpened),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeServerState(runtimeDir: string, state: ServerRuntimeState): void {
  ensureRuntimeDir(runtimeDir);
  const filePath = getStateFilePath(runtimeDir);
  fs.writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function clearServerState(runtimeDir: string): void {
  const filePath = getStateFilePath(runtimeDir);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function isTcpPortOpen(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const socket = net.createConnection({ host: connectHost, port });
    let settled = false;

    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

interface DirectJsonResponse {
  statusCode: number;
  bodyText: string;
}

/**
 * Performs a direct node:http/https request bypassing HTTP_PROXY / NODE_USE_ENV_PROXY
 * and pinning IPv4 for 127.0.0.1 so local health probes report exact OS socket errors
 * (e.g., ECONNREFUSED, ETIMEDOUT) instead of opaque undici `fetch failed` errors.
 */
function requestDirectJson(targetUrl: string, timeoutMs: number): Promise<DirectJsonResponse> {
  return new Promise<DirectJsonResponse>((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const isIpv4Loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;

    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      {
        hostname: parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        family: isIpv4Loopback ? 4 : undefined,
        headers: {
          Accept: 'application/json',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err) => finishError(err));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`HTTP probe timed out after ${timeoutMs}ms (${parsed.hostname}:${port})`));
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ? `${err.code}: ` : '';
      finishError(new Error(`${code}${err.message || 'Connection failed'}`));
    });
    req.end();
  });
}

export async function probeGodxHealth(
  baseUrl: string,
  timeoutMs = 2500
): Promise<HealthProbeResult> {
  const start = Date.now();
  const healthUrl = `${baseUrl.replace(/\/$/, '')}/api/health`;

  try {
    const response = await requestDirectJson(healthUrl, timeoutMs);
    const latencyMs = Date.now() - start;
    let payload: HealthProbePayload | undefined;
    try {
      payload = JSON.parse(response.bodyText) as HealthProbePayload;
    } catch {
      payload = undefined;
    }

    const isGodxReady =
      response.statusCode >= 200 &&
      response.statusCode < 300 &&
      payload?.ok === true &&
      payload?.name === 'GOD-X' &&
      payload?.status === 'ready';

    return {
      healthy: isGodxReady,
      reachable: true,
      statusCode: response.statusCode,
      latencyMs,
      payload,
      error: isGodxReady ? undefined : `Unexpected health response (HTTP ${response.statusCode})`,
    };
  } catch (err) {
    return {
      healthy: false,
      reachable: false,
      statusCode: null,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function probeGodxSystemInfo(
  baseUrl: string,
  timeoutMs = 2500
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const infoUrl = `${baseUrl.replace(/\/$/, '')}/api/system/info`;

  try {
    const response = await requestDirectJson(infoUrl, timeoutMs);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return { ok: false, error: `HTTP ${response.statusCode}` };
    }
    const data = JSON.parse(response.bodyText) as Record<string, unknown>;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type PortOccupancyStatus =
  | { kind: 'free' }
  | { kind: 'godx-running'; health: HealthProbeResult; managedPid?: number }
  | { kind: 'port-conflict'; detail: string };

export async function detectPortOccupancy(
  host: string,
  port: number,
  state: ServerRuntimeState | null
): Promise<PortOccupancyStatus> {
  const open = await isTcpPortOpen(host, port);
  if (!open) {
    return { kind: 'free' };
  }

  const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const baseUrl = `http://${probeHost}:${port}`;
  const health = await probeGodxHealth(baseUrl, 2000);
  if (health.healthy) {
    const managedPid =
      state && state.port === port && isProcessAlive(state.pid) ? state.pid : undefined;
    return { kind: 'godx-running', health, managedPid };
  }

  return {
    kind: 'port-conflict',
    detail: `Port ${port} on ${probeHost} is already in use by another process (not a healthy GOD-X server).`,
  };
}
