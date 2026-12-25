import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  DEFAULT_LOCAL_BIND_HOST,
  resolveBindConfig,
  resolveDefaultArtexDir,
} from '../server/localRuntime.ts';
import { openDashboardInBrowser, type BrowserOpenResult } from './browser.ts';
import {
  buildNpmCommand,
  checkRequiredDependencies,
  evaluateRuntimeCompatibility,
  inspectEnvConfiguration,
  inspectImplementedModules,
  probeNpmVersion,
  readPackageMeta,
  verifyHealthRouteDefined,
} from './checks.ts';
import { redactSecrets } from './redact.ts';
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
} from './runtimeState.ts';
import {
  createStyler,
  detectTerminalCapabilities,
  formatElapsed,
  renderBanner,
  StepRunner,
  type OutputWriter,
} from './ui.ts';

export interface StartServerOptions {
  projectRoot: string;
  host?: string;
  port?: number;
  noBrowser?: boolean;
  detach?: boolean;
  foreground?: boolean;
  healthTimeoutMs?: number;
  serverEntry?: string;
  execPath?: string;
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
  logFile?: string;
  startupDurationMs?: number;
  terminationReason?: string;
  error?: string;
}

export interface ServerSpawnSpec {
  command: string;
  args: string[];
  mode: 'direct-loader' | 'tsx-cli-fallback';
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 45_000;

export function resolveHealthTimeoutMs(
  explicitTimeoutMs?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return Math.round(explicitTimeoutMs);
  }
  const envRaw = env.GOD_HEALTH_TIMEOUT_MS?.trim();
  if (envRaw && /^\d+$/.test(envRaw)) {
    const parsed = Number.parseInt(envRaw, 10);
    if (parsed >= 1000 && parsed <= 300_000) {
      return parsed;
    }
  }
  return DEFAULT_HEALTH_TIMEOUT_MS;
}

/**
 * Builds the child server spawn command:
 * - Prefers single-process `node --import <tsx/dist/loader.mjs> <serverEntry>` so Windows
 *   avoids nested `tsx` CLI wrapper processes, named-pipe IPC (`\\.\pipe\tsx-*`), and PID drift.
 * - Falls back to `node <tsx/dist/cli.mjs> <serverEntry>` only if `loader.mjs` is absent.
 */
export function buildServerSpawnSpec(options: {
  execPath?: string;
  tsxLoaderUrl: string | null;
  tsxCliPath: string | null;
  serverEntry: string;
}): ServerSpawnSpec {
  const command = options.execPath ?? process.execPath;
  if (options.tsxLoaderUrl) {
    return {
      command,
      args: ['--import', options.tsxLoaderUrl, options.serverEntry],
      mode: 'direct-loader',
    };
  }
  if (options.tsxCliPath) {
    return {
      command,
      args: [options.tsxCliPath, options.serverEntry],
      mode: 'tsx-cli-fallback',
    };
  }
  throw new Error('Neither tsx ESM loader nor tsx CLI was found in node_modules. Run `godx install`.');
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

/**
 * Synchronously appends redacted text to the GOD-X runtime log file so crash stack traces,
 * stderr output, and exit metadata are persisted durably on Windows even if the CLI exits immediately.
 */
export function appendRuntimeLog(logFile: string, text: string): void {
  if (!text) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, redactSecrets(text), 'utf8');
  } catch {
    // Non-fatal filesystem write error; callers also keep an in-memory fallback tail
  }
}

export function readRedactedLogTail(logFile: string, maxLines = 80): string[] {
  if (!fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, 'utf8');
  const lines = raw.split(/\r?\n/);
  // Trim trailing empty element from final newline so `godx logs` counts real lines accurately
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const tail = lines.slice(-Math.max(1, maxLines));
  return tail.map((line) => redactSecrets(line));
}

export function buildChildServerEnv(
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
  // Server middlewareMode already disables HMR; setting DISABLE_HMR=true prevents Vite 8
  // from opening a spurious port 24678 WebSocket server or triggering Windows Firewall prompts.
  if (!childEnv.DISABLE_HMR) {
    childEnv.DISABLE_HMR = 'true';
  }
  return childEnv;
}

interface ChildLifecycleInfo {
  exited: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

async function waitForServerHealth(
  url: string,
  host: string,
  port: number,
  childPid: number,
  getExitInfo: () => ChildLifecycleInfo,
  timeoutMs: number
): Promise<HealthProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let lastResult: HealthProbeResult = {
    healthy: false,
    reachable: false,
    statusCode: null,
    latencyMs: 0,
    error: `Health check timed out after ${timeoutMs}ms (${url}/api/health).`,
  };

  while (Date.now() < deadline) {
    const exitInfo = getExitInfo();
    if (exitInfo.spawnError) {
      return {
        healthy: false,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        error: `GOD-X server failed to spawn: ${exitInfo.spawnError}`,
      };
    }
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

    // Invariant 2: verify the intended TCP port is actually listening before accepting HTTP health
    const portListening = await isTcpPortOpen(host, port, 400);
    if (!portListening) {
      lastResult = {
        healthy: false,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        error: `Port ${port} on ${host} is not listening yet (ECONNREFUSED)`,
      };
      await sleep(300);
      continue;
    }

    // Invariants 3 & 4: /api/health responds HTTP 200 with ok===true and status==='ready'
    const probe = await probeGodxHealth(url, 1500);
    lastResult = probe;
    if (
      probe.healthy &&
      probe.statusCode === 200 &&
      probe.payload?.ok === true &&
      probe.payload?.status === 'ready' &&
      !getExitInfo().exited &&
      isProcessAlive(childPid)
    ) {
      return probe;
    }

    await sleep(300);
  }

  return {
    ...lastResult,
    error: `Health check timed out after ${formatElapsed(timeoutMs)} (last error: ${lastResult.error || 'unreachable'})`,
  };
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
    // Step 1: System Requirements, Working Directory & /api/health Route Verification
    await runner.runStep('System Requirements', () => {
      if (!fs.existsSync(options.projectRoot) || !fs.statSync(options.projectRoot).isDirectory()) {
        throw new Error(`Invalid working directory: ${options.projectRoot}`);
      }
      const compat = evaluateRuntimeCompatibility(options.projectRoot);
      if (compat.nodeStatus === 'unsupported') {
        throw new Error(compat.nodeMessage);
      }
      const requestedEntry = options.serverEntry ?? path.join(options.projectRoot, 'server.ts');
      if (!fs.existsSync(requestedEntry)) {
        throw new Error(`GOD-X server entrypoint not found: ${requestedEntry}`);
      }
      if (!options.serverEntry) {
        const healthRoute = verifyHealthRouteDefined(options.projectRoot);
        if (!healthRoute.exists) {
          throw new Error(healthRoute.detail);
        }
      }
      const execPathToUse = options.execPath ?? process.execPath;
      if (path.isAbsolute(execPathToUse) && !fs.existsSync(execPathToUse)) {
        throw new Error(`Node executable path does not exist: ${execPathToUse}`);
      }
      return {
        value: compat,
        detail: `${process.platform}/${process.arch} · Node v${process.versions.node}${
          compat.nodeStatus === 'warning-prerelease' ? ' (prerelease — Node 22 LTS recommended)' : ''
        }`,
        warn: compat.nodeStatus !== 'supported',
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
      if (!result.ok || (!result.tsxLoaderUrl && !result.tsxCliPath)) {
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
    const serverEntry = options.serverEntry ?? path.join(options.projectRoot, 'server.ts');
    const spawnSpec = buildServerSpawnSpec({
      execPath: options.execPath ?? process.execPath,
      tsxLoaderUrl: deps.tsxLoaderUrl,
      tsxCliPath: deps.tsxCliPath,
      serverEntry,
    });
    const exitInfo: ChildLifecycleInfo = {
      exited: false,
      code: null,
      signal: null,
    };
    const capturedLines: string[] = [];
    const streamDiagnosticsToTerminal = Boolean(options.foreground && !options.detach);
    const recordCapturedOutput = (text: string, streamLabel?: 'stdout' | 'stderr') => {
      const redacted = redactSecrets(text);
      appendRuntimeLog(logFile, redacted);
      for (const line of redacted.split(/\r?\n/)) {
        const trimmed = line.trimEnd();
        if (trimmed) {
          capturedLines.push(trimmed);
          if (capturedLines.length > 60) capturedLines.shift();
          if (streamDiagnosticsToTerminal) {
            const prefix = streamLabel === 'stderr' ? s.yellow('[server:err]') : s.dim('[server]');
            writer.write(`    ${prefix} ${trimmed}\n`);
          }
        }
      }
    };

    const launchTimestamp = Date.now();
    appendRuntimeLog(
      logFile,
      [
        `\n--- [${new Date().toISOString()}] GOD-X Server Launch ---`,
        `[GOD-X CLI] Mode=${options.detach ? 'detached' : options.foreground ? 'foreground-diagnostic' : 'foreground'} Loader=${spawnSpec.mode} Node=${process.version} Platform=${process.platform}/${process.arch}`,
        `[GOD-X CLI] Executable=${spawnSpec.command}`,
        `[GOD-X CLI] Bind=http://${targetHost}:${targetPort} Cwd=${options.projectRoot}`,
        `[GOD-X CLI] Entry=${serverEntry}`,
        '',
      ].join('\n')
    );

    let childProcess: ReturnType<typeof spawn>;

    if (options.detach) {
      const logFd = fs.openSync(logFile, 'a');
      childProcess = await runner.runStep('Local Server Started', () => {
        const child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd: options.projectRoot,
          env: childEnv,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          shell: false,
          windowsHide: true,
        });
        fs.closeSync(logFd);
        child.once('error', (err) => {
          exitInfo.spawnError = err.message;
          appendRuntimeLog(
            logFile,
            `[GOD-X CLI] Spawn error: ${err.stack || err.message}\n`
          );
        });
        child.once('exit', (code, signal) => {
          exitInfo.exited = true;
          exitInfo.code = code;
          exitInfo.signal = signal;
          appendRuntimeLog(
            logFile,
            `[GOD-X CLI] Server process exited (pid=${child.pid ?? 'unknown'}, code=${code}, signal=${signal}, durationMs=${Date.now() - launchTimestamp})\n`
          );
        });
        if (!child.pid) {
          throw new Error('Failed to spawn GOD-X server process.');
        }
        return {
          value: child,
          detail: `Detached PID ${child.pid} on ${targetHost}:${targetPort}`,
        };
      });
    } else {
      childProcess = await runner.runStep('Local Server Started', () => {
        const child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd: options.projectRoot,
          env: childEnv,
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
        child.stdout?.on('data', (chunk: Buffer) => {
          recordCapturedOutput(chunk.toString('utf8'), 'stdout');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          recordCapturedOutput(chunk.toString('utf8'), 'stderr');
        });
        child.once('error', (err) => {
          exitInfo.spawnError = err.message;
          recordCapturedOutput(`[GOD-X CLI] Spawn error: ${err.stack || err.message}\n`, 'stderr');
        });
        child.once('exit', (code, signal) => {
          exitInfo.exited = true;
          exitInfo.code = code;
          exitInfo.signal = signal;
          recordCapturedOutput(
            `[GOD-X CLI] Server process exited (pid=${child.pid ?? 'unknown'}, code=${code}, signal=${signal}, durationMs=${Date.now() - launchTimestamp})\n`,
            'stderr'
          );
        });
        if (!child.pid) {
          throw new Error('Failed to spawn GOD-X server process.');
        }
        return {
          value: child,
          detail: `PID ${child.pid} on ${targetHost}:${targetPort}${options.foreground ? ' (foreground diagnostic)' : ''}`,
        };
      });
    }

    const childPid = childProcess.pid!;

    // Step 8: Real HTTP Health Check (NEVER claim READY until all 4 invariants succeed!)
    const healthTimeoutMs = resolveHealthTimeoutMs(options.healthTimeoutMs, env);
    let healthResult: HealthProbeResult;
    try {
      healthResult = await runner.runStep('Health Check Passed', async () => {
        const probe = await waitForServerHealth(
          dashboardUrl,
          displayHost,
          targetPort,
          childPid,
          () => exitInfo,
          healthTimeoutMs
        );
        if (!probe.healthy) {
          throw new Error(probe.error || 'GOD-X server failed health verification.');
        }
        appendRuntimeLog(
          logFile,
          `[GOD-X CLI] Health check verified: GET ${dashboardUrl}/api/health -> HTTP ${probe.statusCode} (status=${probe.payload?.status}, latency=${probe.latencyMs}ms, startupMs=${Date.now() - launchTimestamp})\n`
        );
        return {
          value: probe,
          detail: `HTTP ${probe.statusCode} · ${probe.latencyMs}ms · v${probe.payload?.version || meta.version}`,
        };
      });
    } catch (err) {
      const failureMsg = err instanceof Error ? err.message : String(err);
      const startupDurationMs = Date.now() - launchTimestamp;
      const terminationReason = exitInfo.spawnError
        ? `spawn-error: ${exitInfo.spawnError}`
        : exitInfo.exited
          ? `early-exit (code=${exitInfo.code}, signal=${exitInfo.signal})`
          : `health-check-failed (${failureMsg})`;
      appendRuntimeLog(
        logFile,
        `[GOD-X CLI] Startup health check failed (pid=${childPid}, url=${dashboardUrl}/api/health, durationMs=${startupDurationMs}, reason=${terminationReason})\n`
      );
      await terminateProcessSafely(childPid, 3000);
      clearServerState(runtimeDir);
      const diskTail = readRedactedLogTail(logFile, 20).filter(Boolean);
      const tail = diskTail.length > 0 ? diskTail : capturedLines.slice(-20);
      if (tail.length > 0) {
        writer.write(`\n  ${s.yellow('Recent Server Logs (redacted):')}\n`);
        for (const line of tail) {
          writer.write(`    ${s.dim(line)}\n`);
        }
      }
      writer.write(`  ${s.dim(`Full runtime log: ${logFile}`)}\n`);
      writer.write(`\n  ${s.bold(s.red('GOD-X STARTUP FAILED — Server is not healthy.'))}\n\n`);
      return {
        exitCode: 1,
        pid: childPid,
        logFile,
        startupDurationMs,
        terminationReason,
        error: failureMsg,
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

    const announceReady = () => writer.write(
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
      announceReady();
      childProcess.unref();
      return {
        exitCode: 0,
        url: dashboardUrl,
        pid: childPid,
        logFile,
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
        appendRuntimeLog(logFile, `[GOD-X CLI] Received ${sig}; stopping server (pid=${childPid})...\n`);
        void terminateProcessSafely(childPid, 5000).then(() => {
          clearServerState(runtimeDir);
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
        writer.write(
          `\n  ${s.yellow(`[!] GOD-X server process exited (code=${code ?? 0}).`)}\n\n`
        );
        resolve(code ?? 0);
      });

      // A parent may send SIGINT immediately after reading the readiness line.
      announceReady();
    });

    return {
      exitCode: foregroundExitCode,
      url: dashboardUrl,
      pid: childPid,
      logFile,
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
