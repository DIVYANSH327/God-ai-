import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_CONTAINER_BIND_HOST,
  DEFAULT_LISTEN_PORT,
  DEFAULT_LOCAL_BIND_HOST,
  isManagedContainerRuntime,
  registerGracefulShutdown,
  resolveBindConfig,
  resolveBindHost,
  resolveDefaultArtexDir,
  resolveListenPort,
  type CloseableHttpServer,
} from './localRuntime';

test('resolveBindHost defaults to 127.0.0.1 for local workstation execution', () => {
  const result = resolveBindHost({});
  assert.equal(result.host, DEFAULT_LOCAL_BIND_HOST);
  assert.equal(result.source, 'local-default');
  assert.equal(result.isManagedContainer, false);
  assert.equal(result.isPublicExposure, false);
});

test('resolveBindHost preserves 0.0.0.0 inside managed Cloud Run container runtimes', () => {
  const result = resolveBindHost({ K_SERVICE: 'ais-dev-preview' });
  assert.equal(isManagedContainerRuntime({ K_SERVICE: 'ais-dev-preview' }), true);
  assert.equal(result.host, DEFAULT_CONTAINER_BIND_HOST);
  assert.equal(result.source, 'managed-container');
  assert.equal(result.isManagedContainer, true);
  assert.equal(result.isPublicExposure, true);
});

test('resolveBindHost honors explicit HOST override and flags public exposure accurately', () => {
  const loopbackOverride = resolveBindHost({ HOST: '127.0.0.1', K_SERVICE: 'cloud-run' });
  assert.equal(loopbackOverride.host, '127.0.0.1');
  assert.equal(loopbackOverride.source, 'env');
  assert.equal(loopbackOverride.isPublicExposure, false);

  const publicOverride = resolveBindHost({ HOST: '0.0.0.0' });
  assert.equal(publicOverride.host, '0.0.0.0');
  assert.equal(publicOverride.source, 'env');
  assert.equal(publicOverride.isManagedContainer, false);
  assert.equal(publicOverride.isPublicExposure, true);
});

test('resolveBindHost rejects malformed or unsafe HOST values', () => {
  assert.throws(() => resolveBindHost({ HOST: 'http://127.0.0.1' }), /Invalid HOST/);
  assert.throws(() => resolveBindHost({ HOST: '127.0.0.1; rm -rf /' }), /Invalid HOST/);
});

test('resolveListenPort validates numeric bounds and defaults to 3000', () => {
  assert.equal(resolveListenPort({}), DEFAULT_LISTEN_PORT);
  assert.equal(resolveListenPort({ PORT: '8080' }), 8080);
  assert.throws(() => resolveListenPort({ PORT: '0' }), /Invalid PORT/);
  assert.throws(() => resolveListenPort({ PORT: '70000' }), /Invalid PORT/);
  assert.throws(() => resolveListenPort({ PORT: '3000abc' }), /Invalid PORT/);
});

test('resolveBindConfig combines host and port cleanly', () => {
  const config = resolveBindConfig({ PORT: '3100' });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3100);
  assert.equal(config.isPublicExposure, false);
});

test('resolveDefaultArtexDir uses %LOCALAPPDATA%\\GOD-X\\services\\artex on Windows', () => {
  const dir = resolveDefaultArtexDir({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Operator\\AppData\\Local' },
  });
  assert.equal(dir, 'C:\\Users\\Operator\\AppData\\Local\\GOD-X\\services\\artex');
});

test('resolveDefaultArtexDir falls back to USERPROFILE on Windows when LOCALAPPDATA is unset', () => {
  const dir = resolveDefaultArtexDir({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\Operator' },
  });
  assert.equal(dir, 'C:\\Users\\Operator\\AppData\\Local\\GOD-X\\services\\artex');
});

test('resolveDefaultArtexDir respects explicit GOD_ARTEX_DIR override', () => {
  const winOverride = resolveDefaultArtexDir({
    platform: 'win32',
    env: {
      LOCALAPPDATA: 'C:\\Users\\Operator\\AppData\\Local',
      GOD_ARTEX_DIR: 'D:\\Security\\ARTEX',
    },
  });
  assert.equal(winOverride, 'D:\\Security\\ARTEX');

  const posixDefault = resolveDefaultArtexDir({
    platform: 'linux',
    env: { HOME: '/home/operator' },
  });
  assert.equal(posixDefault, '/home/operator/.local/share/godx/services/artex');
});

test('registerGracefulShutdown handles SIGINT (Ctrl+C) cleanly and idempotently', async () => {
  const emitter = new EventEmitter();
  let serverCloseCalls = 0;
  let idleCloseCalls = 0;
  let cleanupCalls = 0;
  const exitCodes: number[] = [];

  const mockServer: CloseableHttpServer = {
    close(cb) {
      serverCloseCalls += 1;
      setTimeout(() => cb?.(), 10);
    },
    closeIdleConnections() {
      idleCloseCalls += 1;
    },
  };

  const handle = registerGracefulShutdown(mockServer, {
    signalTarget: emitter as unknown as NodeJS.Process,
    timeoutMs: 1000,
    logger: { log: () => {}, error: () => {} },
    onShutdown: async () => {
      cleanupCalls += 1;
    },
    onExit: (code) => {
      exitCodes.push(code);
    },
  });

  assert.equal(handle.isShuttingDown(), false);

  // Trigger two concurrent shutdown signals (simulating repeated Ctrl+C presses)
  const first = handle.shutdown('SIGINT');
  const second = handle.shutdown('SIGINT');
  assert.equal(handle.isShuttingDown(), true);

  const [code1, code2] = await Promise.all([first, second]);
  assert.equal(code1, 0);
  assert.equal(code2, 0);
  assert.equal(serverCloseCalls, 1);
  assert.equal(idleCloseCalls, 1);
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(emitter.listenerCount('SIGINT'), 0);
  assert.equal(emitter.listenerCount('SIGTERM'), 0);
});

test('registerGracefulShutdown responds to emitted SIGTERM and tolerates already-closed server', async () => {
  const emitter = new EventEmitter();
  const exitCodes: number[] = [];

  const alreadyClosedServer: CloseableHttpServer = {
    close(cb) {
      const err = Object.assign(new Error('Server is not running'), {
        code: 'ERR_SERVER_NOT_RUNNING',
      });
      cb?.(err);
    },
  };

  registerGracefulShutdown(alreadyClosedServer, {
    signalTarget: emitter as unknown as NodeJS.Process,
    timeoutMs: 1000,
    logger: { log: () => {}, error: () => {} },
    onExit: (code) => {
      exitCodes.push(code);
    },
  });

  emitter.emit('SIGTERM', 'SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(exitCodes, [0]);
});
