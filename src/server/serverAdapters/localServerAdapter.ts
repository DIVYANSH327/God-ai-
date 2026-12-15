import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildNpmCommand,
  checkRequiredDependencies,
  evaluateRuntimeCompatibility,
  inspectEnvConfiguration,
  probeCommandVersion,
  probeNpmVersion,
  probePython3Version,
  readPackageMeta,
  verifyHealthRouteDefined,
} from '../../cli/checks.ts';
import { redactSecrets } from '../../cli/redact.ts';
import {
  getLogFilePath,
  isProcessAlive,
  isTcpPortOpen,
  probeGodxHealth,
  readServerState,
  resolveRuntimeDir,
} from '../../cli/runtimeState.ts';
import { readRedactedLogTail } from '../../cli/serverControl.ts';
import type {
  DiagnosticFinding,
  DiagnosticReport,
  ExecutionReport,
  HealthReport,
  InstallationInventory,
  InstallationPlan,
  RemediationAction,
  ServerAdapter,
  ServerCapabilities,
  ServerPlatform,
  ServerTarget,
} from './adapterTypes.ts';

export function isPathWithinAllowedRoots(candidatePath: string, allowedRoots: string[]): boolean {
  if (!candidatePath || !candidatePath.trim() || allowedRoots.length === 0) {
    return false;
  }
  const normalizedCandidate = path.resolve(candidatePath);
  for (const root of allowedRoots) {
    if (!root || !root.trim()) continue;
    const normalizedRoot = path.resolve(root);
    if (
      normalizedCandidate === normalizedRoot ||
      normalizedCandidate.startsWith(normalizedRoot + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

export function detectLocalPlatform(nodePlatform: NodeJS.Platform = process.platform): ServerPlatform {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'linux';
}

export interface LocalAdapterOptions {
  platformOverride?: 'windows' | 'linux' | 'macos';
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  spawnSyncFn?: typeof spawnSync;
}

/**
 * Local OS ServerAdapter supporting Windows, Linux, and macOS local targets.
 * Uses platform-specific package/service manager probing without shell interpolation,
 * and enforces strict target.allowedPaths confinement before every filesystem write.
 */
export class LocalServerAdapter implements ServerAdapter {
  public readonly platform: ServerPlatform;
  public readonly connectionType = 'local' as const;
  private readonly projectRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnSyncFn: typeof spawnSync;

  constructor(options?: LocalAdapterOptions) {
    this.platform = options?.platformOverride ?? detectLocalPlatform();
    this.projectRoot = options?.projectRoot ?? process.cwd();
    this.env = options?.env ?? process.env;
    this.spawnSyncFn = options?.spawnSyncFn ?? spawnSync;
  }

  private assertAuthorized(target: ServerTarget): void {
    if (!target.authorized) {
      throw new Error(`Target "${target.id}" is not authorized for operations.`);
    }
  }

  private resolveInstallRoot(target: ServerTarget): string {
    return path.resolve(target.allowedPaths[0] || this.projectRoot);
  }

  public async detect(target: ServerTarget): Promise<ServerCapabilities> {
    this.assertAuthorized(target);
    const installRoot = this.resolveInstallRoot(target);
    const cwd = fs.existsSync(installRoot) ? installRoot : this.projectRoot;

    const runtimeVersions: Record<string, string> = {
      node: process.versions.node,
    };

    const npmProbe = probeNpmVersion(cwd, { env: this.env, spawnSyncFn: this.spawnSyncFn });
    if (npmProbe.available && npmProbe.version) {
      runtimeVersions.npm = npmProbe.version;
    }

    const pyProbe = probePython3Version(cwd);
    if (pyProbe.available && pyProbe.version) {
      runtimeVersions.python = pyProbe.version;
    }

    const javaProbe = probeCommandVersion('java', ['-version'], cwd, {
      env: this.env,
      spawnSyncFn: this.spawnSyncFn,
    });
    if (javaProbe.available && javaProbe.version) {
      runtimeVersions.java = javaProbe.version;
    }

    const dockerProbe = probeCommandVersion('docker', ['--version'], cwd, {
      env: this.env,
      spawnSyncFn: this.spawnSyncFn,
    });

    const packageManagers: string[] = [];
    if (npmProbe.available) packageManagers.push('npm');
    const platformManagers =
      this.platform === 'windows'
        ? ['winget', 'choco', 'scoop']
        : this.platform === 'macos'
          ? ['brew']
          : ['apt-get', 'dnf', 'yum', 'apk'];

    for (const pm of platformManagers) {
      const probe = probeCommandVersion(pm, ['--version'], cwd, {
        env: this.env,
        spawnSyncFn: this.spawnSyncFn,
      });
      if (probe.available) {
        packageManagers.push(pm);
      }
    }

    const serviceManagers =
      this.platform === 'windows'
        ? ['windows-service-control', 'node-child-process']
        : this.platform === 'macos'
          ? ['launchd', 'node-child-process']
          : ['systemd', 'node-child-process'];

    let availableDiskBytes: number | undefined;
    try {
      const stats = fs.statfsSync(cwd);
      availableDiskBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      availableDiskBytes = undefined;
    }

    const candidatePorts = [target.port ?? 3000, 3001, 8080];
    const availablePorts: number[] = [];
    for (const p of candidatePorts) {
      const inUse = await isTcpPortOpen(target.host || '127.0.0.1', p, 250);
      if (!inUse) availablePorts.push(p);
    }

    const compat = evaluateRuntimeCompatibility(cwd);
    const runtimeWarnings: string[] = [];
    if (compat.nodeStatus !== 'supported') {
      runtimeWarnings.push(compat.nodeMessage);
    }
    if (compat.pythonStatus === 'warning-untested') {
      runtimeWarnings.push(compat.pythonMessage);
    }

    return {
      os: `${this.platform} (${os.release()})`,
      architecture: os.arch(),
      runtimeVersions,
      packageManagers,
      availableDiskBytes,
      availableMemoryBytes: os.freemem(),
      availablePorts,
      dockerAvailable: dockerProbe.available,
      serviceManagers,
      runtimeWarnings,
      supported: true,
    };
  }

  public async healthCheck(target: ServerTarget, application: string): Promise<HealthReport> {
    this.assertAuthorized(target);
    const host = target.host || '127.0.0.1';
    const port = target.port ?? 3000;
    const baseUrl = target.healthUrl
      ? target.healthUrl.replace(/\/api\/health\/?$/, '')
      : `http://${host}:${port}`;
    const runtimeDir = resolveRuntimeDir({ env: this.env });
    const runtimeState = readServerState(runtimeDir);
    const managedAlive = runtimeState ? isProcessAlive(runtimeState.pid) : false;
    const portListening = await isTcpPortOpen(host, port, 400);
    const probe = await probeGodxHealth(baseUrl, 2000);

    return {
      targetId: target.id,
      application,
      url: `${baseUrl}/api/health`,
      checkedAtIso: new Date().toISOString(),
      processAlive: managedAlive || probe.reachable,
      portListening,
      healthy: Boolean(
        portListening &&
          probe.healthy &&
          probe.statusCode === 200 &&
          probe.payload?.ok === true &&
          probe.payload?.status === 'ready'
      ),
      statusCode: probe.statusCode,
      latencyMs: probe.latencyMs,
      responseStatus: probe.payload?.status,
      error: probe.error,
    };
  }

  public async inspect(target: ServerTarget, application: string): Promise<InstallationInventory> {
    this.assertAuthorized(target);
    const installPath = this.resolveInstallRoot(target);
    const requiredFiles = ['package.json', 'server.ts', 'index.html'];
    const detectedFiles: string[] = [];
    const missingFiles: string[] = [];

    for (const rel of requiredFiles) {
      const full = path.join(installPath, rel);
      if (fs.existsSync(full)) {
        detectedFiles.push(rel);
      } else {
        missingFiles.push(rel);
      }
    }

    const pkgExists = detectedFiles.includes('package.json');
    const meta = pkgExists ? readPackageMeta(installPath) : { name: application, version: 'unknown' };
    const deps = checkRequiredDependencies(installPath);
    const compat = evaluateRuntimeCompatibility(installPath);
    const healthRoute = verifyHealthRouteDefined(installPath);
    const health = await this.healthCheck(target, application);

    const configIssues: string[] = [];
    let configValid = true;
    if (pkgExists) {
      try {
        inspectEnvConfiguration(installPath, this.env);
      } catch (err) {
        configValid = false;
        configIssues.push(err instanceof Error ? err.message : String(err));
      }
    }

    const incompatibleRuntimes: string[] = [];
    if (compat.nodeStatus === 'unsupported') {
      incompatibleRuntimes.push(compat.nodeMessage);
    }

    let state: InstallationInventory['state'] = 'not-installed';
    if (detectedFiles.length === 0) {
      state = 'not-installed';
    } else if (incompatibleRuntimes.length > 0) {
      state = 'incompatible-runtime';
    } else if (!configValid) {
      state = 'config-invalid';
    } else if (missingFiles.length > 0 || !deps.ok) {
      state = 'partially-installed';
    } else if (health.healthy && healthRoute.exists) {
      state = 'healthy';
    } else {
      state = 'degraded';
    }

    return {
      targetId: target.id,
      application,
      installPath,
      state,
      installedVersion: pkgExists && meta.version !== 'unknown' ? meta.version : null,
      supportedVersionRange: compat.nodeSupportedRange,
      detectedFiles,
      missingFiles,
      missingDependencies: deps.missing,
      incompatibleRuntimes,
      configValid,
      configIssues,
      healthRouteDefined: healthRoute.exists,
      portListening: health.portListening,
      healthStatus: health.healthy ? 'healthy' : health.portListening ? 'unhealthy' : 'unreachable',
      inspectedAtIso: new Date().toISOString(),
    };
  }

  public async diagnose(target: ServerTarget, application: string): Promise<DiagnosticReport> {
    this.assertAuthorized(target);
    const capabilities = await this.detect(target);
    const inventory = await this.inspect(target, application);
    const health = await this.healthCheck(target, application);
    const runtimeDir = resolveRuntimeDir({ env: this.env });
    const logFile = getLogFilePath(runtimeDir);
    const logExists = fs.existsSync(logFile);
    const logExcerpt = logExists ? readRedactedLogTail(logFile, 40) : [];
    const findings: DiagnosticFinding[] = [];

    if (inventory.incompatibleRuntimes.length > 0) {
      findings.push({
        id: `find-runtime-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'critical',
        component: 'runtime',
        title: 'Incompatible Node.js runtime detected',
        evidence: inventory.incompatibleRuntimes,
        probableCause: 'Installed Node.js runtime does not satisfy dependency engines.',
        confidence: 0.96,
      });
    } else if (capabilities.runtimeWarnings && capabilities.runtimeWarnings.length > 0) {
      findings.push({
        id: `find-runtime-warn-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'warning',
        component: 'runtime',
        title: 'Pre-release or untested runtime detected',
        evidence: capabilities.runtimeWarnings,
        probableCause: 'Running an alpha/untested Node.js or Python runtime outside verified LTS ranges.',
        confidence: 0.88,
      });
    }

    if (inventory.missingDependencies.length > 0) {
      findings.push({
        id: `find-deps-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'dependencies',
        title: `Missing required packages (${inventory.missingDependencies.join(', ')})`,
        evidence: [`Missing under ${path.join(inventory.installPath, 'node_modules')}`],
        probableCause: 'Dependency installation was skipped or interrupted.',
        confidence: 0.97,
        affectedPaths: [path.join(inventory.installPath, 'node_modules')],
      });
    }

    if (!inventory.healthRouteDefined && inventory.detectedFiles.includes('server.ts')) {
      findings.push({
        id: `find-health-route-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'http-server',
        title: 'Missing GET /api/health route in server.ts',
        evidence: ['server.ts does not declare app.get("/api/health", ...)'],
        probableCause: 'Health check route was removed or renamed.',
        confidence: 0.95,
        affectedPaths: [path.join(inventory.installPath, 'server.ts')],
      });
    }

    if (!inventory.configValid) {
      findings.push({
        id: `find-cfg-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'configuration',
        title: 'Invalid server configuration',
        evidence: inventory.configIssues,
        probableCause: 'Environment bind host/port or .env formatting is invalid.',
        confidence: 0.94,
        affectedPaths: [path.join(inventory.installPath, '.env')],
      });
    }

    if (!health.healthy) {
      findings.push({
        id: `find-health-${crypto.randomBytes(3).toString('hex')}`,
        severity: health.portListening ? 'error' : 'warning',
        component: 'service-health',
        title: health.portListening
          ? 'Port is open but /api/health verification failed'
          : 'Service is not listening on configured port',
        evidence: [
          `Health URL: ${health.url}`,
          `Port listening: ${health.portListening}`,
          `Error: ${health.error || 'Unreachable'}`,
        ],
        probableCause: health.portListening
          ? 'Port conflict with another process or unhealthy server response.'
          : 'Server process is stopped or exited during startup.',
        confidence: 0.91,
        affectedServices: [application],
      });
    }

    if (!logExists || logExcerpt.length === 0) {
      findings.push({
        id: `find-log-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'info',
        component: 'logging',
        title: logExists ? 'Runtime log file is empty' : 'Runtime log directory/file unavailable',
        evidence: [`Expected log file: ${logFile}`],
        probableCause: 'Server has not started via CLI yet or previous crash did not flush logs.',
        confidence: 0.85,
        affectedPaths: [runtimeDir],
      });
    }

    return {
      id: `diag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      targetId: target.id,
      application,
      collectedAtIso: new Date().toISOString(),
      capabilities,
      inventory,
      health,
      logExcerpt,
      logAvailable: logExists && logExcerpt.length > 0,
      findings,
    };
  }

  public async install(target: ServerTarget, plan: InstallationPlan): Promise<ExecutionReport> {
    this.assertAuthorized(target);
    const startedAtIso = new Date().toISOString();
    const logs: string[] = [];
    const changedPaths: string[] = [];

    if (!isPathWithinAllowedRoots(plan.installPath, target.allowedPaths)) {
      return {
        ok: false,
        targetId: target.id,
        operation: 'install',
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        exitCode: 1,
        logs: [`Blocked install path outside target allowlist: ${plan.installPath}`],
        changedPaths,
        error: 'Install path is outside approved target directories.',
      };
    }

    for (const step of plan.steps) {
      if (step.kind === 'create-directory' && step.targetPath) {
        if (!isPathWithinAllowedRoots(step.targetPath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: 'install',
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Directory outside allowedPaths: ${step.targetPath}`,
          };
        }
        fs.mkdirSync(step.targetPath, { recursive: true });
        changedPaths.push(step.targetPath);
        logs.push(redactSecrets(`Created directory: ${step.targetPath}`));
      } else if (step.kind === 'install-dependencies') {
        const spec = buildNpmCommand(['ci', '--no-audit', '--no-fund'], process.platform, {
          env: this.env,
        });
        const lockExists = fs.existsSync(path.join(plan.installPath, 'package-lock.json'));
        const args = lockExists ? spec.args : buildNpmCommand(['install', '--no-audit', '--no-fund'], process.platform, { env: this.env }).args;
        const res = this.spawnSyncFn(spec.command, args, {
          cwd: plan.installPath,
          env: this.env,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 180_000,
        });
        if (res.stdout) logs.push(redactSecrets(String(res.stdout).slice(0, 1000)));
        if (res.stderr) logs.push(redactSecrets(String(res.stderr).slice(0, 1000)));
        if (res.error || res.status !== 0) {
          return {
            ok: false,
            targetId: target.id,
            operation: 'install',
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: res.status ?? 1,
            logs,
            changedPaths,
            error: res.error?.message || `npm install exited with status ${res.status}`,
          };
        }
      } else if (step.kind === 'build-application') {
        const spec = buildNpmCommand(['run', 'build'], process.platform, { env: this.env });
        const res = this.spawnSyncFn(spec.command, spec.args, {
          cwd: plan.installPath,
          env: this.env,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 180_000,
        });
        if (res.error || res.status !== 0) {
          return {
            ok: false,
            targetId: target.id,
            operation: 'install',
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: res.status ?? 1,
            logs,
            changedPaths,
            error: res.error?.message || `Build failed with status ${res.status}`,
          };
        }
        logs.push('Production build succeeded.');
      }
    }

    return {
      ok: true,
      targetId: target.id,
      operation: 'install',
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      exitCode: 0,
      logs,
      changedPaths,
    };
  }

  public async executeRemediation(
    target: ServerTarget,
    action: RemediationAction
  ): Promise<ExecutionReport> {
    this.assertAuthorized(target);
    const startedAtIso = new Date().toISOString();
    const logs: string[] = [];
    const changedPaths: string[] = [];
    const installRoot = this.resolveInstallRoot(target);

    switch (action.type) {
      case 'create-directory': {
        const dirPath = String(action.parameters.path || '');
        if (!isPathWithinAllowedRoots(dirPath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Disallowed path outside target allowlist: ${dirPath}`,
          };
        }
        const existedBefore = fs.existsSync(dirPath);
        fs.mkdirSync(dirPath, { recursive: true });
        if (!existedBefore) changedPaths.push(path.resolve(dirPath));
        logs.push(`Ensured directory exists: ${path.resolve(dirPath)}`);
        return {
          ok: true,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: 0,
          logs,
          changedPaths,
        };
      }

      case 'verify-dependency': {
        const checkPath = String(action.parameters.projectRoot || installRoot);
        if (!isPathWithinAllowedRoots(checkPath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Disallowed projectRoot: ${checkPath}`,
          };
        }
        const deps = checkRequiredDependencies(checkPath);
        logs.push(
          deps.ok
            ? 'All required dependencies verified in node_modules.'
            : `Missing packages: ${deps.missing.join(', ')}`
        );
        return {
          ok: deps.ok,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: deps.ok ? 0 : 1,
          logs,
          changedPaths,
          ...(deps.ok ? {} : { error: `Missing packages: ${deps.missing.join(', ')}` }),
        };
      }

      case 'run-health-check': {
        const appName = String(action.parameters.application || 'god-x');
        const report = await this.healthCheck(target, appName);
        logs.push(
          `Health probe ${report.url}: status=${report.statusCode ?? 'unreachable'} healthy=${report.healthy}`
        );
        return {
          ok: report.healthy,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: report.healthy ? 0 : 1,
          logs,
          changedPaths,
          ...(report.healthy ? {} : { error: report.error || 'Health check failed' }),
        };
      }

      case 'repair-configuration': {
        const filePath = String(action.parameters.path || '');
        const key = String(action.parameters.key || '');
        const value = String(action.parameters.value || '');
        if (!isPathWithinAllowedRoots(filePath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Configuration path outside allowedPaths: ${filePath}`,
          };
        }
        if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key) || /[\r\n\0]/.test(value)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: 'Invalid configuration key or value.',
          };
        }
        const resolved = path.resolve(filePath);
        const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
        const lines = existing ? existing.split(/\r?\n/) : [];
        let updated = false;
        const nextLines = lines.map((line) => {
          if (line.trim().startsWith(`${key}=`)) {
            updated = true;
            return `${key}=${value}`;
          }
          return line;
        });
        if (!updated) {
          nextLines.push(`${key}=${value}`);
        }
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, `${nextLines.filter((l, i) => i < nextLines.length - 1 || l !== '').join('\n')}\n`, 'utf8');
        changedPaths.push(resolved);
        logs.push(redactSecrets(`Updated ${key} in ${resolved}`));
        return {
          ok: true,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: 0,
          logs,
          changedPaths,
        };
      }

      case 'install-dependency': {
        const checkPath = String(action.parameters.projectRoot || installRoot);
        if (!isPathWithinAllowedRoots(checkPath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Disallowed install directory: ${checkPath}`,
          };
        }
        const spec = buildNpmCommand(['install', '--no-audit', '--no-fund'], process.platform, {
          env: this.env,
        });
        const res = this.spawnSyncFn(spec.command, spec.args, {
          cwd: checkPath,
          env: this.env,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 180_000,
        });
        logs.push(redactSecrets(String(res.stdout || res.stderr || '').slice(0, 600)));
        return {
          ok: !res.error && res.status === 0,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: res.status ?? 1,
          logs,
          changedPaths,
          ...(res.error || res.status !== 0
            ? { error: res.error?.message || `npm install exited with ${res.status}` }
            : {}),
        };
      }

      case 'rebuild-application': {
        const checkPath = String(action.parameters.projectRoot || installRoot);
        if (!isPathWithinAllowedRoots(checkPath, target.allowedPaths)) {
          return {
            ok: false,
            targetId: target.id,
            operation: action.type,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            exitCode: 1,
            logs,
            changedPaths,
            error: `Disallowed rebuild directory: ${checkPath}`,
          };
        }
        const spec = buildNpmCommand(['run', 'build'], process.platform, { env: this.env });
        const res = this.spawnSyncFn(spec.command, spec.args, {
          cwd: checkPath,
          env: this.env,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 180_000,
        });
        logs.push(redactSecrets(String(res.stdout || res.stderr || '').slice(0, 600)));
        return {
          ok: !res.error && res.status === 0,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: res.status ?? 1,
          logs,
          changedPaths,
          ...(res.error || res.status !== 0
            ? { error: res.error?.message || `Build exited with ${res.status}` }
            : {}),
        };
      }

      case 'restart-service': {
        // Only verifies service health / signals controlled restart; never executes arbitrary shell commands
        const report = await this.healthCheck(target, String(action.parameters.application || 'god-x'));
        logs.push(`Verified target service state during restart check (healthy=${report.healthy}).`);
        return {
          ok: report.healthy,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: report.healthy ? 0 : 1,
          logs,
          changedPaths,
          ...(report.healthy ? {} : { error: report.error || 'Service is not responding after restart check.' }),
        };
      }

      default:
        return {
          ok: false,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: 1,
          logs,
          changedPaths,
          error: `Action type "${action.type}" is delegated to rollback/policy handlers or unsupported on local adapter.`,
        };
    }
  }
}
