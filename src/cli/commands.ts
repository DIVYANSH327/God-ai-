import fs from 'node:fs';
import readline from 'node:readline/promises';
import {
  DEFAULT_LOCAL_BIND_HOST,
  resolveBindConfig,
  resolveDefaultArtexDir,
} from '../server/localRuntime.ts';
import {
  inspectEnvConfiguration,
  inspectImplementedModules,
  probeNpmVersion,
  readPackageMeta,
  runDoctorDiagnostics,
} from './checks.ts';
import { redactSecrets } from './redact.ts';
import {
  clearServerState,
  getLogFilePath,
  isProcessAlive,
  probeGodxHealth,
  probeGodxSystemInfo,
  readServerState,
  resolveRuntimeDir,
} from './runtimeState.ts';
import {
  readRedactedLogTail,
  runNpmLifecycleTask,
  startGodxServer,
  stopGodxServer,
} from './serverControl.ts';
import {
  createStyler,
  detectTerminalCapabilities,
  formatElapsed,
  renderBanner,
  type OutputWriter,
} from './ui.ts';
import {
  planSafeUninstall,
  resolveInstalledVersionSummary,
  rollbackSafeUpdate,
  runCliRepair,
  runSafeUninstall,
  runSafeUpdate,
  runUniversalInstall,
  type InstallMode,
} from './universalInstaller.ts';

export const SUPPORTED_COMMANDS = [
  'help',
  'start',
  'stop',
  'restart',
  'status',
  'health',
  'modules',
  'logs',
  'version',
  'doctor',
  'build',
  'install',
  'update',
  'uninstall',
  'repair',
] as const;

export type GodxCommand = (typeof SUPPORTED_COMMANDS)[number] | 'menu';

export interface ParsedCliArgs {
  command: GodxCommand | string;
  flags: {
    host?: string;
    port?: number;
    noBrowser: boolean;
    detach: boolean;
    foreground: boolean;
    lines: number;
    follow: boolean;
    json: boolean;
    help: boolean;
    version: boolean;
    mode?: InstallMode;
    noStart: boolean;
    skipDeps: boolean;
    installService: boolean;
    approvePrivileged: boolean;
    source?: string;
    manifest?: string;
    rollback?: string;
    confirmUninstall: boolean;
    purgeUserData: boolean;
    apply: boolean;
    approve: boolean;
    yes: boolean;
  };
  positional: string[];
  error?: string;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const flags: ParsedCliArgs['flags'] = {
    noBrowser: false,
    detach: false,
    foreground: false,
    lines: 80,
    follow: false,
    json: false,
    help: false,
    version: false,
    noStart: false,
    skipDeps: false,
    installService: false,
    approvePrivileged: false,
    confirmUninstall: false,
    purgeUserData: false,
    apply: false,
    approve: false,
    yes: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--version' || arg === '-v') {
      flags.version = true;
    } else if (arg === '--no-browser') {
      flags.noBrowser = true;
    } else if (arg === '--detach' || arg === '-d') {
      flags.detach = true;
    } else if (arg === '--foreground') {
      flags.foreground = true;
    } else if (arg === '--follow' || arg === '-f') {
      flags.follow = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--no-start') {
      flags.noStart = true;
    } else if (arg === '--skip-deps') {
      flags.skipDeps = true;
    } else if (arg === '--install-service') {
      flags.installService = true;
    } else if (arg === '--approve-privileged') {
      flags.approvePrivileged = true;
    } else if (arg === '--confirm-uninstall') {
      flags.confirmUninstall = true;
    } else if (arg === '--purge-user-data') {
      flags.purgeUserData = true;
    } else if (arg === '--apply') {
      flags.apply = true;
    } else if (arg === '--approve') {
      flags.approve = true;
    } else if (arg === '--yes' || arg === '-y') {
      flags.yes = true;
    } else if (arg === '--mode' || arg.startsWith('--mode=')) {
      const value = (arg.includes('=') ? arg.slice('--mode='.length) : argv[++i])?.toLowerCase();
      if (value !== 'laptop' && value !== 'server' && value !== 'development') {
        return {
          command: 'help',
          flags,
          positional,
          error: `Invalid --mode value "${value ?? ''}". Choose laptop, server, or development.`,
        };
      }
      flags.mode = value;
    } else if (arg === '--source' || arg.startsWith('--source=')) {
      const value = arg.includes('=') ? arg.slice('--source='.length) : argv[++i];
      if (!value) {
        return { command: 'help', flags, positional, error: 'Missing value for --source.' };
      }
      flags.source = value;
    } else if (arg === '--manifest' || arg.startsWith('--manifest=')) {
      const value = arg.includes('=') ? arg.slice('--manifest='.length) : argv[++i];
      if (!value) {
        return { command: 'help', flags, positional, error: 'Missing value for --manifest.' };
      }
      flags.manifest = value;
    } else if (arg === '--rollback' || arg.startsWith('--rollback=')) {
      const value = arg.includes('=') ? arg.slice('--rollback='.length) : argv[++i];
      if (!value) {
        return { command: 'help', flags, positional, error: 'Missing value for --rollback.' };
      }
      flags.rollback = value;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const value = arg.includes('=') ? arg.slice('--host='.length) : argv[++i];
      if (!value) {
        return { command: 'help', flags, positional, error: 'Missing value for --host.' };
      }
      flags.host = value;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg.includes('=') ? arg.slice('--port='.length) : argv[++i];
      if (!raw || !/^\d{1,5}$/.test(raw)) {
        return { command: 'help', flags, positional, error: `Invalid --port value "${raw ?? ''}".` };
      }
      const parsed = Number.parseInt(raw, 10);
      if (parsed < 1 || parsed > 65535) {
        return { command: 'help', flags, positional, error: `Port ${parsed} is out of range (1-65535).` };
      }
      flags.port = parsed;
    } else if (arg === '--lines' || arg.startsWith('--lines=')) {
      const raw = arg.includes('=') ? arg.slice('--lines='.length) : argv[++i];
      const parsed = Number.parseInt(raw || '', 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5000) {
        return { command: 'help', flags, positional, error: `Invalid --lines value "${raw ?? ''}".` };
      }
      flags.lines = parsed;
    } else if (arg.startsWith('-')) {
      return { command: 'help', flags, positional, error: `Unknown flag "${arg}". Run \`godx help\`.` };
    } else {
      positional.push(arg);
    }
  }

  if (flags.help) {
    return { command: 'help', flags, positional };
  }
  if (flags.version && positional.length === 0) {
    return { command: 'version', flags, positional };
  }

  if (flags.foreground && flags.detach) {
    return {
      command: 'help',
      flags,
      positional,
      error: 'Cannot combine --foreground and --detach. Choose one execution mode.',
    };
  }

  const command = positional[0]?.toLowerCase() || 'menu';
  return { command, flags, positional: positional.slice(1) };
}

export interface CliExecutionContext {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  writer?: OutputWriter;
  interactive?: boolean;
}

function resolveTargetEndpoint(
  env: NodeJS.ProcessEnv,
  flags: ParsedCliArgs['flags']
): { host: string; port: number; url: string } {
  const runtimeDir = resolveRuntimeDir({ env });
  const state = readServerState(runtimeDir);
  if (!flags.host && flags.port === undefined && state && isProcessAlive(state.pid)) {
    return { host: state.host, port: state.port, url: state.url };
  }

  const bindEnv: NodeJS.ProcessEnv = { ...env };
  delete bindEnv.K_SERVICE;
  delete bindEnv.K_REVISION;
  delete bindEnv.CLOUD_RUN_JOB;
  delete bindEnv.GOOGLE_CLOUD_WORKSTATIONS;
  if (flags.host) bindEnv.HOST = flags.host;
  if (flags.port !== undefined) bindEnv.PORT = String(flags.port);

  const resolved = resolveBindConfig(bindEnv);
  const displayHost = resolved.host === '0.0.0.0' ? DEFAULT_LOCAL_BIND_HOST : resolved.host;
  return {
    host: resolved.host,
    port: resolved.port,
    url: `http://${displayHost}:${resolved.port}`,
  };
}

export function renderHelpText(
  projectRoot: string,
  writer: OutputWriter,
  env: NodeJS.ProcessEnv
): string {
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const meta = readPackageMeta(projectRoot);
  const lines = [
    renderBanner(caps, `GOD-X CLI  v${meta.version} — Universal Installer & Local Control`),
    `  ${s.bold('USAGE')}`,
    `    godx <command> [options]`,
    '',
    `  ${s.bold('CORE COMMANDS')}`,
    `    ${s.cyan('godx')}               Open interactive command menu (TTY) or status summary`,
    `    ${s.cyan('godx install')}       Run 8-step Universal Installer (--mode laptop|server|development)`,
    `    ${s.cyan('godx doctor')}        Diagnose OS, Node/Python runtimes, deps, config, ports, security`,
    `    ${s.cyan('godx start')}         Verify system, start local server, check health, open dashboard`,
    `    ${s.cyan('godx stop')}          Gracefully stop the running local GOD-X server`,
    `    ${s.cyan('godx restart')}       Restart the local GOD-X server cleanly`,
    `    ${s.cyan('godx status')}        Show server process status, bound URL, and runtime paths`,
    `    ${s.cyan('godx health')}        Run live HTTP health check against /api/health`,
    `    ${s.cyan('godx modules')}       List verified GOD-X modules and runtime modes`,
    `    ${s.cyan('godx logs')}          Display redacted local server logs (--lines <n>, --follow)`,
    `    ${s.cyan('godx repair')}        Diagnose & apply policy-approved repairs (--apply --approve)`,
    `    ${s.cyan('godx update')}        Backup, verify SHA-256 manifest, update, or --rollback <id>`,
    `    ${s.cyan('godx uninstall')}     Preview removal (preserves user data) and uninstall safely`,
    `    ${s.cyan('godx build')}         Build production frontend assets (\`npm run build\`)`,
    `    ${s.cyan('godx version')}       Show installed & supported runtime versions`,
    `    ${s.cyan('godx help')}          Show this command reference`,
    '',
    `  ${s.bold('OPTIONS')}`,
    `    --mode <mode>          Install mode: laptop (default) | server | development`,
    `    --port <number>        Override local HTTP port (default: 3000)`,
    `    --host <address>       Override bind address (default: 127.0.0.1)`,
    `    --foreground           Keep server attached and stream live redacted startup diagnostics`,
    `    --detach, -d           Run server in background and return to prompt`,
    `    --no-browser           Do not auto-open browser on \`godx start\``,
    `    --no-start             Complete \`godx install\` without starting the background server`,
    `    --skip-deps            Skip package installation if node_modules is already installed`,
    `    --install-service      Generate/install systemd unit in server mode (requires --approve-privileged)`,
    `    --source <dir>         Verified source directory for \`godx update\``,
    `    --manifest <file>      SHA-256 checksum manifest file for \`godx update\``,
    `    --rollback <id>        Roll back an update backup or repair job`,
    `    --confirm-uninstall    Explicitly confirm \`godx uninstall\``,
    `    --purge-user-data      Also remove .env, backups, and logs during confirmed uninstall`,
    `    --apply --approve      Approve and execute safe repairs via \`godx repair\``,
    `    --lines <number>       Number of log lines to display (default: 80)`,
    `    --follow, -f           Stream new redacted log lines until Ctrl+C`,
    `    --json                 Output machine-readable JSON`,
    '',
    `  ${s.bold('QUICK START')}`,
    `    godx install       Verify host, configure .env (127.0.0.1), and test runtime`,
    `    godx doctor        Run full cross-platform diagnostics`,
    `    godx start         Launch GOD-X at http://127.0.0.1:3000`,
    '',
  ];
  return lines.join('\n');
}

async function runInteractiveMenu(ctx: CliExecutionContext): Promise<number> {
  const env = ctx.env ?? process.env;
  const writer = ctx.writer ?? process.stdout;
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);
  const meta = readPackageMeta(ctx.projectRoot);
  const isInteractive = ctx.interactive ?? (caps.isTTY && Boolean(process.stdin.isTTY));

  writer.write(renderBanner(caps, `GOD-X INTELLIGENCE SYSTEM  v${meta.version}`));

  if (!isInteractive) {
    writer.write(
      [
        `  ${s.bold('Quick Commands:')}`,
        `    ${s.cyan('godx install')}   Run 8-step Universal Installer (laptop/server/development)`,
        `    ${s.cyan('godx start')}     Initialize, verify health, and open http://127.0.0.1:3000`,
        `    ${s.cyan('godx doctor')}    Inspect Node.js, dependencies, ports, and configuration`,
        `    ${s.cyan('godx repair')}    Run AI & deterministic diagnosis within approved policy`,
        `    ${s.cyan('godx status')}    Check local GOD-X runtime state`,
        `    ${s.cyan('godx help')}      Show full command list & options`,
        '',
      ].join('\n')
    );
    return 0;
  }

  const menuChoices: Array<{ key: string; command: string; label: string }> = [
    { key: '1', command: 'install', label: 'Install & configure GOD-X (8-step Universal Installer)' },
    { key: '2', command: 'start', label: 'Start GOD-X & open local dashboard (http://127.0.0.1:3000)' },
    { key: '3', command: 'status', label: 'Check GOD-X runtime status' },
    { key: '4', command: 'doctor', label: 'Run system & environment diagnostics' },
    { key: '5', command: 'repair', label: 'Diagnose & repair issues safely' },
    { key: '6', command: 'logs', label: 'View recent redacted server logs' },
    { key: '7', command: 'stop', label: 'Stop running local GOD-X server' },
    { key: '0', command: 'exit', label: 'Exit' },
  ];

  writer.write(`  ${s.bold('Select an action:')}\n`);
  for (const item of menuChoices) {
    writer.write(`    ${s.cyan(`[${item.key}]`)} ${item.label}\n`);
  }
  writer.write('\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('  Enter choice (0-7): ')).trim();
    rl.close();
    const chosen = menuChoices.find((m) => m.key === answer || m.command === answer.toLowerCase());
    if (!chosen || chosen.command === 'exit') {
      return 0;
    }
    return await executeCli([chosen.command], { ...ctx, interactive: false });
  } catch {
    rl.close();
    return 0;
  }
}

export async function executeCli(argv: string[], ctx: CliExecutionContext): Promise<number> {
  const env = ctx.env ?? process.env;
  const writer = ctx.writer ?? process.stdout;
  const caps = detectTerminalCapabilities(writer, env);
  const s = createStyler(caps.useColor);

  const parsed = parseCliArgs(argv);
  if (parsed.error) {
    writer.write(`  ${s.red('[✗]')} ${parsed.error}\n`);
    return 1;
  }

  const { command, flags } = parsed;

  switch (command) {
    case 'menu':
      return await runInteractiveMenu(ctx);

    case 'help':
      writer.write(renderHelpText(ctx.projectRoot, writer, env));
      return 0;

    case 'version': {
      const summary = resolveInstalledVersionSummary(ctx.projectRoot, env);
      const npmProbe = probeNpmVersion(ctx.projectRoot, { env });
      const payload = {
        name: summary.name,
        version: summary.installedVersion,
        node: process.versions.node,
        supportedNodeRange: summary.supportedNodeRange,
        supportedPythonRange: summary.supportedPythonRange,
        npm: npmProbe.version || 'unavailable',
        lockfileStrategy: summary.lockfileStrategy,
        availableUpdateNote: summary.availableUpdateNote,
        platform: process.platform,
        arch: process.arch,
      };
      if (flags.json) {
        writer.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        writer.write(
          [
            `GOD-X CLI v${payload.version}`,
            `  Node.js          : v${payload.node} (supported: ${payload.supportedNodeRange})`,
            `  npm              : ${payload.npm}`,
            `  Python (Sentinel): ${payload.supportedPythonRange}`,
            `  Lockfile         : ${payload.lockfileStrategy}`,
            `  Updates          : ${payload.availableUpdateNote}`,
            `  Platform         : ${payload.platform} (${payload.arch})`,
            '',
          ].join('\n')
        );
      }
      return 0;
    }

    case 'start': {
      const result = await startGodxServer({
        projectRoot: ctx.projectRoot,
        host: flags.host,
        port: flags.port,
        noBrowser: flags.noBrowser,
        detach: flags.detach,
        foreground: flags.foreground,
        env,
        writer,
      });
      return result.exitCode;
    }

    case 'stop': {
      const result = await stopGodxServer({
        env,
        writer,
        host: flags.host,
        port: flags.port,
      });
      return result.exitCode;
    }

    case 'restart': {
      await stopGodxServer({
        env,
        writer,
        host: flags.host,
        port: flags.port,
      });
      const result = await startGodxServer({
        projectRoot: ctx.projectRoot,
        host: flags.host,
        port: flags.port,
        noBrowser: flags.noBrowser,
        detach: flags.detach,
        foreground: flags.foreground,
        env,
        writer,
      });
      return result.exitCode;
    }

    case 'status': {
      const runtimeDir = resolveRuntimeDir({ env });
      const state = readServerState(runtimeDir);
      const pidAlive = state ? isProcessAlive(state.pid) : false;
      if (state && !pidAlive) {
        clearServerState(runtimeDir);
      }
      const target = resolveTargetEndpoint(env, flags);
      const health = await probeGodxHealth(target.url, 2000);
      const artexDir = resolveDefaultArtexDir({ env });

      const statusObj = {
        running: health.healthy || pidAlive,
        healthy: health.healthy,
        managedPid: pidAlive ? state!.pid : null,
        url: target.url,
        bindHost: target.host,
        port: target.port,
        startedAt: pidAlive ? state!.startedAt : null,
        logFile: getLogFilePath(runtimeDir),
        artex: {
          managedInPhase2: false,
          defaultPath: artexDir,
          directoryExists: fs.existsSync(artexDir),
        },
        healthLatencyMs: health.healthy ? health.latencyMs : null,
      };

      if (flags.json) {
        writer.write(`${JSON.stringify(statusObj, null, 2)}\n`);
        return 0;
      }

      const stateBadge = health.healthy
        ? s.green(caps.useUnicode ? '[✓] RUNNING & HEALTHY' : '[OK] RUNNING & HEALTHY')
        : pidAlive
          ? s.yellow('[!] RUNNING (UNHEALTHY)')
          : s.dim('[i] STOPPED');

      writer.write(
        [
          '',
          `  ${s.bold('GOD-X Local Runtime Status')}`,
          `  State       : ${stateBadge}`,
          `  URL         : ${target.url}`,
          `  Managed PID : ${statusObj.managedPid ?? 'none'}`,
          `  Log File    : ${statusObj.logFile}`,
          `  ARTEX Path  : ${artexDir} ${s.dim('(Phase 3 — independent Docker service, unmanaged in Phase 2)')}`,
          '',
        ].join('\n')
      );
      return 0;
    }

    case 'health': {
      const target = resolveTargetEndpoint(env, flags);
      const probe = await probeGodxHealth(target.url, 3000);
      const sysInfo = probe.healthy ? await probeGodxSystemInfo(target.url, 2000) : null;

      if (flags.json) {
        writer.write(
          `${JSON.stringify(
            {
              url: `${target.url}/api/health`,
              ...probe,
              systemInfo: sysInfo?.ok ? sysInfo.data : undefined,
            },
            null,
            2
          )}\n`
        );
        return probe.healthy ? 0 : 1;
      }

      if (!probe.healthy) {
        writer.write(
          `  ${s.red(caps.useUnicode ? '[✗]' : '[FAIL]')} GOD-X health check failed for ${target.url}/api/health — ${probe.error || 'Unreachable'}\n`
        );
        return 1;
      }

      writer.write(
        [
          `  ${s.green(caps.useUnicode ? '[✓]' : '[OK]')} GOD-X Health Check Passed (${formatElapsed(probe.latencyMs)})`,
          `    Endpoint         : ${target.url}/api/health (HTTP ${probe.statusCode})`,
          `    Version          : ${probe.payload?.version ?? 'unknown'}`,
          `    Uptime           : ${probe.payload?.uptimeSeconds ?? 0}s`,
          `    Gemini Provider  : ${probe.payload?.geminiConfigured ? 'configured' : 'not configured (optional)'}`,
          '',
        ].join('\n')
      );
      return 0;
    }

    case 'modules': {
      const target = resolveTargetEndpoint(env, flags);
      const probe = await probeGodxHealth(target.url, 1200);
      const modules = inspectImplementedModules(
        ctx.projectRoot,
        probe.healthy ? probe.payload : undefined
      );

      if (flags.json) {
        writer.write(
          `${JSON.stringify({ serverHealthy: probe.healthy, modules }, null, 2)}\n`
        );
        return 0;
      }

      writer.write(
        `\n  ${s.bold('GOD-X Verified Modules')} ${s.dim(`(Server: ${probe.healthy ? 'online' : 'offline'})`)}\n\n`
      );
      for (const mod of modules) {
        const badge = mod.implemented
          ? mod.runtimeMode === 'export-only'
            ? s.yellow(caps.useUnicode ? '[•]' : '[EXP]')
            : s.green(caps.useUnicode ? '[✓]' : '[OK]')
          : s.red(caps.useUnicode ? '[✗]' : '[MISS]');
        const modeTag =
          mod.runtimeMode === 'export-only'
            ? s.yellow('export-only')
            : mod.implemented
              ? s.green('implemented')
              : s.red('missing');
        writer.write(
          `  ${badge} ${s.bold(mod.name.padEnd(28))} ${modeTag.padEnd(20)} ${s.dim(mod.summary)}\n`
        );
      }
      writer.write('\n');
      return 0;
    }

    case 'logs': {
      const runtimeDir = resolveRuntimeDir({ env });
      const logFile = getLogFilePath(runtimeDir);
      if (!fs.existsSync(logFile)) {
        writer.write(`  ${s.dim('[i]')} No local server log file found yet at ${logFile}\n`);
        return 0;
      }

      const lines = readRedactedLogTail(logFile, flags.lines);
      writer.write(`  ${s.dim(`Log file: ${logFile} (last ${lines.length} lines, secrets redacted)`)}\n\n`);
      for (const line of lines) {
        writer.write(`${line}\n`);
      }

      if (!flags.follow) {
        return 0;
      }

      writer.write(`\n  ${s.dim('Following logs (press Ctrl+C to stop)...')}\n`);
      let offset = fs.statSync(logFile).size;
      await new Promise<void>((resolve) => {
        const watcher = fs.watch(logFile, () => {
          try {
            const stat = fs.statSync(logFile);
            if (stat.size <= offset) return;
            const fd = fs.openSync(logFile, 'r');
            const buf = Buffer.alloc(stat.size - offset);
            fs.readSync(fd, buf, 0, buf.length, offset);
            fs.closeSync(fd);
            offset = stat.size;
            writer.write(redactSecrets(buf.toString('utf8')));
          } catch {
            // Ignore transient read race
          }
        });
        const stop = () => {
          watcher.close();
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
      return 0;
    }

    case 'doctor': {
      const checks = await runDoctorDiagnostics(ctx.projectRoot, env);
      const hasFailures = checks.some((c) => c.status === 'fail');

      if (flags.json) {
        writer.write(`${JSON.stringify({ ok: !hasFailures, checks }, null, 2)}\n`);
        return hasFailures ? 1 : 0;
      }

      const cfg = inspectEnvConfiguration(ctx.projectRoot, env);
      writer.write(renderBanner(caps, 'GOD-X SYSTEM DOCTOR'));
      for (const item of checks) {
        const badge =
          item.status === 'pass'
            ? s.green(caps.useUnicode ? '[✓]' : '[OK]')
            : item.status === 'warn'
              ? s.yellow(caps.useUnicode ? '[!]' : '[WARN]')
              : s.red(caps.useUnicode ? '[✗]' : '[FAIL]');
        writer.write(`  ${badge} ${s.bold(item.name)} ${s.dim(`— ${item.detail}`)}\n`);
        if (item.remediation) {
          writer.write(`      ${s.cyan('Fix:')} ${item.remediation}\n`);
        }
      }
      writer.write(
        `\n  ${s.dim(`Configured local bind: http://${cfg.bindHost}:${cfg.bindPort}`)}\n\n`
      );
      return hasFailures ? 1 : 0;
    }

    case 'build':
      return await runNpmLifecycleTask(
        ctx.projectRoot,
        'Building GOD-X production bundle',
        ['run', 'build'],
        writer,
        env
      );

    case 'install': {
      const res = await runUniversalInstall({
        projectRoot: ctx.projectRoot,
        mode: flags.mode ?? 'laptop',
        host: flags.host,
        port: flags.port,
        env,
        writer: flags.json ? { write: () => {} } : writer,
        skipDeps: flags.skipDeps,
        noStart: flags.noStart,
        installService: flags.installService,
        approvePrivileged: flags.approvePrivileged,
      });
      if (flags.json) {
        writer.write(`${JSON.stringify(res, null, 2)}\n`);
      }
      return res.exitCode;
    }

    case 'update': {
      if (flags.rollback) {
        const rb = rollbackSafeUpdate({ backupId: flags.rollback, env });
        if (flags.json) {
          writer.write(`${JSON.stringify(rb, null, 2)}\n`);
        } else if (rb.ok) {
          writer.write(
            `  ${s.green('[OK]')} Rolled back backup ${flags.rollback}: restored ${rb.restoredFiles.length} file(s), removed ${rb.removedNewFiles.length} newly added file(s).\n`
          );
        } else {
          writer.write(`  ${s.red('[FAIL]')} ${rb.error}\n`);
        }
        return rb.ok ? 0 : 1;
      }

      if (!flags.source || !flags.manifest) {
        const msg =
          'Safe update requires both `--source <verified-dir>` and `--manifest <sha256-manifest>`. GOD-X never downloads unverified or unpinned code.';
        if (flags.json) {
          writer.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
        } else {
          writer.write(
            [
              `  ${s.yellow('[!]')} ${msg}`,
              `  ${s.dim('Example: godx update --source ./extracted-release --manifest ./PHASE2_HANDOFF_MANIFEST.json')}`,
              `  ${s.dim('Rollback: godx update --rollback <backup-id>')}`,
              '',
            ].join('\n')
          );
        }
        return 1;
      }

      const updateRes = await runSafeUpdate({
        projectRoot: ctx.projectRoot,
        sourceDir: flags.source,
        manifestPath: flags.manifest,
        env,
      });
      if (flags.json) {
        writer.write(`${JSON.stringify(updateRes, null, 2)}\n`);
      } else if (updateRes.ok) {
        writer.write(
          [
            `  ${s.green('[OK]')} Updated ${updateRes.updatedFiles.length} verified file(s).`,
            `  ${s.dim(`Backup ID (for rollback): ${updateRes.backupId}`)}`,
            `  ${s.cyan('Next:')} Run \`godx doctor\` and \`godx restart\` to verify live health.`,
            '',
          ].join('\n')
        );
      } else {
        writer.write(`  ${s.red('[FAIL]')} ${updateRes.error}\n`);
      }
      return updateRes.ok ? 0 : 1;
    }

    case 'uninstall': {
      const plan = planSafeUninstall({
        projectRoot: ctx.projectRoot,
        env,
        purgeUserData: flags.purgeUserData,
      });

      if (!flags.confirmUninstall) {
        if (flags.json) {
          writer.write(
            `${JSON.stringify({ ok: false, requiresConfirmation: true, plan }, null, 2)}\n`
          );
          return 1;
        }
        writer.write(
          [
            '',
            `  ${s.bold('GOD-X Safe Uninstall Preview')}`,
            `  Items scheduled for removal (${plan.willRemove.length}):`,
            ...(plan.willRemove.length > 0
              ? plan.willRemove.map((p) => `    - ${p}`)
              : ['    (no build or temporary state files present)']),
            `  User data preserved (${plan.willPreserveUserData.length}):`,
            ...(plan.willPreserveUserData.length > 0
              ? plan.willPreserveUserData.map((p) => `    + ${p}`)
              : ['    (none detected)']),
            '',
            `  ${s.yellow('[!]')} Confirmation required. Re-run with \`godx uninstall --confirm-uninstall\` to proceed.`,
            `  ${s.dim('User data (.env, backups, logs) is preserved unless you also pass --purge-user-data.')}`,
            '',
          ].join('\n')
        );
        return 1;
      }

      const uninstallRes = await runSafeUninstall({
        projectRoot: ctx.projectRoot,
        env,
        confirmed: true,
        purgeUserData: flags.purgeUserData,
        writer: flags.json ? { write: () => {} } : writer,
      });
      if (flags.json) {
        writer.write(`${JSON.stringify(uninstallRes, null, 2)}\n`);
      } else if (uninstallRes.ok) {
        writer.write(
          [
            `  ${s.green('[OK]')} GOD-X uninstall completed.`,
            `    Removed   : ${uninstallRes.removed.length} item(s)`,
            `    Preserved : ${uninstallRes.preservedUserData.length} user data item(s)`,
            '',
          ].join('\n')
        );
      } else {
        writer.write(`  ${s.red('[FAIL]')} ${uninstallRes.error}\n`);
      }
      return uninstallRes.ok ? 0 : 1;
    }

    case 'repair': {
      const repairRes = await runCliRepair({
        projectRoot: ctx.projectRoot,
        env,
        apply: flags.apply,
        approve: flags.approve,
        rollbackJobId: flags.rollback,
      });
      if (flags.json) {
        writer.write(`${JSON.stringify(repairRes, null, 2)}\n`);
        return repairRes.ok ? 0 : 1;
      }

      writer.write(`\n  ${s.bold('GOD-X Repair Engine')} ${s.dim(`(mode: ${repairRes.mode})`)}\n`);
      writer.write(`  Summary  : ${repairRes.summary}\n`);
      if (repairRes.findings.length > 0) {
        writer.write(`  Findings (${repairRes.findings.length}):\n`);
        for (const f of repairRes.findings) {
          writer.write(`    - [${f.severity.toUpperCase()}] ${f.title} — ${f.probableCause}\n`);
        }
      }
      if (repairRes.actions.length > 0) {
        writer.write(`  Proposed Actions (${repairRes.actions.length}):\n`);
        for (const a of repairRes.actions) {
          writer.write(
            `    - (${a.risk}) ${a.type}: ${a.description}${a.requiresApproval ? ' [approval required]' : ''}\n`
          );
        }
        if (!flags.apply) {
          writer.write(
            `\n  ${s.cyan('Next:')} Review proposed actions above, then run \`godx repair --apply --approve\` to execute safely with rollback.\n`
          );
        }
      }
      if (repairRes.jobId) {
        writer.write(`  Job ID   : ${repairRes.jobId} (${repairRes.jobStatus || repairRes.mode})\n`);
      }
      writer.write('\n');
      return repairRes.ok ? 0 : 1;
    }

    default:
      writer.write(
        `  ${s.red('[✗]')} Unknown command "${command}". Run \`godx help\` to see all supported commands.\n`
      );
      return 1;
  }
}
