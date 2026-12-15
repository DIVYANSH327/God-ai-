import crypto from 'node:crypto';
import { redactSecrets } from '../../cli/redact.ts';
import type { RepairAuditEntry } from './repairTypes.ts';

export class RepairAuditLog {
  private readonly entries: RepairAuditEntry[] = [];
  private readonly maxEntries = 500;

  public record(input: Omit<RepairAuditEntry, 'id'>): RepairAuditEntry {
    const entry: RepairAuditEntry = {
      id: `repaud-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      jobId: redactSecrets(input.jobId),
      planId: input.planId ? redactSecrets(input.planId) : undefined,
      targetId: redactSecrets(input.targetId),
      actor: redactSecrets(input.actor),
      startedAtIso: input.startedAtIso,
      finishedAtIso: input.finishedAtIso,
      detectedIssue: redactSecrets(input.detectedIssue),
      evidence: input.evidence.slice(0, 15).map((e) => redactSecrets(e)),
      proposedActions: input.proposedActions.slice(0, 15).map((a) => redactSecrets(a)),
      approvalDecision: redactSecrets(input.approvalDecision),
      executedActions: input.executedActions.map((a) => ({
        actionId: a.actionId,
        type: a.type,
        exitCode: a.exitCode,
        ok: a.ok,
      })),
      healthCheckResult: input.healthCheckResult
        ? {
            ...input.healthCheckResult,
            error: input.healthCheckResult.error
              ? redactSecrets(input.healthCheckResult.error)
              : undefined,
          }
        : undefined,
      rollbackStatus: redactSecrets(input.rollbackStatus),
      finalOutcome: input.finalOutcome,
    };

    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    return entry;
  }

  public list(options?: { targetId?: string; limit?: number }): RepairAuditEntry[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const filtered = options?.targetId
      ? this.entries.filter((e) => e.targetId === options.targetId)
      : this.entries;
    return filtered.slice(0, limit);
  }
}
