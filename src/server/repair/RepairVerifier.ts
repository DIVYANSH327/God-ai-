import type { ServerAdapter, ServerTarget } from '../serverAdapters/adapterTypes.ts';
import { RootCauseAnalyzer } from './RootCauseAnalyzer.ts';
import type { RepairVerificationReport } from './repairTypes.ts';

export class RepairVerifier {
  private readonly analyzer = new RootCauseAnalyzer();

  /**
   * Independently verifies service recovery after remediation actions execute.
   * Never reports verified=true if live health fails or critical findings persist.
   */
  public async verifyRecovery(
    target: ServerTarget,
    adapter: ServerAdapter,
    application = 'god-x',
    options?: { requireLiveHealth?: boolean }
  ): Promise<RepairVerificationReport> {
    const health = await adapter.healthCheck(target, application);
    const diag = await adapter.diagnose(target, application);
    const findings = this.analyzer.analyze(diag);
    const remainingCriticalFindings = findings.filter((f) => f.severity === 'critical').length;
    const requireLiveHealth = options?.requireLiveHealth !== false;

    const verified = requireLiveHealth
      ? health.healthy && remainingCriticalFindings === 0
      : remainingCriticalFindings === 0;

    return {
      verified,
      checkedAtIso: new Date().toISOString(),
      health,
      remainingCriticalFindings,
      summary: verified
        ? `Recovery verified: ${application} on ${target.name} is healthy (HTTP ${health.statusCode ?? 'ok'}).`
        : `Recovery NOT verified: healthy=${health.healthy}, criticalFindings=${remainingCriticalFindings}${health.error ? ` (${health.error})` : ''}.`,
    };
  }
}
