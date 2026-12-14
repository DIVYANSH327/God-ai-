import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LOCAL_BIND_HOST = '127.0.0.1';
export const DEFAULT_CONTAINER_BIND_HOST = '0.0.0.0';
export const DEFAULT_LISTEN_PORT = 3000;

export type BindHostSource = 'env' | 'managed-container' | 'local-default';

export interface ResolvedBindHost {
  host: string;
  source: BindHostSource;
  isManagedContainer: boolean;
  isPublicExposure: boolean;
}

export interface ResolvedBindConfig extends ResolvedBindHost {
  port: number;
}

const SAFE_HOST_PATTERN = /^[a-zA-Z0-9._:[\]-]{1,253}$/;

/**
 * Detects managed container hosting runtimes (such as Google Cloud Run / AI Studio preview)
 * where container ingress requires binding on 0.0.0.0 rather than container loopback.
 */
export function isManagedContainerRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.K_SERVICE?.trim() ||
      env.K_REVISION?.trim() ||
      env.CLOUD_RUN_JOB?.trim() ||
      env.GOOGLE_CLOUD_WORKSTATIONS?.trim()
  );
}

/**
 * Resolves the HTTP listen host with loopback-first local security:
 * - Explicit HOST env var takes precedence (strictly validated).
 * - Managed container runtimes (e.g., Cloud Run / AI Studio) default to 0.0.0.0.
 * - All local workstation/laptop runs (Windows 10/11, macOS, Linux) default to 127.0.0.1.
 */
export function resolveBindHost(env: NodeJS.ProcessEnv = process.env): ResolvedBindHost {
  const isManagedContainer = isManagedContainerRuntime(env);
  const rawHost = env.HOST?.trim();

  if (rawHost) {
    if (!SAFE_HOST_PATTERN.test(rawHost) || rawHost.includes('://')) {
      throw new Error(
        `Invalid HOST environment value "${rawHost}". Expected a valid IP address or hostname (e.g., 127.0.0.1).`
      );
    }
    return {
      host: rawHost,
      source: 'env',
      isManagedContainer,
      isPublicExposure: isWildcardBindHost(rawHost),
    };
  }

  if (isManagedContainer) {
    return {
      host: DEFAULT_CONTAINER_BIND_HOST,
      source: 'managed-container',
      isManagedContainer: true,
      isPublicExposure: true,
    };
  }

  return {
    host: DEFAULT_LOCAL_BIND_HOST,
    source: 'local-default',
    isManagedContainer: false,
    isPublicExposure: false,
  };
}

export function isWildcardBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '[::]';
}

/**
 * Validates and resolves the HTTP listen port (1-65535, default 3000).
 */
export function resolveListenPort(env: NodeJS.ProcessEnv = process.env): number {
  const rawPort = env.PORT?.trim();
  if (!rawPort) {
    return DEFAULT_LISTEN_PORT;
  }
  if (!/^\d{1,5}$/.test(rawPort)) {
    throw new Error(
      `Invalid PORT environment value "${rawPort}". Expected an integer between 1 and 65535.`
    );
  }
  const parsed = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid PORT environment value "${rawPort}". Expected an integer between 1 and 65535.`
    );
  }
  return parsed;
}

export function resolveBindConfig(env: NodeJS.ProcessEnv = process.env): ResolvedBindConfig {
  return {
    ...resolveBindHost(env),
    port: resolveListenPort(env),
  };
}

export interface ResolveArtexDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

/**
 * Resolves the external ARTEX installation directory (read-only path resolution):
 * - Explicit GOD_ARTEX_DIR overrides the platform default.
 * - Windows default: %LOCALAPPDATA%\GOD-X\services\artex
 * - POSIX default: $XDG_DATA_HOME/godx/services/artex or ~/.local/share/godx/services/artex
 */
export function resolveDefaultArtexDir(options?: ResolveArtexDirOptions): string {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const configured = env.GOD_ARTEX_DIR?.trim();
  if (configured) {
    return pathMod.normalize(configured);
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.win32.join(localAppData, 'GOD-X', 'services', 'artex');
    }
    const userProfile = env.USERPROFILE?.trim() || options?.homeDir || os.homedir();
    return path.win32.join(userProfile, 'AppData', 'Local', 'GOD-X', 'services', 'artex');
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) {
    return path.posix.join(xdgDataHome, 'godx', 'services', 'artex');
  }

  const home = env.HOME?.trim() || options?.homeDir || os.homedir();
  return path.posix.join(home, '.local', 'share', 'godx', 'services', 'artex');
}

export interface CloseableHttpServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
}

export interface SignalTarget {
  on(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  off?(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  removeListener?(event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export interface GracefulShutdownOptions {
  onShutdown?: () => Promise<void> | void;
  timeoutMs?: number;
  signals?: NodeJS.Signals[];
  signalTarget?: SignalTarget;
  onExit?: (code: number) => void;
  logger?: Pick<Console, 'log' | 'error'>;
}

export interface GracefulShutdownHandle {
  shutdown: (signal: string) => Promise<number>;
  detach: () => void;
  isShuttingDown: () => boolean;
}

/**
 * Registers idempotent SIGINT (Ctrl+C) and SIGTERM handlers that drain HTTP connections,
 * run optional async cleanup (e.g. closing Vite dev server), and exit cleanly.
 */
export function registerGracefulShutdown(
  server: CloseableHttpServer,
  options?: GracefulShutdownOptions
): GracefulShutdownHandle {
  const signals: NodeJS.Signals[] = options?.signals ?? ['SIGINT', 'SIGTERM'];
  const timeoutMs = options?.timeoutMs ?? 5000;
  const signalTarget: SignalTarget = options?.signalTarget ?? process;
  const onExit = options?.onExit ?? ((code: number) => process.exit(code));
  const logger = options?.logger ?? console;

  let activePromise: Promise<number> | null = null;
  const listeners = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();

  const shutdown = (signal: string): Promise<number> => {
    if (activePromise) {
      return activePromise;
    }

    activePromise = new Promise<number>((resolve) => {
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        detach();
        onExit(code);
        resolve(code);
      };

      const forceTimer = setTimeout(() => {
        logger.error(
          `[GOD-X] Graceful shutdown timed out after ${timeoutMs}ms on ${signal}; forcing exit.`
        );
        finish(1);
      }, timeoutMs);
      forceTimer.unref?.();

      logger.log(`[GOD-X] Received ${signal}. Shutting down gracefully...`);

      const closeHttpServer = (): Promise<void> =>
        new Promise<void>((res, rej) => {
          try {
            server.close((err?: Error) => {
              if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                rej(err);
                return;
              }
              res();
            });
            server.closeIdleConnections?.();
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ERR_SERVER_NOT_RUNNING') {
              res();
              return;
            }
            rej(err);
          }
        });

      Promise.resolve()
        .then(() => closeHttpServer())
        .then(() => options?.onShutdown?.())
        .then(() => {
          logger.log('[GOD-X] Shutdown complete.');
          finish(0);
        })
        .catch((err) => {
          logger.error(
            '[GOD-X] Error during graceful shutdown:',
            err instanceof Error ? err.message : String(err)
          );
          finish(1);
        });
    });

    return activePromise;
  };

  const detach = () => {
    for (const [sig, fn] of listeners.entries()) {
      if (typeof signalTarget.off === 'function') {
        signalTarget.off(sig, fn);
      } else if (typeof signalTarget.removeListener === 'function') {
        signalTarget.removeListener(sig, fn);
      }
    }
    listeners.clear();
  };

  for (const sig of signals) {
    const listener = (received: NodeJS.Signals) => {
      void shutdown(received);
    };
    listeners.set(sig, listener);
    signalTarget.on(sig, listener);
  }

  return {
    shutdown,
    detach,
    isShuttingDown: () => activePromise !== null,
  };
}
