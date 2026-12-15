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

/**
 * Future Kubernetes & Cloud Provider adapter interface stub.
 * Honestly reports unsupported status rather than fabricating live cluster operations.
 */
export class FutureCloudServerAdapter implements ServerAdapter {
  public readonly platform = 'kubernetes' as const;
  public readonly connectionType = 'future-cloud' as const;

  public async detect(_target: ServerTarget): Promise<ServerCapabilities> {
    return {
      os: 'kubernetes-future-adapter',
      architecture: 'unknown',
      runtimeVersions: {},
      packageManagers: [],
      availablePorts: [],
      dockerAvailable: false,
      serviceManagers: [],
      runtimeWarnings: ['Kubernetes/cloud provider adapter is an interface stub and is not yet implemented.'],
      supported: false,
    };
  }

  public async inspect(target: ServerTarget, application: string): Promise<InstallationInventory> {
    return {
      targetId: target.id,
      application,
      installPath: 'unimplemented://future-cloud',
      state: 'not-installed',
      installedVersion: null,
      supportedVersionRange: 'unimplemented',
      detectedFiles: [],
      missingFiles: [],
      missingDependencies: [],
      incompatibleRuntimes: ['Future Kubernetes/cloud adapter is not implemented yet.'],
      configValid: false,
      configIssues: ['Adapter not implemented'],
      healthRouteDefined: false,
      portListening: false,
      healthStatus: 'unreachable',
      inspectedAtIso: new Date().toISOString(),
    };
  }

  public async install(target: ServerTarget, _plan: InstallationPlan): Promise<ExecutionReport> {
    const now = new Date().toISOString();
    return {
      ok: false,
      targetId: target.id,
      operation: 'future-cloud-install',
      startedAtIso: now,
      finishedAtIso: now,
      exitCode: 1,
      logs: [],
      changedPaths: [],
      error: 'Kubernetes/cloud provider adapter is not implemented yet.',
    };
  }

  public async diagnose(target: ServerTarget, application: string): Promise<DiagnosticReport> {
    const capabilities = await this.detect(target);
    const inventory = await this.inspect(target, application);
    const health = await this.healthCheck(target, application);
    return {
      id: `diag-k8s-${Date.now()}`,
      targetId: target.id,
      application,
      collectedAtIso: new Date().toISOString(),
      capabilities,
      inventory,
      health,
      logExcerpt: [],
      logAvailable: false,
      findings: [
        {
          id: 'k8s-not-implemented',
          severity: 'info',
          component: 'adapter',
          title: 'Kubernetes/cloud provider adapter is not yet implemented',
          evidence: ['FutureCloudServerAdapter interface stub'],
          probableCause: 'Only Windows/Linux/macOS local, Linux SSH, and Docker adapters are implemented.',
          confidence: 1,
        },
      ],
    };
  }

  public async executeRemediation(
    target: ServerTarget,
    action: RemediationAction
  ): Promise<ExecutionReport> {
    const now = new Date().toISOString();
    return {
      ok: false,
      targetId: target.id,
      operation: action.type,
      startedAtIso: now,
      finishedAtIso: now,
      exitCode: 1,
      logs: [],
      changedPaths: [],
      error: 'Kubernetes/cloud provider adapter is not implemented yet.',
    };
  }

  public async healthCheck(target: ServerTarget, application: string): Promise<HealthReport> {
    return {
      targetId: target.id,
      application,
      url: 'unimplemented://future-cloud',
      checkedAtIso: new Date().toISOString(),
      processAlive: false,
      portListening: false,
      healthy: false,
      statusCode: null,
      latencyMs: 0,
      error: 'Kubernetes/cloud provider adapter is not implemented yet.',
    };
  }
}
