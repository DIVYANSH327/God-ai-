import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  DEFAULT_LOCAL_BIND_HOST,
  resolveBindConfig,
  resolveDefaultArtexDir,
} from '../server/localRuntime';
import { openDashboardInBrowser, type BrowserOpenResult } from './browser';
import {
  buildNpmCommand,
  checkRequiredDependencies,
  inspectEnvConfiguration,
  inspectImplementedModules,
  probeNpmVersion,
  readPackageMeta,
} from './checks';
import { redactSecrets } from './redact';
import {
  clearServerState,
  detectPortOccupancy,
  ensureRuntimeDir,
  getLogFilePath,
  isProcessAlive,
  isTcpPortOpen,
  probeGodxHealth,
  readServerState,
  resolveRuntimeDir,
  writeServerState,
  type HealthProbeResult,
  type PortOccupancyStatus,
  type ServerRuntimeState,
} from './runtimeState';
import {
  createStyler,
  detectTerminalCapabilities,
  formatElapsed,
  renderBanner,
  StepRunner,
  type OutputWriter,
} from './ui';

export interface StartServerOptions {
  projectRoot: string;
  host?: string;
  port?: number;
  noBrowser?: boolean;
  detach?: boolean;
  healthTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  writer?: OutputWriter;
  openBrowserFn?: typeof openDashboardInBrowser;
}

export interface StartServerResult {
  exitCode: number;
  url?: string;
  pid?: number;
  alreadyRunning?: boolean;
  browser?: BrowserOpenResult;
  health?: HealthProbeResult;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rotateLogIfOversized(logFile: string, maxBytes = 5 * 1024 * 1024): void {
  try {
    if (!fs.existsSync(logFile)) return;
    const stat = fs.statSync(logFile);
    if (stat.size > maxBytes) {
      const backup = `${logFile}.prev`;
      fs.rmSync(backup, { force: true });
      fs.renameSync(logFile, backup);
    }
  } catch {
    // Non-fatal log rotation error
  }
}

export function readRedactedLogTail(logFile: string, maxLines = 80): string[] {
  if (!fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, 'utf8');
  const lines = raw.split(/\r?\n/);
  const tail = lines.slice(-Math.max(1, maxLines));
  return tail.map((line) => redactSecrets(line));
}

function buildChildServerEnv(
  baseEnv: NodeJS.ProcessEnv,
  host: string,
  port: number
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  // Ensure local CLI launch honors the resolved loopback host (default 127.0.0.1)
  // rather than accidentally inheriting container host overrides.
  delete childEnv.K_SERVICE;
  delete childEnv.K_REVISION;
  delete childEnv.CLOUD_RUN_JOB;
  delete childEnv.GOOGLE_CLOUD_WORKSTATIONS;
  childEnv.HOST = host;
  childEnv.PORT = String(port);
  return childEnv;
}

async function waitForServerHealth(
  url: string,
  childPid: number,
  getExitInfo: () => { exited: boolean; code: number | null; signal: NodeJS.Signals | null },
  timeoutMs: number
): Promise<HealthProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let lastResult: HealthProbeResult = {
    healthy: false,
    reachable: false,
    statusCode: null,
    latencyMs: 0,
    error: 'Health check did not complete before timeout.',
  };

  while (Date.now() < deadline) {
    const exitInfo = getExitInfo();
    if (exitInfo.exited) {
      return {
        healthy: false,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        error: `GOD-X server exited prematurely (code=${exitInfo.code}, signal=${exitInfo.signal}).`,
      };
    }

    if (!isProcessAlive(childPid)) {
      return {
        healthy: false,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        error: `GOD-X server process (PID ${childPid}) is no longer running.`,
      };
    }

    const probe = await probeGodxHealth(url, 1500);
    lastResult = probe;
    if (probe.healthy) {
      return probe;
    }

    await sleep(300);
  }

  return lastResult;
}

export async function terminateProcessSafely(pid: number, timeoutMs = 5000): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isProcessAlive(pid)) return true;

  const trySignal = (sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch {
      // Ignore if already exited
    }
  };

  trySignal('SIGINT');
  const gracefulDeadline = Date.now() + Math.min(3500, timeoutMs);
  while (Date.now() < gracefulDeadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(150);
  }

  trySignal('SIGTERM');
  const termDeadline = Date.now() + Math.max(1500, timeoutMs - 3500);
  while (Date.now() < termDeadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(150);
  }

  // Final force termination strictly for the verified managed PID
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    trySignal('SIGKILL');
  }

  await sleep(250);
  return !isProcessAlive(pid);
}

/**
 * Implements the full `godx start` measurable workflow:
 * 1. System Requirements
 * 2. Node.js & npm Environment
 * 3. Dependencies
 * 4. Configuration & Security
 * 5. GOD-X Modules
 * 6. Port & Runtime Readiness
 * 7. Local Server Startup
 * 8. Live HTTP Health Check
 * 9. Automatic Browser Launch
 */
export async function startGodxServer(options: StartServerOptions): Promise<StartServerResult> {
  const env = options.env ?? process.env;
  const writer = options.writer ?? process.stdout;
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const meta = readPackageMeta(options.projectRoot);
  const runtimeDir = resolveRuntimeDir({ env });
  const logFile = getLogFilePath(runtimeDir);
  const openBrowser = options.openBrowserFn ?? openDashboardInBrowser;

  writer.write(renderBanner(caps, `GOD-X INTELLIGENCE SYSTEM  v${meta.version}`));

  const bindEnv: NodeJS.ProcessEnv = { ...env };
  delete bindEnv.K_SERVICE;
  delete bindEnv.K_REVISION;
  delete bindEnv.CLOUD_RUN_JOB;
  delete bindEnv.GOOGLE_CLOUD_WORKSTATIONS;
  if (options.host) bindEnv.HOST = options.host;
  if (options.port !== undefined) bindEnv.PORT = String(options.port);

  let targetHost = DEFAULT_LOCAL_BIND_HOST;
  let targetPort = 3000;
  try {
    const resolved = resolveBindConfig(bindEnv);
    targetHost = resolved.host;
    targetPort = resolved.port;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writer.write(`  ${s.red('[✗] Configuration error:')} ${msg}\n`);
    return { exitCode: 1, error: msg };
  }

  const displayHost = targetHost === '0.0.0.0' ? '127.0.0.1' : targetHost;
  const dashboardUrl = `http://${displayHost}:${targetPort}`;
  const runner = new StepRunner(9, writer, caps);

  try {
    // Step 1: System Requirements
    await runner.runStep('System Requirements', () => {
      const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] || '0', 10);
      if (nodeMajor < 20) {
        throw new Error(`Node.js v${process.versions.node} detected; Node.js >= 20 is required.`);
      }
      if (!fs.existsSync(path.join(options.projectRoot, 'server.ts'))) {
        throw new Error(`GOD-X server entrypoint not found in ${options.projectRoot}`);
      }
      return {
        value: true,
        detail: `${process.platform}/${process.arch} · Node v${process.versions.node}`,
      };
    });

    // Step 2: Node.js & npm Environment
    await runner.runStep('Node.js & npm Environment', () => {
      const npmProbe = probeNpmVersion(options.projectRoot, { env });
      if (!npmProbe.available) {
        throw new Error('npm CLI not found on PATH.');
      }
      return { value: npmProbe.version, detail: `npm v${npmProbe.version}` };
    });

    // Step 3: Dependencies
    const deps = await runner.runStep('Dependencies', () => {
      const result = checkRequiredDependencies(options.projectRoot);
      if (!result.ok || !result.tsxCliPath) {
        throw new Error(
          `Missing dependencies (${result.missing.join(', ')}). Run \`godx install\` first.`
        );
      }
      return { value: result, detail: 'Express, Vite, React, tsx, GenAI verified' };
    });

    // Step 4: Configuration & Security
    await runner.runStep('Configuration & Security', () => {
      const cfg = inspectEnvConfiguration(options.projectRoot, env);
      const securityNote =
        targetHost === '127.0.0.1' || targetHost === 'localhost'
          ? `Loopback ${targetHost}:${targetPort}`
          : `Custom bind ${targetHost}:${targetPort}`;
      const aiNote = cfg.geminiConfigured ? 'Gemini key set' : 'Gemini key optional/unset';
      return {
        value: cfg,
        detail: `${securityNote} · ${aiNote}`,
        warn: !cfg.envFileExists,
      };
    });

    // Step 5: GOD-X Modules
    const modules = await runner.runStep('GOD-X Core & Modules', () => {
      const inspected = inspectImplementedModules(options.projectRoot);
      const implementedCount = inspected.filter((m) => m.implemented).length;
      if (implementedCount === 0) {
        throw new Error('No GOD-X modules could be verified on disk.');
      }
      return {
        value: inspected,
        detail: `${implementedCount}/${inspected.length} modules verified (LLM, Sentinel, Shield, VisionBench, Digital Core)`,
      };
    });

    // Step 6: Port & Existing Instance Check
    const existingState = readServerState(runtimeDir);
    if (existingState && !isProcessAlive(existingState.pid)) {
      clearServerState(runtimeDir);
    }

    const occupancy = await runner.runStep<PortOccupancyStatus>('Port Availability Check', async () => {
      const status = await detectPortOccupancy(targetHost, targetPort, existingState);
      if (status.kind === 'port-conflict') {
        throw new Error(
          `${status.detail} Stop the conflicting process or run \`godx start --port <other-port>\`.`
        );
      }
      if (status.kind === 'godx-running') {
        return {
          value: status,
          detail: `GOD-X already running and healthy on ${dashboardUrl}`,
          warn: true,
        };
      }
      return { value: status, detail: `Port ${targetPort} is available on ${targetHost}` };
    });

    // If GOD-X is already running and healthy, do NOT spawn a second server or open duplicate tabs!
    if (occupancy.kind === 'godx-running') {
      await runner.runStep('Local Server Reuse', () => ({
        value: true,
        detail: occupancy.managedPid
          ? `Managed PID ${occupancy.managedPid}`
          : 'Active local instance detected',
      }));
      await runner.runStep('Health Check Passed', () => ({
        value: occupancy.health,
        detail: `HTTP ${occupancy.health.statusCode} · ${occupancy.health.latencyMs}ms`,
      }));
      await runner.runStep('Browser Launch', () => ({
        value: { opened: false, skippedReason: 'Dashboard already running; skipped duplicate tab' },
        detail: 'Skipped duplicate browser tab (server already active)',
      }));

      writer.write(
        [
          '',
          `  ${s.bold(s.green('GOD-X IS READY (ALREADY RUNNING).'))}`,
          `  ${s.cyan('Dashboard URL :')} ${s.bold(dashboardUrl)}`,
          `  ${s.cyan('Elapsed Time  :')} ${formatElapsed(runner.getElapsedMs())}`,
          `  ${s.dim('Use `godx status`, `godx health`, `godx logs`, or `godx stop` to manage this instance.')}`,
          '',
        ].join('\n')
      );

      return {
        exitCode: 0,
        url: dashboardUrl,
        pid: occupancy.managedPid,
        alreadyRunning: true,
        health: occupancy.health,
      };
    }

    // Step 7: Start Local GOD-X Server
    ensureRuntimeDir(runtimeDir);
    rotateLogIfOversized(logFile);
    const childEnv = buildChildServerEnv(env, targetHost, targetPort);
    const tsxCli = deps.tsxCliPath!;
    const exitInfo: { exited: boolean; code: number | null; signal: NodeJS.Signals | null } = {
      exited: false,
      code: null,
      signal: null,
    };

    let childProcess: ReturnType<typeof spawn>;
    let logWriteStream: fs.WriteStream | null = null;

    if (options.detach) {
      const logFd = fs.openSync(logFile, 'a');
      childProcess = await runner.runStep('Local Server Started', () => {
        const child = spawn(process.execPath, [tsxCli, 'server.ts'], {
          cwd: options.projectRoot,
          env: childEnv,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          shell: false,
          windowsHide: true,
        });
        fs.closeSync(logFd);
        child.once('exit', (code, signal) => {
          exitInfo.exited = true;
          exitInfo.code = code;
          exitInfo.signal = signal;
        });
        if (!child.pid) {
          throw new Error('Failed to spawn GOD-X server process.');
        }
        return { value: child, detail: `Detached PID ${child.pid} on ${targetHost}:${targetPort}` };
      });
    } else {
      logWriteStream = fs.createWriteStream(logFile, { flags: 'a' });
      childProcess = await runner.runStep('Local Server Started', () => {
        const child = spawn(process.execPath, [tsxCli, 'server.ts'], {
          cwd: options.projectRoot,
          env: childEnv,
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
        child.stdout?.on('data', (chunk: Buffer) => {
          logWriteStream?.write(redactSecrets(chunk.toString('utf8')));
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          logWriteStream?.write(redactSecrets(chunk.toString('utf8')));
        });
        child.once('exit', (code, signal) => {
          exitInfo.exited = true;
          exitInfo.code = code;
          exitInfo.signal = signal;
        });
        if (!child.pid) {
          throw new Error('Failed to spawn GOD-X server process.');
        }
        return { value: child, detail: `PID ${child.pid} on ${targetHost}:${targetPort}` };
      });
    }

    const childPid = childProcess.pid!;

    // Step 8: Real HTTP Health Check (NEVER claim READY until this succeeds!)
    const healthTimeoutMs = options.healthTimeoutMs ?? 25000;
    let healthResult: HealthProbeResult;
    try {
      healthResult = await runner.runStep('Health Check Passed', async () => {
        const probe = await waitForServerHealth(
          dashboardUrl,
          childPid,
          () => exitInfo,
          healthTimeoutMs
        );
        if (!probe.healthy) {
          throw new Error(probe.error || 'GOD-X server failed health verification.');
        }
        return {
          value: probe,
          detail: `HTTP ${probe.statusCode} · ${probe.latencyMs}ms · v${probe.payload?.version || meta.version}`,
        };
      });
    } catch (err) {
      await terminateProcessSafely(childPid, 3000);
      logWriteStream?.end();
      clearServerState(runtimeDir);
      const tail = readRedactedLogTail(logFile, 12).filter(Boolean);
      if (tail.length > 0) {
        writer.write(`\n  ${s.yellow('Recent Server Logs (redacted):')}\n`);
        for (const line of tail) {
          writer.write(`    ${s.dim(line)}\n`);
        }
      }
      writer.write(`\n  ${s.bold(s.red('GOD-X STARTUP FAILED — Server is not healthy.'))}\n\n`);
      return {
        exitCode: 1,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Step 9: Open Default Browser
    const browserResult = await runner.runStep('Browser Opened', async () => {
      const res = await openBrowser(dashboardUrl, {
        noBrowser: options.noBrowser,
        env,
      });
      if (res.opened) {
        return { value: res, detail: `Launched ${dashboardUrl}` };
      }
      if (res.skippedReason) {
        return { value: res, detail: res.skippedReason };
      }
      return {
        value: res,
        detail: `Could not auto-open browser (${res.error || 'headless host'}); open ${dashboardUrl} manually`,
        warn: true,
      };
    });

    const state: ServerRuntimeState = {
      pid: childPid,
      host: targetHost,
      port: targetPort,
      url: dashboardUrl,
      startedAt: new Date().toISOString(),
      logFile,
      mode: options.detach ? 'detached' : 'foreground',
      browserOpened: browserResult.opened,
    };
    writeServerState(runtimeDir, state);

    const activeModulesCount = modules.filter((m) => m.implemented).length;
    const artexPath = resolveDefaultArtexDir({ env });

    writer.write(
      [
        '',
        `  ${s.bold(s.green('GOD-X IS READY.'))}`,
        `  ${s.cyan('Dashboard URL :')} ${s.bold(dashboardUrl)}`,
        `  ${s.cyan('Bind Address  :')} ${targetHost}:${targetPort} (Loopback-first local mode)`,
        `  ${s.cyan('Process PID   :')} ${childPid} (${options.detach ? 'detached' : 'foreground'})`,
        `  ${s.cyan('Modules Ready :')} ${activeModulesCount}/${modules.length} verified`,
        `  ${s.cyan('Log File      :')} ${logFile}`,
        `  ${s.cyan('ARTEX Path    :')} ${artexPath} ${s.dim('(Phase 3 — unmanaged)')}`,
        `  ${s.cyan('Startup Time  :')} ${formatElapsed(runner.getElapsedMs())}`,
        options.detach
          ? `  ${s.dim('Running in background. Use `godx status`, `godx logs`, or `godx stop`.')}`
          : `  ${s.dim('Press Ctrl+C to shut down GOD-X gracefully.')}`,
        '',
      ].join('\n')
    );

    if (options.detach) {
      childProcess.unref();
      return {
        exitCode: 0,
        url: dashboardUrl,
        pid: childPid,
        browser: browserResult,
        health: healthResult,
      };
    }

    // Foreground mode: stay alive until child exits or user presses Ctrl+C
    const foregroundExitCode = await new Promise<number>((resolve) => {
      let shuttingDown = false;

      const handleSignal = (sig: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        writer.write(`\n  ${s.yellow(`[!] Received ${sig}. Stopping GOD-X server (PID ${childPid})...`)}\n`);
        void terminateProcessSafely(childPid, 5000).then(() => {
          clearServerState(runtimeDir);
          logWriteStream?.end();
          writer.write(`  ${s.green('[✓] GOD-X server stopped cleanly.')}\n\n`);
          cleanupListeners();
          resolve(0);
        });
      };

      const onSigInt = () => handleSignal('SIGINT');
      const onSigTerm = () => handleSignal('SIGTERM');

      const cleanupListeners = () => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
      };

      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);

      childProcess.once('exit', (code) => {
        if (shuttingDown) return;
        cleanupListeners();
        clearServerState(runtimeDir);
        logWriteStream?.end();
        writer.write(
          `\n  ${s.yellow(`[!] GOD-X server process exited (code=${code ?? 0}).`)}\n\n`
        );
        resolve(code ?? 0);
      });
    });

    return {
      exitCode: foregroundExitCode,
      url: dashboardUrl,
      pid: childPid,
      browser: browserResult,
      health: healthResult,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writer.write(`\n  ${s.bold(s.red('GOD-X STARTUP ABORTED:'))} ${message}\n\n`);
    return { exitCode: 1, error: message };
  }
}

export interface StopServerOptions {
  env?: NodeJS.ProcessEnv;
  writer?: OutputWriter;
  port?: number;
  host?: string;
}

export async function stopGodxServer(options?: StopServerOptions): Promise<{
  exitCode: number;
  stopped: boolean;
  message: string;
}> {
  const env = options?.env ?? process.env;
  const writer = options?.writer ?? process.stdout;
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const runtimeDir = resolveRuntimeDir({ env });
  const state = readServerState(runtimeDir);

  if (!state) {
    const host = options?.host || DEFAULT_LOCAL_BIND_HOST;
    const port = options?.port || 3000;
    const portActive = await isTcpPortOpen(host, port);
    if (portActive) {
      const msg = `No CLI-managed GOD-X server state found, though port ${port} is active. Stop that process manually if needed.`;
      writer.write(`  ${s.yellow('[!]')} ${msg}\n`);
      return { exitCode: 0, stopped: false, message: msg };
    }
    const msg = 'GOD-X server is not running.';
    writer.write(`  ${s.dim('[i]')} ${msg}\n`);
    return { exitCode: 0, stopped: false, message: msg };
  }

  if (!isProcessAlive(state.pid)) {
    clearServerState(runtimeDir);
    const msg = `Cleaned up stale server state (PID ${state.pid} was no longer running).`;
    writer.write(`  ${s.yellow('[!]')} ${msg}\n`);
    return { exitCode: 0, stopped: true, message: msg };
  }

  const runner = new StepRunner(2, writer, caps);
  await runner.runStep(`Stopping GOD-X Server (PID ${state.pid})`, async () => {
    const terminated = await terminateProcessSafely(state.pid, 5000);
    if (!terminated) {
      throw new Error(`Process ${state.pid} did not terminate cleanly.`);
    }
    return { value: true, detail: `Stopped ${state.url}` };
  });

  await runner.runStep('Cleaning Runtime State', async () => {
    clearServerState(runtimeDir);
    const stillOpen = await isTcpPortOpen(state.host, state.port, 400);
    return {
      value: !stillOpen,
      detail: stillOpen ? `Port ${state.port} is releasing` : `Port ${state.port} is now free`,
      warn: stillOpen,
    };
  });

  return {
    exitCode: 0,
    stopped: true,
    message: `GOD-X server (PID ${state.pid}) stopped cleanly.`,
  };
}

export async function runNpmLifecycleTask(
  projectRoot: string,
  taskLabel: string,
  npmArgs: string[],
  writer: OutputWriter = process.stdout,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const spec = buildNpmCommand(npmArgs, process.platform, { env });
  const started = Date.now();

  writer.write(`  ${s.cyan('[i]')} ${taskLabel} (\`npm ${npmArgs.join(' ')}\`)...\n`);
  const result = spawnSync(spec.command, spec.args, {
    cwd: projectRoot,
    env,
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
  });

  const elapsed = formatElapsed(Date.now() - started);
  if (result.error || result.status !== 0) {
    writer.write(
      `  ${s.red('[✗]')} ${taskLabel} failed (${elapsed})${result.error ? `: ${result.error.message}` : ''}\n`
    );
    return result.status ?? 1;
  }

  writer.write(`  ${s.green('[✓]')} ${taskLabel} completed (${elapsed})\n`);
  return 0;
}
