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

export interface DockerCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type DockerExecutorFn = (args: string[]) => Promise<DockerCommandResult>;

const SAFE_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Docker Container ServerAdapter.
 * Security invariants:
 * - Inspects existing Docker Engine availability first (never auto-installs Docker).
 * - Never mounts broad host filesystems and never runs privileged containers.
 * - Requires explicit target.authorized === true for container operations.
 */
export class DockerServerAdapter implements ServerAdapter {
  public readonly platform = 'docker' as const;
  public readonly connectionType = 'container' as const;
  private readonly executor: DockerExecutorFn;

  constructor(options?: { executor?: DockerExecutorFn }) {
    this.executor = options?.executor ?? DockerServerAdapter.defaultDockerExecutor;
  }

  private static async defaultDockerExecutor(args: string[]): Promise<DockerCommandResult> {
    const res = spawnSync('docker', args, {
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

  private assertAuthorizedContainer(target: ServerTarget): string {
    if (!target.authorized) {
      throw new Error(`Docker target "${target.id}" is not authorized.`);
    }
    const container = target.containerName || target.name;
    if (!SAFE_CONTAINER_NAME.test(container)) {
      throw new Error(`Invalid Docker container identifier: "${container}".`);
    }
    return container;
  }

  public async detect(target: ServerTarget): Promise<ServerCapabilities> {
    if (!target.authorized) {
      throw new Error(`Docker target "${target.id}" is not authorized.`);
    }
    const versionRes = await this.executor(['version', '--format', '{{.Server.Version}}']);
    const dockerAvailable = versionRes.exitCode === 0 && Boolean(versionRes.stdout.trim());

    return {
      os: 'docker-container',
      architecture: process.arch,
      runtimeVersions: dockerAvailable ? { docker: versionRes.stdout.trim() } : {},
      packageManagers: [],
      availablePorts: [],
      dockerAvailable,
      serviceManagers: dockerAvailable ? ['docker-engine'] : [],
      supported: dockerAvailable,
    };
  }

  public async healthCheck(target: ServerTarget, application: string): Promise<HealthReport> {
    const container = this.assertAuthorizedContainer(target);
    const started = Date.now();
    const res = await this.executor([
      'inspect',
      '--format',
      '{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
      container,
    ]);
    const latencyMs = Date.now() - started;
    const [runningStr, healthStr] = res.stdout.trim().split('|');
    const running = res.exitCode === 0 && runningStr === 'true';
    const healthy = running && (healthStr === 'healthy' || healthStr === 'none');

    return {
      targetId: target.id,
      application,
      url: `docker://${container}`,
      checkedAtIso: new Date().toISOString(),
      processAlive: running,
      portListening: running,
      healthy,
      statusCode: healthy ? 200 : null,
      latencyMs,
      responseStatus: healthStr || (running ? 'running' : 'stopped'),
      error: healthy ? undefined : redactSecrets(res.stderr || `Container ${container} is not healthy`),
    };
  }

  public async inspect(target: ServerTarget, application: string): Promise<InstallationInventory> {
    const container = this.assertAuthorizedContainer(target);
    const health = await this.healthCheck(target, application);
    const existsRes = await this.executor(['inspect', '--format', '{{.Config.Image}}', container]);
    const exists = existsRes.exitCode === 0 && Boolean(existsRes.stdout.trim());

    return {
      targetId: target.id,
      application,
      installPath: `container:${container}`,
      state: !exists ? 'not-installed' : health.healthy ? 'healthy' : 'degraded',
      installedVersion: exists ? existsRes.stdout.trim() : null,
      supportedVersionRange: 'container-image',
      detectedFiles: exists ? ['container-image'] : [],
      missingFiles: exists ? [] : ['container-image'],
      missingDependencies: [],
      incompatibleRuntimes: [],
      configValid: true,
      configIssues: [],
      healthRouteDefined: true,
      portListening: health.portListening,
      healthStatus: health.healthy ? 'healthy' : 'unhealthy',
      inspectedAtIso: new Date().toISOString(),
    };
  }

  public async diagnose(target: ServerTarget, application: string): Promise<DiagnosticReport> {
    const capabilities = await this.detect(target);
    const inventory = await this.inspect(target, application);
    const health = await this.healthCheck(target, application);
    const container = this.assertAuthorizedContainer(target);
    const logsRes = await this.executor(['logs', '--tail', '30', container]);
    const logLines =
      logsRes.exitCode === 0
        ? redactSecrets(logsRes.stdout + '\n' + logsRes.stderr)
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-30)
        : [];
    const findings: DiagnosticReport['findings'] = [];

    if (!capabilities.dockerAvailable) {
      findings.push({
        id: `docker-unavailable-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'critical',
        component: 'docker-engine',
        title: 'Docker Engine is not installed or accessible',
        evidence: ['`docker version` failed'],
        probableCause: 'Docker daemon is stopped or not installed on the host.',
        confidence: 0.98,
      });
    } else if (!health.healthy) {
      findings.push({
        id: `docker-unhealthy-${crypto.randomBytes(3).toString('hex')}`,
        severity: 'error',
        component: 'docker-container',
        title: `Container "${container}" is not healthy`,
        evidence: [health.error || `State: ${health.responseStatus}`],
        probableCause: 'Container exited, failed healthcheck, or has not started.',
        confidence: 0.92,
      });
    }

    return {
      id: `diag-docker-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      targetId: target.id,
      application,
      collectedAtIso: new Date().toISOString(),
      capabilities,
      inventory,
      health,
      logExcerpt: logLines,
      logAvailable: logLines.length > 0,
      findings,
    };
  }

  public async install(target: ServerTarget, _plan: InstallationPlan): Promise<ExecutionReport> {
    this.assertAuthorizedContainer(target);
    const now = new Date().toISOString();
    return {
      ok: false,
      targetId: target.id,
      operation: 'docker-install',
      startedAtIso: now,
      finishedAtIso: now,
      exitCode: 1,
      logs: ['Docker image pulls and container creation require explicit operator image digests.'],
      changedPaths: [],
      error: 'Unverified container image creation is disabled; use an explicit approved image digest.',
    };
  }

  public async executeRemediation(
    target: ServerTarget,
    action: RemediationAction
  ): Promise<ExecutionReport> {
    const container = this.assertAuthorizedContainer(target);
    const startedAtIso = new Date().toISOString();

    if (action.type === 'restart-service') {
      const res = await this.executor(['restart', container]);
      return {
        ok: res.exitCode === 0,
        targetId: target.id,
        operation: action.type,
        startedAtIso,
        finishedAtIso: new Date().toISOString(),
        exitCode: res.exitCode,
        logs: [redactSecrets(res.stdout || res.stderr || `Restarted container ${container}`)],
        changedPaths: [],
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
        logs: [`Container ${container} healthy=${report.healthy}`],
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
      error: `Action "${action.type}" is not permitted on Docker adapter without host mount expansion.`,
    };
  }
}
