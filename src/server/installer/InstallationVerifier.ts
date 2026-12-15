import type { ServerAdapter, ServerTarget } from '../serverAdapters/adapterTypes.ts';
import type { InstallationVerificationResult } from './installerTypes.ts';

export class InstallationVerifier {
  public async verify(
    target: ServerTarget,
    adapter: ServerAdapter,
    application = 'god-x',
    options?: { requireLiveHealth?: boolean }
  ): Promise<InstallationVerificationResult> {
    const inventory = await adapter.inspect(target, application);
    const health = await adapter.healthCheck(target, application);
    const issues: string[] = [];

    if (inventory.incompatibleRuntimes.length > 0) {
      issues.push(...inventory.incompatibleRuntimes);
    }
    if (inventory.missingFiles.length > 0) {
      issues.push(`Missing files: ${inventory.missingFiles.join(', ')}`);
    }
    if (inventory.missingDependencies.length > 0) {
      issues.push(`Missing dependencies: ${inventory.missingDependencies.join(', ')}`);
    }
    if (!inventory.configValid) {
      issues.push(...inventory.configIssues);
    }
    if (!inventory.healthRouteDefined && inventory.detectedFiles.includes('server.ts')) {
      issues.push('GET /api/health route is not defined in server.ts');
    }
    if (options?.requireLiveHealth && !health.healthy) {
      issues.push(health.error || 'Health check did not return ready');
    }

    return {
      verified: issues.length === 0,
      checkedAtIso: new Date().toISOString(),
      inventoryState: inventory.state,
      dependenciesOk: inventory.missingDependencies.length === 0,
      configOk: inventory.configValid,
      healthRouteDefined: inventory.healthRouteDefined,
      healthCheckPassed: health.healthy,
      issues,
    };
  }
}
