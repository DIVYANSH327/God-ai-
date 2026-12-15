import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { redactSecrets } from '../../cli/redact.ts';
import type {
  DiagnosticReport,
  ExecutionReport,
  HealthReport,
  InstallationInventory,
  InstallationPlan,
  RemediationAction,
  ServerAdapter,
  ServerCapabilities,
  ServerTarget,
} from './adapterTypes.ts';

export interface SshCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SshExecutorFn = (
  args: string[],
  target: ServerTarget
) => Promise<SshCommandResult>;

const SAFE_HOSTNAME_PATTERN = /^[a-zA-Z0-9._-]{1,253}$/;
const SAFE_USER_PATTERN = /^[a-z_][a-z0-9._-]{0,63}$/i;
const SAFE_POSIX_PATH_PATTERN = /^\/[a-zA-Z0-9._/-]{1,240}$/;

function isSafeRemotePath(remotePath: string, allowedPaths: string[]): boolean {
  if (!SAFE_POSIX_PATH_PATTERN.test(remotePath) || remotePath.includes('..')) {
    return false;
  }
  return allowedPaths.some((root) => {
    if (!SAFE_POSIX_PATH_PATTERN.test(root) || root.includes('..')) return false;
    const cleanRoot = root.replace(/\/+$/, '');
    const cleanTarget = remotePath.replace(/\/+$/, '');
    return cleanTarget === cleanRoot || cleanTarget.startsWith(`${cleanRoot}/`);
  });
}

function isSafeHealthUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 256 || /[\s\r\n\0]/.test(rawUrl) || rawUrl.startsWith('-')) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Authorized Linux Remote SSH ServerAdapter.
 * Security invariants:
 * - Requires explicit target.authorized === true and credentialRef.
 * - Always enforces strict host-key verification (`StrictHostKeyChecking=yes`, `BatchMode=yes`).
 * - Never disables host-key verification and never executes arbitrary shell strings.
 * - Never logs private keys, passphrases, or credential values.
 */
export class SshServerAdapter implements ServerAdapter {
  public readonly platform = 'linux' as const;
  public readonly connectionType = 'ssh' as const;
  private readonly executor: SshExecutorFn;

  constructor(options?: { executor?: SshExecutorFn }) {
    this.executor = options?.executor ?? SshServerAdapter.defaultSshExecutor;
  }

  public static buildSafeSshArgs(target: ServerTarget, remoteArgs: string[]): string[] {
    if (!target.authorized) {
      throw new Error(`SSH target "${target.id}" is not authorized.`);
    }
    if (!target.host || !SAFE_HOSTNAME_PATTERN.test(target.host)) {
      throw new Error('Invalid or missing SSH hostname.');
    }
    const sshUser = target.sshUser || 'godx';
    if (!SAFE_USER_PATTERN.test(sshUser)) {
      throw new Error('Invalid SSH username.');
    }
    if (!target.credentialRef || !target.credentialRef.trim()) {
      throw new Error('SSH target requires a secure credentialRef (never raw private keys in logs).');
    }

    const port = target.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid SSH port.');
    }

    const args: string[] = [
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=10',
      '-p',
      String(port),
    ];

    if (
      target.knownHostsPath &&
      SAFE_POSIX_PATH_PATTERN.test(target.knownHostsPath) &&
      !target.knownHostsPath.includes('..')
    ) {
      args.push('-o', `UserKnownHostsFile=${target.knownHostsPath}`);
    }

    args.push(`${sshUser}@${target.host}`, ...remoteArgs);
    return args;
  }

  private static async defaultSshExecutor(args: string[]): Promise<SshCommandResult> {
    const res = spawnSync('ssh', args, {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    return {
      exitCode: res.status ?? 1,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' ? res.stderr : res.error?.message || '',
    };
  }

  private async runPredefinedRemoteCommand(
    target: ServerTarget,
    commandArgs: string[]
  ): Promise<SshCommandResult> {
    const sshArgs = SshServerAdapter.buildSafeSshArgs(target, commandArgs);
    return this.executor(sshArgs, target);
  }

  public async detect(target: ServerTarget): Promise<ServerCapabilities> {
    const uname = await this.runPredefinedRemoteCommand(target, ['uname', '-s', '-r', '-m']);
    if (uname.exitCode !== 0) {
      throw new Error(
        `SSH capability detection failed: ${redactSecrets(uname.stderr || 'unreachable')}`
      );
    }
    const parts = uname.stdout.trim().split(/\s+/);
    const nodeRes = await this.runPredefinedRemoteCommand(target, ['node', '--version']);
    const npmRes = await this.runPredefinedRemoteCommand(target, ['npm', '--version']);
    const dockerRes = await this.runPredefinedRemoteCommand(target, ['docker', '--version']);

    const runtimeVersions: Record<string, string> = {};
    if (nodeRes.exitCode === 0 && nodeRes.stdout.trim()) {
      runtimeVersions.node = nodeRes.stdout.trim().replace(/^v/, '');
    }
    if (npmRes.exitCode === 0 && npmRes.stdout.trim()) {
      runtimeVersions.npm = npmRes.stdout.trim();
    }

    return {
      os: parts.slice(0, 2).join(' ') || 'linux',
      architecture: parts[2] || 'x86_64',
      runtimeVersions,
      packageManagers: npmRes.exitCode === 0 ? ['npm'] : [],
      availablePorts: [],
      dockerAvailable: dockerRes.exitCode === 0,
      serviceManagers: ['systemd'],
      supported: true,
    };
  }

  public async healthCheck(target: ServerTarget, application: string): Promise<HealthReport> {
    const healthUrl = target.healthUrl || 'http://127.0.0.1:3000/api/health';
    if (!isSafeHealthUrl(healthUrl)) {
      throw new Error('Invalid remote healthUrl. Only valid http:// or https:// URLs are permitted.');
    }
    const started = Date.now();
    const res = await this.runPredefinedRemoteCommand(target, [
      'curl',
      '-fsS',
      '--max-time',
      '5',
      '--',
      healthUrl,
    ]);
    const latencyMs = Date.now() - started;
    let healthy = false;
    let responseStatus: string | undefined;
    if (res.exitCode === 0) {
      try {
        const parsed = JSON.parse(res.stdout) as { ok?: boolean; status?: string };
        healthy = parsed.ok === true && parsed.status === 'ready';
        responseStatus = parsed.status;
      } catch {
        healthy = false;
      }
    }
    return {
      targetId: target.id,
      application,
      url: healthUrl,
      checkedAtIso: new Date().toISOString(),
      processAlive: res.exitCode === 0,
      portListening: res.exitCode === 0,
      healthy,
      statusCode: res.exitCode === 0 ? 200 : null,
      latencyMs,
      responseStatus,
      error: healthy ? undefined : redactSecrets(res.stderr || 'Remote health check failed'),
    };
  }

  public async inspect(target: ServerTarget, application: string): Promise<InstallationInventory> {
    const installPath = target.allowedPaths[0] || '/opt/god-x';
    if (!isSafeRemotePath(installPath, target.allowedPaths)) {
      throw new Error(`Invalid or disallowed remote install path: ${installPath}`);
    }
    const lsRes = await this.runPredefinedRemoteCommand(target, ['ls', '-1', installPath]);
    const files =
      lsRes.exitCode === 0
        ? lsRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const required = ['package.json', 'server.ts'];
    const detectedFiles = required.filter((f) => files.includes(f));
    const missingFiles = required.filter((f) => !files.includes(f));
    const health = await this.healthCheck(target, application);

    let state: InstallationInventory['state'] = 'not-installed';
    if (detectedFiles.length === 0) {
      state = 'not-installed';
    } else if (missingFiles.length > 0) {
      state = 'partially-installed';
    } else if (health.healthy) {
      state = 'healthy';
    } else {
      state = 'degraded';
    }

    return {
      targetId: target.id,
      application,
      installPath,
      state,
      installedVersion: detectedFiles.includes('package.json') ? 'detected' : null,
      supportedVersionRange: '>=22.13.0 <25.0.0 (stable LTS)',
      detectedFiles,
      missingFiles,
      missingDependencies: files.includes('node_modules') ? [] : ['node_modules'],
      incompatibleRuntimes: [],
      configValid: true,
      configIssues: [],
      healthRouteDefined: detectedFiles.includes('server.ts'),
      portListening: health.portListening,
      healthStatus: health.healthy ? 'healthy' : 'unreachable',
      inspectedAtIso: new Date().toISOString(),
    };
  }

  public async diagnose(target: ServerTarget, application: string): Promise<DiagnosticReport> {
    const capabilities = await this.detect(target);
    const inventory = await this.inspect(target, application);
    const health = await this.healthCheck(target, application);
    const findings: DiagnosticReport['findings'] = [];

    if (!health.healthy) {
      findings.push({
        id: `ssh-find-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'remote-service',
        title: 'Remote SSH service health check failed',
        evidence: [health.error || 'Health endpoint unreachable'],
        probableCause: 'Remote service is stopped, crashed, or misconfigured.',
        confidence: 0.9,
      });
    }

    return {
      id: `diag-ssh-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      targetId: target.id,
      application,
      collectedAtIso: new Date().toISOString(),
      capabilities,
      inventory,
      health,
      logExcerpt: [],
      logAvailable: false,
      findings,
    };
  }

  public async install(target: ServerTarget, plan: InstallationPlan): Promise<ExecutionReport> {
    const startedAtIso = new Date().toISOString();
    if (!isSafeRemotePath(plan.installPath, target.allowedPaths)) {
      return {
        ok: false,
        targetId: target.id,
        operation: 'ssh-install',
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        exitCode: 1,
        logs: [],
        changedPaths: [],
        error: `Remote path outside allowlist: ${plan.installPath}`,
      };
    }
    const mkdirRes = await this.runPredefinedRemoteCommand(target, ['mkdir', '-p', plan.installPath]);
    return {
      ok: mkdirRes.exitCode === 0,
      targetId: target.id,
      operation: 'ssh-install',
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      exitCode: mkdirRes.exitCode,
      logs: [redactSecrets(mkdirRes.stdout || mkdirRes.stderr || 'Prepared remote directory')],
      changedPaths: mkdirRes.exitCode === 0 ? [plan.installPath] : [],
      ...(mkdirRes.exitCode !== 0 ? { error: redactSecrets(mkdirRes.stderr) } : {}),
    };
  }

  public async executeRemediation(
    target: ServerTarget,
    action: RemediationAction
  ): Promise<ExecutionReport> {
    const startedAtIso = new Date().toISOString();
    if (action.type === 'create-directory') {
      const remoteDir = String(action.parameters.path || '');
      if (!isSafeRemotePath(remoteDir, target.allowedPaths)) {
        return {
          ok: false,
          targetId: target.id,
          operation: action.type,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          exitCode: 1,
          logs: [],
          changedPaths: [],
          error: `Disallowed remote directory: ${remoteDir}`,
        };
      }
      const res = await this.runPredefinedRemoteCommand(target, ['mkdir', '-p', remoteDir]);
      return {
        ok: res.exitCode === 0,
        targetId: target.id,
        operation: action.type,
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        exitCode: res.exitCode,
        logs: [redactSecrets(`mkdir -p ${remoteDir}`)],
        changedPaths: res.exitCode === 0 ? [remoteDir] : [],
        ...(res.exitCode !== 0 ? { error: redactSecrets(res.stderr) } : {}),
      };
    }

    if (action.type === 'run-health-check') {
      const report = await this.healthCheck(target, String(action.parameters.application || 'god-x'));
      return {
        ok: report.healthy,
        targetId: target.id,
        operation: action.type,
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        exitCode: report.healthy ? 0 : 1,
        logs: [`Remote health ${report.url}: healthy=${report.healthy}`],
        changedPaths: [],
        ...(report.healthy ? {} : { error: report.error }),
      };
    }

    return {
      ok: false,
      targetId: target.id,
      operation: action.type,
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      exitCode: 1,
      logs: [],
      changedPaths: [],
      error: `SSH remediation "${action.type}" requires explicit remote service unit configuration.`,
    };
  }
}
