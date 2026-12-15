import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildBrowserOpenCommand,
  openDashboardInBrowser,
  validateSafeLocalBrowserUrl,
} from './browser.ts';
import {
  buildNpmCommand,
  evaluateRuntimeCompatibility,
  probeNpmVersion,
  resolveNpmCandidates,
  verifyHealthRouteDefined,
} from './checks.ts';
import { executeCli, parseCliArgs } from './commands.ts';
import { redactSecrets } from './redact.ts';
import { resolveRuntimeDir } from './runtimeState.ts';
import {
  buildChildServerEnv,
  buildServerSpawnSpec,
  DEFAULT_HEALTH_TIMEOUT_MS,
  readRedactedLogTail,
  resolveHealthTimeoutMs,
  startGodxServer,
  stopGodxServer,
} from './serverControl.ts';
import { formatElapsed, renderProgressBar, StepRunner } from './ui.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function createBufferWriter() {
  let buffer = '';
  return {
    writer: {
      isTTY: false,
      write(chunk: string) {
        buffer += chunk;
      },
    },
    getOutput: () => buffer,
  };
}

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate ephemeral port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('redactSecrets strips API keys, bearer tokens, passwords, and PEM keys', () => {
  const sample = [
    'GEMINI_API_KEY="AIzaSyD1234567890abcdefghijkLMNOPQ"',
    'SQL_PASSWORD=SuperSecretPass123!',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
    'OPENAI_API_KEY=sk-proj-1234567890abcdef123456',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
  ].join('\n');

  const redacted = redactSecrets(sample);
  assert.equal(redacted.includes('AIzaSyD1234567890'), false);
  assert.equal(redacted.includes('SuperSecretPass123!'), false);
  assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiI'), false);
  assert.equal(redacted.includes('sk-proj-1234567890'), false);
  assert.equal(redacted.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'), false);
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(redacted.includes('[REDACTED_PRIVATE_KEY]'));
});

test('browser launcher builds safe OS commands for Windows 10/11, macOS, and Linux and rejects unsafe URLs', async () => {
  const winCmd = buildBrowserOpenCommand('http://127.0.0.1:3000', 'win32');
  assert.equal(winCmd.command, 'cmd.exe');
  assert.deepEqual(winCmd.args, ['/c', 'start', '', 'http://127.0.0.1:3000']);

  const macCmd = buildBrowserOpenCommand('http://127.0.0.1:3000', 'darwin');
  assert.equal(macCmd.command, 'open');
  assert.deepEqual(macCmd.args, ['http://127.0.0.1:3000']);

  const linuxCmd = buildBrowserOpenCommand('http://127.0.0.1:3000', 'linux');
  assert.equal(linuxCmd.command, 'xdg-open');
  assert.deepEqual(linuxCmd.args, ['http://127.0.0.1:3000']);

  assert.equal(validateSafeLocalBrowserUrl('http://localhost:3000/'), 'http://localhost:3000');
  assert.throws(() => validateSafeLocalBrowserUrl('http://127.0.0.1:3000 & calc.exe'));
  assert.throws(() => validateSafeLocalBrowserUrl('file:///C:/Windows/System32/cmd.exe'));
  assert.throws(() => validateSafeLocalBrowserUrl('https://evil.example.com'));

  const skipped = await openDashboardInBrowser('http://127.0.0.1:3000', { noBrowser: true });
  assert.equal(skipped.opened, false);
  assert.ok(skipped.skippedReason?.includes('--no-browser'));
});

test('Windows npm detection resolves PATH-ordered npm.cmd and sibling npm-cli.js safely without shell injection', () => {
  const existing = new Set([
    'C:\\Users\\user\\AppData\\Roaming\\npm\\npm.cmd',
    'C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js',
    'C:\\Program Files\\nodejs\\npm.cmd',
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
  ]);
  const winEnv: NodeJS.ProcessEnv = {
    Path: '"C:\\Users\\user\\AppData\\Roaming\\npm";"C:\\Program Files\\nodejs"',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  };

  const candidates = resolveNpmCandidates(['--version'], {
    platform: 'win32',
    env: winEnv,
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    existsSync: (p) => existing.has(p),
  });

  assert.equal(candidates[0].command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(candidates[0].args, [
    'C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js',
    '--version',
  ]);
  assert.equal(candidates[1].command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(candidates[1].args, [
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    '--version',
  ]);

  let invokedShellOption: unknown = null;
  const probe = probeNpmVersion(PROJECT_ROOT, {
    platform: 'win32',
    env: winEnv,
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    existsSync: (p) => existing.has(p),
    spawnSyncFn: ((command: string, args: readonly string[], opts?: { shell?: unknown }) => {
      invokedShellOption = opts?.shell;
      assert.equal(command, 'C:\\Program Files\\nodejs\\node.exe');
      assert.equal(args[0], 'C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js');
      assert.equal(args[1], '--version');
      return { status: 0, stdout: '11.3.0\r\n', stderr: '' } as ReturnType<typeof spawnSync>;
    }) as unknown as typeof spawnSync,
  });

  assert.equal(invokedShellOption, false);
  assert.equal(probe.available, true);
  assert.equal(probe.version, '11.3.0');
  assert.equal(probe.command, 'npm');
});

test('Windows npm detection falls back safely to ComSpec /d /c npm.cmd for shim installs and reports missing npm accurately', () => {
  const shimOnly = new Set(['C:\\Users\\user\\scoop\\shims\\npm.cmd']);
  const winEnv: NodeJS.ProcessEnv = {
    PATH: 'C:\\Users\\user\\scoop\\shims',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  };

  const shimProbe = probeNpmVersion(PROJECT_ROOT, {
    platform: 'win32',
    env: winEnv,
    execPath: 'C:\\CustomNode\\node.exe',
    existsSync: (p) => shimOnly.has(p),
    spawnSyncFn: ((command: string, args: readonly string[], opts?: { shell?: unknown }) => {
      assert.equal(opts?.shell, false);
      assert.equal(command, 'C:\\Windows\\System32\\cmd.exe');
      assert.deepEqual(args, ['/d', '/c', 'npm.cmd', '--version']);
      return { status: 0, stdout: '11.3.0\n', stderr: '' } as ReturnType<typeof spawnSync>;
    }) as unknown as typeof spawnSync,
  });
  assert.equal(shimProbe.available, true);
  assert.equal(shimProbe.version, '11.3.0');

  // Missing npm on Windows -> available: false
  const missingProbe = probeNpmVersion(PROJECT_ROOT, {
    platform: 'win32',
    env: { PATH: 'C:\\EmptyDir', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    execPath: 'C:\\NoNpmNode\\node.exe',
    existsSync: () => false,
    spawnSyncFn: (() => ({
      status: 1,
      stdout: '',
      stderr: "'npm.cmd' is not recognized as an internal or external command",
    })) as unknown as typeof spawnSync,
  });
  assert.equal(missingProbe.available, false);
  assert.equal(missingProbe.command, 'npm');

  // Preserve Linux / macOS direct `npm` invocation
  const linuxCmd = buildNpmCommand(['--version'], 'linux', {
    env: { PATH: '/usr/local/bin:/usr/bin' },
    existsSync: () => false,
  });
  assert.equal(linuxCmd.command, 'npm');
  assert.deepEqual(linuxCmd.args, ['--version']);
});

test('CLI argument parser handles flags, values, and rejects unknown options', () => {
  const startArgs = parseCliArgs(['start', '--port', '3050', '--host=127.0.0.1', '--no-browser', '--detach']);
  assert.equal(startArgs.error, undefined);
  assert.equal(startArgs.command, 'start');
  assert.equal(startArgs.flags.port, 3050);
  assert.equal(startArgs.flags.host, '127.0.0.1');
  assert.equal(startArgs.flags.noBrowser, true);
  assert.equal(startArgs.flags.detach, true);

  const badPort = parseCliArgs(['start', '--port', '99999']);
  assert.ok(badPort.error?.includes('out of range'));

  const unknownFlag = parseCliArgs(['status', '--bogus']);
  assert.ok(unknownFlag.error?.includes('Unknown flag'));

  const defaultMenu = parseCliArgs([]);
  assert.equal(defaultMenu.command, 'menu');
});

test('StepRunner tracks real measurable progress and elapsed time accurately', async () => {
  const { writer, getOutput } = createBufferWriter();
  const runner = new StepRunner(3, writer, { isTTY: false, useColor: false, useUnicode: false });

  await runner.runStep('Step One', () => ({ value: 1, detail: 'verified' }));
  assert.equal(runner.getCompletedSteps(), 1);
  assert.equal(renderProgressBar(1, 3, 12, false), '[####--------]  33% (1/3)');

  await runner.runStep('Step Two', () => ({ value: 2 }));
  assert.equal(runner.getCompletedSteps(), 2);

  await assert.rejects(
    () =>
      runner.runStep('Step Three', () => {
        throw new Error('real failure');
      }),
    /real failure/
  );
  assert.equal(runner.getCompletedSteps(), 2);

  const output = getOutput();
  assert.ok(output.includes('[OK] Step One'));
  assert.ok(output.includes('[FAIL] Step Three'));
  assert.equal(formatElapsed(50), '50ms');
  assert.equal(formatElapsed(1500), '1.5s');
});

test('resolveRuntimeDir uses %LOCALAPPDATA%\\GOD-X\\runtime on Windows and honors GOD_RUNTIME_DIR', () => {
  const winDefault = resolveRuntimeDir({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Operator\\AppData\\Local' },
  });
  assert.equal(winDefault, 'C:\\Users\\Operator\\AppData\\Local\\GOD-X\\runtime');

  const override = resolveRuntimeDir({
    platform: 'win32',
    env: { GOD_RUNTIME_DIR: 'D:\\Temp\\godx-rt' },
  });
  assert.equal(override, 'D:\\Temp\\godx-rt');
});

test('godx help, version, modules, doctor, status, and unknown commands execute accurately', async () => {
  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-meta-'));
  const unusedPort = await getFreeLoopbackPort();
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GOD_RUNTIME_DIR: tmpRuntime,
    PORT: String(unusedPort),
    HOST: '127.0.0.1',
    NO_COLOR: '1',
  };

  try {
    // help
    const helpOut = createBufferWriter();
    assert.equal(await executeCli(['help'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: helpOut.writer }), 0);
    assert.ok(helpOut.getOutput().includes('godx start'));
    assert.ok(helpOut.getOutput().includes('godx doctor'));

    // version --json
    const verOut = createBufferWriter();
    assert.equal(
      await executeCli(['version', '--json'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: verOut.writer }),
      0
    );
    const verJson = JSON.parse(verOut.getOutput()) as { name: string; version: string; node: string };
    assert.equal(verJson.name, 'god-x');
    assert.equal(verJson.node, process.versions.node);

    // modules --json
    const modOut = createBufferWriter();
    assert.equal(
      await executeCli(['modules', '--json'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: modOut.writer }),
      0
    );
    const modJson = JSON.parse(modOut.getOutput()) as {
      modules: Array<{ id: string; implemented: boolean; runtimeMode: string }>;
    };
    const byId = new Map(modJson.modules.map((m) => [m.id, m]));
    for (const required of [
      'god-core',
      'godx-llm',
      'knowledge-retrieval',
      'training-lab',
      'evaluation-lab',
      'cyber-agent',
      'sentinel',
      'quantum-shield',
      'visionbench',
      'digital-core',
    ]) {
      const mod = byId.get(required);
      assert.ok(mod, `Expected module ${required} to be reported`);
      assert.equal(mod.implemented, true, `Expected module ${required} to be verified on disk`);
    }
    assert.equal(byId.get('training-lab')?.runtimeMode, 'export-only');

    // doctor --json
    const docOut = createBufferWriter();
    const docCode = await executeCli(['doctor', '--json'], {
      projectRoot: PROJECT_ROOT,
      env: baseEnv,
      writer: docOut.writer,
    });
    assert.equal(docCode, 0);
    const docJson = JSON.parse(docOut.getOutput()) as { ok: boolean; checks: Array<{ name: string }> };
    assert.equal(docJson.ok, true);
    assert.ok(docJson.checks.some((c) => c.name.includes('ARTEX External Path')));

    // status (stopped)
    const statusOut = createBufferWriter();
    assert.equal(
      await executeCli(['status', '--json'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: statusOut.writer }),
      0
    );
    const statusJson = JSON.parse(statusOut.getOutput()) as { running: boolean; healthy: boolean };
    assert.equal(statusJson.running, false);
    assert.equal(statusJson.healthy, false);

    // health (stopped -> exit 1)
    const healthOut = createBufferWriter();
    assert.equal(
      await executeCli(['health'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: healthOut.writer }),
      1
    );

    // unknown command -> exit 1
    const badOut = createBufferWriter();
    assert.equal(
      await executeCli(['nonexistent-cmd'], { projectRoot: PROJECT_ROOT, env: baseEnv, writer: badOut.writer }),
      1
    );
    assert.ok(badOut.getOutput().includes('Unknown command'));
  } finally {
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('godx start detects port conflicts safely, never reports READY, and preserves the conflicting listener', async () => {
  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-conflict-'));
  const conflictPort = await getFreeLoopbackPort();

  // Start a dummy non-GOD-X HTTP server on the target port
  const dummyServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('other-local-service');
  });
  await new Promise<void>((resolve) => dummyServer.listen(conflictPort, '127.0.0.1', () => resolve()));

  try {
    const out = createBufferWriter();
    let browserOpened = false;
    const result = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port: conflictPort,
      detach: true,
      env: { ...process.env, GOD_RUNTIME_DIR: tmpRuntime, NO_COLOR: '1' },
      writer: out.writer,
      openBrowserFn: async () => {
        browserOpened = true;
        return { opened: true };
      },
    });

    assert.equal(result.exitCode, 1);
    assert.equal(browserOpened, false);
    assert.equal(out.getOutput().includes('GOD-X IS READY'), false);
    assert.ok(out.getOutput().includes('already in use'));

    // Verify the non-GOD-X server is still alive and untouched
    const resp = await fetch(`http://127.0.0.1:${conflictPort}/`);
    assert.equal(await resp.text(), 'other-local-service');
  } finally {
    await new Promise<void>((resolve) => dummyServer.close(() => resolve()));
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('godx start -> health -> duplicate start protection -> logs -> stop lifecycle works end-to-end', async () => {
  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-e2e-'));
  const port = await getFreeLoopbackPort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GOD_RUNTIME_DIR: tmpRuntime,
    NO_COLOR: '1',
    NODE_ENV: 'development',
  };

  let browserLaunchCalls = 0;
  let launchedUrl = '';

  try {
    // 1. Start GOD-X in detached mode on an ephemeral 127.0.0.1 port
    const startOut = createBufferWriter();
    const startRes = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port,
      detach: true,
      env,
      writer: startOut.writer,
      openBrowserFn: async (url) => {
        browserLaunchCalls += 1;
        launchedUrl = url;
        return { opened: true, command: 'mock', args: [url] };
      },
    });

    assert.equal(startRes.exitCode, 0, `Expected start exit 0, output:\n${startOut.getOutput()}`);
    assert.equal(startRes.url, `http://127.0.0.1:${port}`);
    assert.equal(startRes.health?.healthy, true);
    assert.equal(browserLaunchCalls, 1);
    assert.equal(launchedUrl, `http://127.0.0.1:${port}`);
    assert.ok(startOut.getOutput().includes('GOD-X IS READY.'));

    // 2. Verify live `godx health --json` and `godx status --json`
    const healthOut = createBufferWriter();
    assert.equal(
      await executeCli(['health', '--json'], { projectRoot: PROJECT_ROOT, env, writer: healthOut.writer }),
      0
    );
    const healthJson = JSON.parse(healthOut.getOutput()) as {
      healthy: boolean;
      payload: { ok: boolean; name: string; bindHost: string; port: number };
    };
    assert.equal(healthJson.healthy, true);
    assert.equal(healthJson.payload.ok, true);
    assert.equal(healthJson.payload.name, 'GOD-X');
    assert.equal(healthJson.payload.bindHost, '127.0.0.1');
    assert.equal(healthJson.payload.port, port);

    const statusOut = createBufferWriter();
    assert.equal(
      await executeCli(['status', '--json'], { projectRoot: PROJECT_ROOT, env, writer: statusOut.writer }),
      0
    );
    const statusJson = JSON.parse(statusOut.getOutput()) as { running: boolean; healthy: boolean; managedPid: number };
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.healthy, true);
    assert.equal(statusJson.managedPid, startRes.pid);

    // 3. Re-running `godx start` while already running must NOT open a second browser tab
    const secondOut = createBufferWriter();
    const secondRes = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port,
      detach: true,
      env,
      writer: secondOut.writer,
      openBrowserFn: async () => {
        browserLaunchCalls += 1;
        return { opened: true };
      },
    });
    assert.equal(secondRes.exitCode, 0);
    assert.equal(secondRes.alreadyRunning, true);
    assert.equal(browserLaunchCalls, 1, 'Duplicate browser tab must not be opened');

    // 4. Verify `godx logs` reads and redacts sensitive tokens
    const logPath = path.join(tmpRuntime, 'godx-server.log');
    fs.appendFileSync(logPath, '\nTEST_DEBUG GEMINI_API_KEY=AIzaSySecretTokenValue1234567890\n', 'utf8');
    const logsOut = createBufferWriter();
    assert.equal(
      await executeCli(['logs', '--lines', '20'], { projectRoot: PROJECT_ROOT, env, writer: logsOut.writer }),
      0
    );
    assert.equal(logsOut.getOutput().includes('AIzaSySecretTokenValue1234567890'), false);
    assert.ok(logsOut.getOutput().includes('[REDACTED]'));

    // 5. Verify `godx restart --detach --no-browser` replaces the running process cleanly
    const restartOut = createBufferWriter();
    assert.equal(
      await executeCli(['restart', '--detach', '--no-browser', '--port', String(port)], {
        projectRoot: PROJECT_ROOT,
        env,
        writer: restartOut.writer,
      }),
      0,
      restartOut.getOutput()
    );
    assert.ok(restartOut.getOutput().includes('GOD-X IS READY.'));

    // 6. Stop GOD-X cleanly and verify health becomes unreachable
    const stopOut = createBufferWriter();
    const stopRes = await stopGodxServer({ env, writer: stopOut.writer });
    assert.equal(stopRes.exitCode, 0);
    assert.equal(stopRes.stopped, true);

    const afterHealthOut = createBufferWriter();
    assert.equal(
      await executeCli(['health', '--port', String(port)], {
        projectRoot: PROJECT_ROOT,
        env,
        writer: afterHealthOut.writer,
      }),
      1
    );
  } finally {
    await stopGodxServer({ env, writer: createBufferWriter().writer });
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('bin/godx.mjs executable wrapper runs `version` and foreground `start` + Ctrl+C shutdown cleanly', async () => {
  const result = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'godx.mjs'), 'version'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('GOD-X CLI v'));

  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-fg-'));
  const port = await getFreeLoopbackPort();
  const { spawn } = await import('node:child_process');

  try {
    const child = spawn(
      process.execPath,
      [path.join(PROJECT_ROOT, 'bin', 'godx.mjs'), 'start', '--no-browser', '--port', String(port)],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          GOD_RUNTIME_DIR: tmpRuntime,
          NO_COLOR: '1',
          NODE_ENV: 'development',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let output = '';
    let sentSigInt = false;

    const exitCode = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Foreground CLI timed out. Output:\n${output}`));
      }, 20000);

      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (!sentSigInt && output.includes('GOD-X IS READY.')) {
          sentSigInt = true;
          child.kill('SIGINT');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        resolve(code ?? 1);
      });
    });

    assert.equal(exitCode, 0, `Expected exit 0 on Ctrl+C, output:\n${output}`);
    assert.ok(output.includes('GOD-X IS READY.'));
    assert.ok(output.includes('GOD-X server stopped cleanly.'));
  } finally {
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});

test('Windows server spawn spec prefers single-process --import tsx loader and preserves Windows env + DISABLE_HMR', () => {
  const direct = buildServerSpawnSpec({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    tsxLoaderUrl: 'file:///C:/GOD-X/node_modules/tsx/dist/loader.mjs',
    tsxCliPath: 'C:\\GOD-X\\node_modules\\tsx\\dist\\cli.mjs',
    serverEntry: 'C:\\GOD-X\\server.ts',
  });
  assert.equal(direct.mode, 'direct-loader');
  assert.equal(direct.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(direct.args, [
    '--import',
    'file:///C:/GOD-X/node_modules/tsx/dist/loader.mjs',
    'C:\\GOD-X\\server.ts',
  ]);

  const fallback = buildServerSpawnSpec({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    tsxLoaderUrl: null,
    tsxCliPath: 'C:\\GOD-X\\node_modules\\tsx\\dist\\cli.mjs',
    serverEntry: 'C:\\GOD-X\\server.ts',
  });
  assert.equal(fallback.mode, 'tsx-cli-fallback');
  assert.deepEqual(fallback.args, ['C:\\GOD-X\\node_modules\\tsx\\dist\\cli.mjs', 'C:\\GOD-X\\server.ts']);

  const childEnv = buildChildServerEnv(
    {
      Path: 'C:\\Program Files\\nodejs',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local',
      K_SERVICE: 'cloud-run-should-strip',
    },
    '127.0.0.1',
    3000
  );
  assert.equal(childEnv.HOST, '127.0.0.1');
  assert.equal(childEnv.PORT, '3000');
  assert.equal(childEnv.DISABLE_HMR, 'true');
  assert.equal(childEnv.K_SERVICE, undefined);
  assert.equal(childEnv.SystemRoot, 'C:\\Windows');
  assert.equal(childEnv.LOCALAPPDATA, 'C:\\Users\\user\\AppData\\Local');

  assert.equal(resolveHealthTimeoutMs(undefined, {}), DEFAULT_HEALTH_TIMEOUT_MS);
  assert.equal(resolveHealthTimeoutMs(undefined, { GOD_HEALTH_TIMEOUT_MS: '60000' }), 60000);
});

test('godx start captures early server crash stderr, exit code, and redacted logs durably without hanging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-crash-'));
  const crashEntry = path.join(tmpDir, 'crash-server.ts');
  fs.writeFileSync(
    crashEntry,
    [
      'console.log("BOOT_STEP_1_REACHED");',
      'console.error("FATAL_BOOT_ERR GEMINI_API_KEY=AIzaSyCrashSecret123456789012345");',
      'console.error(new Error("Synthetic startup crash").stack);',
      'process.exit(42);',
    ].join('\n'),
    'utf8'
  );
  const port = await getFreeLoopbackPort();
  const out = createBufferWriter();
  const startedAt = Date.now();

  try {
    const res = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port,
      noBrowser: true,
      detach: false,
      healthTimeoutMs: 15000,
      serverEntry: crashEntry,
      env: { ...process.env, GOD_RUNTIME_DIR: tmpDir, NO_COLOR: '1' },
      writer: out.writer,
    });

    const elapsedMs = Date.now() - startedAt;
    assert.equal(res.exitCode, 1);
    assert.ok(elapsedMs < 10000, `Expected fast fail on premature exit, took ${elapsedMs}ms`);
    assert.equal(out.getOutput().includes('GOD-X IS READY'), false);
    assert.ok(res.error?.includes('code=42'), `Expected exit code 42 in error: ${res.error}`);

    // Verify godx-server.log is NOT empty and contains startup header, redacted stderr, and exit code
    assert.ok(res.logFile && fs.existsSync(res.logFile));
    const logContent = fs.readFileSync(res.logFile!, 'utf8');
    assert.ok(logContent.includes('GOD-X Server Launch'));
    assert.ok(logContent.includes('BOOT_STEP_1_REACHED'));
    assert.ok(logContent.includes('Synthetic startup crash'));
    assert.ok(logContent.includes('code=42'));
    assert.equal(logContent.includes('AIzaSyCrashSecret123456789012345'), false);
    assert.ok(logContent.includes('[REDACTED]'));

    const tail = readRedactedLogTail(res.logFile!, 20);
    assert.ok(tail.length >= 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('godx start persists logs, reports exact socket error (not opaque fetch failed), and cleans up on health timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-timeout-'));
  const hangEntry = path.join(tmpDir, 'hang-server.ts');
  fs.writeFileSync(
    hangEntry,
    [
      'console.log("HANGING_WITHOUT_LISTENING");',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
    'utf8'
  );
  const port = await getFreeLoopbackPort();
  const out = createBufferWriter();

  try {
    const res = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port,
      noBrowser: true,
      detach: false,
      healthTimeoutMs: 1200,
      serverEntry: hangEntry,
      env: { ...process.env, GOD_RUNTIME_DIR: tmpDir, NO_COLOR: '1' },
      writer: out.writer,
    });

    assert.equal(res.exitCode, 1);
    assert.equal(out.getOutput().includes('GOD-X IS READY'), false);
    assert.ok(
      res.error?.includes('ECONNREFUSED') || res.error?.includes('timed out'),
      `Expected explicit socket/timeout error, got: ${res.error}`
    );
    assert.equal(res.error?.includes('fetch failed'), false);

    assert.ok(res.logFile && fs.existsSync(res.logFile));
    const logContent = fs.readFileSync(res.logFile!, 'utf8');
    assert.ok(logContent.includes('GOD-X Server Launch'));
    assert.ok(logContent.includes('HANGING_WITHOUT_LISTENING'));
    assert.ok(logContent.includes('Startup health check failed'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('godx start --foreground streams live diagnostics, rejects invalid cwd/execPath, and validates runtime compatibility', async () => {
  // 1. CLI flag parsing supports --foreground and rejects combining --foreground + --detach
  const fgParsed = parseCliArgs(['start', '--foreground', '--no-browser', '--port', '3123']);
  assert.equal(fgParsed.error, undefined);
  assert.equal(fgParsed.flags.foreground, true);
  assert.equal(fgParsed.flags.detach, false);

  const conflictParsed = parseCliArgs(['start', '--foreground', '--detach']);
  assert.ok(conflictParsed.error?.includes('Cannot combine --foreground and --detach'));

  // 2. Runtime compatibility warns on Node 27 Alpha & Python 3.15.3 and verifies /api/health route
  const compatAlpha = evaluateRuntimeCompatibility(PROJECT_ROOT, {
    nodeVersion: '27.0.0-alpha.0.3.0',
    pythonVersion: 'Python 3.15.3',
  });
  assert.equal(compatAlpha.nodeStatus, 'warning-prerelease');
  assert.ok(compatAlpha.nodeConstraintSources.length >= 3);
  assert.equal(compatAlpha.pythonStatus, 'warning-untested');

  const compatLegacy = evaluateRuntimeCompatibility(PROJECT_ROOT, {
    nodeVersion: '20.11.0',
    pythonVersion: 'Python 3.12.4',
  });
  assert.equal(compatLegacy.nodeStatus, 'warning-below-recommended');
  assert.equal(compatLegacy.pythonStatus, 'supported');

  const healthRoute = verifyHealthRouteDefined(PROJECT_ROOT);
  assert.equal(healthRoute.exists, true);

  // 3. Invalid working directory fails cleanly without spawning
  const invalidCwdOut = createBufferWriter();
  const invalidCwdRes = await startGodxServer({
    projectRoot: path.join(os.tmpdir(), 'godx-nonexistent-cwd-xyz-99999'),
    noBrowser: true,
    writer: invalidCwdOut.writer,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(invalidCwdRes.exitCode, 1);
  assert.ok(invalidCwdRes.error?.includes('Invalid working directory'));

  // 4. Missing executable path fails cleanly without reporting started
  const badExecOut = createBufferWriter();
  const badExecRes = await startGodxServer({
    projectRoot: PROJECT_ROOT,
    noBrowser: true,
    execPath: path.join(os.tmpdir(), 'missing-node-executable-xyz'),
    writer: badExecOut.writer,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(badExecRes.exitCode, 1);
  assert.ok(badExecRes.error?.includes('Node executable path does not exist'));

  // 5. --foreground streams redacted crash output live to terminal immediately
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-cli-fgdiag-'));
  const crashEntry = path.join(tmpDir, 'fg-crash.ts');
  fs.writeFileSync(
    crashEntry,
    [
      'console.log("FG_LIVE_STDOUT_MARKER");',
      'console.error("FG_LIVE_STDERR_MARKER token=ghp_SecretToken12345678901234567890");',
      'process.exit(17);',
    ].join('\n'),
    'utf8'
  );
  const port = await getFreeLoopbackPort();
  const fgOut = createBufferWriter();
  try {
    const fgRes = await startGodxServer({
      projectRoot: PROJECT_ROOT,
      host: '127.0.0.1',
      port,
      noBrowser: true,
      foreground: true,
      serverEntry: crashEntry,
      healthTimeoutMs: 10000,
      env: { ...process.env, GOD_RUNTIME_DIR: tmpDir, NO_COLOR: '1' },
      writer: fgOut.writer,
    });
    assert.equal(fgRes.exitCode, 1);
    assert.ok(fgRes.terminationReason?.includes('code=17'));
    assert.ok(fgOut.getOutput().includes('[server] FG_LIVE_STDOUT_MARKER'));
    assert.ok(fgOut.getOutput().includes('[server:err] FG_LIVE_STDERR_MARKER'));
    assert.equal(fgOut.getOutput().includes('ghp_SecretToken12345678901234567890'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

