import crypto from 'node:crypto';
import fs from 'node:fs';
import { redactSecrets } from '../../cli/redact.ts';
import type {
  DiagnosticReport,
  RepairPlan,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import {
  defaultServerTargetRegistry,
  type ServerTargetRegistry,
} from '../serverAdapters/targetRegistry.ts';
import { AIDiagnosticsEngine, type AiTextGeneratorFn } from './AIDiagnosticsEngine.ts';
import { RepairAuditLog } from './RepairAuditLog.ts';
import { RepairPolicyEngine } from './RepairPolicyEngine.ts';
import { RepairRollback } from './RepairRollback.ts';
import { RepairVerifier } from './RepairVerifier.ts';
import type {
  RepairActionExecutionEntry,
  RepairJobRecord,
} from './repairTypes.ts';

export class RemediationExecutor {
  public readonly policyEngine: RepairPolicyEngine;
  public readonly diagnosticsEngine: AIDiagnosticsEngine;
  public readonly rollbackManager: RepairRollback;
  public readonly verifier: RepairVerifier;
  public readonly auditLog: RepairAuditLog;

  private readonly diagnostics = new Map<string, DiagnosticReport>();
  private readonly plans = new Map<string, RepairPlan>();
  private readonly jobs = new Map<string, RepairJobRecord>();
  private readonly activeRepairTargets = new Set<string>();

  public readonly targetRegistry: ServerTargetRegistry;

  constructor(
    targetRegistry: ServerTargetRegistry = defaultServerTargetRegistry,
    options?: { generateText?: AiTextGeneratorFn }
  ) {
    this.targetRegistry = targetRegistry;
    this.policyEngine = new RepairPolicyEngine();
    this.diagnosticsEngine = new AIDiagnosticsEngine(this.policyEngine, {
      generateText: options?.generateText,
    });
    this.rollbackManager = new RepairRollback();
    this.verifier = new RepairVerifier();
    this.auditLog = new RepairAuditLog();
  }

  private assertAuthorizedTarget(targetId: string): ServerTarget {
    const target = this.targetRegistry.getTarget(targetId);
    if (!target) {
      throw new Error(`Unknown targetId "${targetId}".`);
    }
    if (!target.authorized) {
      throw new Error(`Target "${targetId}" is not authorized.`);
    }
    return target;
  }

  public async diagnoseTarget(params: {
    targetId: string;
    application?: string;
    actor: string;
    enableAiEnrichment?: boolean;
  }): Promise<{ report: DiagnosticReport; plan: RepairPlan }> {
    const application = params.application || 'god-x';
    const target = this.assertAuthorizedTarget(params.targetId);
    const adapter = this.targetRegistry.resolveAdapter(target);
    const startedAtIso = new Date().toISOString();

    const report = await adapter.diagnose(target, application);
    const policy = this.policyEngine.getPolicy(target.id);
    const plan = await this.diagnosticsEngine.diagnoseAndPlan({
      target,
      report,
      policy,
      enableAiEnrichment: params.enableAiEnrichment,
    });

    this.diagnostics.set(report.id, report);
    this.plans.set(plan.id, plan);

    this.auditLog.record({
      jobId: report.id,
      planId: plan.id,
      targetId: target.id,
      actor: params.actor,
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      detectedIssue: plan.explanation.whatFailed,
      evidence: plan.explanation.evidence,
      proposedActions: plan.actions.map((a) => `${a.type}:${a.description}`),
      approvalDecision: 'diagnosed-only',
      executedActions: [],
      healthCheckResult: {
        url: report.health.url,
        healthy: report.health.healthy,
        statusCode: report.health.statusCode,
        error: report.health.error,
      },
      rollbackStatus: 'not-needed',
      finalOutcome: 'diagnosed',
    });

    return { report, plan };
  }

  public getPlan(planId: string): RepairPlan | null {
    return this.plans.get(planId) ?? null;
  }

  public listPlans(targetId?: string): RepairPlan[] {
    const all = Array.from(this.plans.values());
    const filtered = targetId ? all.filter((p) => p.targetId === targetId) : all;
    return filtered.sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
  }

  public saveCustomPlan(plan: RepairPlan): void {
    this.plans.set(plan.id, plan);
  }

  public approvePlan(params: {
    planId: string;
    actor: string;
    actionIds?: string[];
  }): RepairPlan {
    const plan = this.plans.get(params.planId);
    if (!plan) {
      throw new Error(`Repair plan "${params.planId}" not found.`);
    }
    this.assertAuthorizedTarget(plan.targetId);

    const allowedIds = new Set(plan.actions.map((a) => a.id));
    const chosenIds =
      params.actionIds && params.actionIds.length > 0
        ? params.actionIds.filter((id) => allowedIds.has(id))
        : plan.actions.map((a) => a.id);

    plan.approvedActionIds = Array.from(new Set([...plan.approvedActionIds, ...chosenIds]));
    plan.approvedBy = redactSecrets(params.actor);
    plan.approvedAtIso = new Date().toISOString();
    this.plans.set(plan.id, plan);
    return plan;
  }

  public getJob(jobId: string): RepairJobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  public listJobs(targetId?: string): RepairJobRecord[] {
    const all = Array.from(this.jobs.values());
    const filtered = targetId ? all.filter((j) => j.targetId === targetId) : all;
    return filtered.sort((a, b) => b.startedAtIso.localeCompare(a.startedAtIso));
  }

  public async executePlan(params: {
    planId: string;
    actor: string;
    requireLiveHealth?: boolean;
  }): Promise<RepairJobRecord> {
    const plan = this.plans.get(params.planId);
    if (!plan) {
      throw new Error(`Repair plan "${params.planId}" not found.`);
    }

    const target = this.assertAuthorizedTarget(plan.targetId);
    const adapter = this.targetRegistry.resolveAdapter(target);
    const policy = this.policyEngine.getPolicy(target.id);

    // Prevent duplicate concurrent repair jobs on the same target
    if (this.activeRepairTargets.has(target.id)) {
      throw new Error(
        `A repair job is already executing on target "${target.id}". Wait for completion before starting another.`
      );
    }

    // Pre-validate every action through deterministic RepairPolicyEngine BEFORE acquiring execution state
    for (const action of plan.actions) {
      const approvedByHuman = plan.approvedActionIds.includes(action.id);
      const evaluation = this.policyEngine.evaluateAction({
        target,
        action,
        approvedByHuman,
        policyOverride: policy,
      });
      if (!evaluation.allowed) {
        this.auditLog.record({
          jobId: `rejected-${Date.now()}`,
          planId: plan.id,
          targetId: target.id,
          actor: params.actor,
          startedAtIso: new Date().toISOString(),
          finishedAtIso: new Date().toISOString(),
          detectedIssue: plan.explanation.whatFailed,
          evidence: evaluation.reasons,
          proposedActions: plan.actions.map((a) => `${a.type}:${a.id}`),
          approvalDecision: approvedByHuman ? 'approved-but-policy-rejected' : 'unapproved',
          executedActions: [],
          rollbackStatus: 'not-needed',
          finalOutcome: 'rejected',
        });
        throw new Error(`Repair policy rejected action "${action.id}": ${evaluation.reasons.join(' ')}`);
      }
    }

    this.activeRepairTargets.add(target.id);
    const jobId = `repjob-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAtIso = new Date().toISOString();
    const tx = this.rollbackManager.beginTransaction(jobId, target.id);
    const executedActions: RepairActionExecutionEntry[] = [];

    plan.status = 'executing';
    const job: RepairJobRecord = {
      id: jobId,
      planId: plan.id,
      targetId: target.id,
      application: plan.application,
      actor: redactSecrets(params.actor),
      mode: policy.mode,
      status: 'running',
      backupId: tx.backupId,
      executedActions,
      rollbackStatus: 'available',
      startedAtIso,
    };
    this.jobs.set(job.id, job);

    try {
      let anyActionFailed = false;
      let firstFailureMsg: string | undefined;

      for (const action of plan.actions) {
        const approvedByHuman = plan.approvedActionIds.includes(action.id);

        // Snapshot target files/dirs prior to local mutations
        if (target.connectionType === 'local') {
          if (action.type === 'repair-configuration' && typeof action.parameters.path === 'string') {
            this.rollbackManager.snapshotFile(tx.backupId, action.parameters.path);
          } else if (action.type === 'create-directory' && typeof action.parameters.path === 'string') {
            if (!fs.existsSync(action.parameters.path)) {
              this.rollbackManager.recordCreatedDirectory(tx.backupId, action.parameters.path);
            }
          }
        }

        const report = await adapter.executeRemediation(target, action);

        if (
          report.ok &&
          target.connectionType === 'local' &&
          action.type === 'repair-configuration' &&
          typeof action.parameters.path === 'string'
        ) {
          this.rollbackManager.recordWrittenFile(tx.backupId, action.parameters.path);
        }

        executedActions.push({
          actionId: action.id,
          actionType: action.type,
          risk: action.risk,
          approved: approvedByHuman,
          ok: report.ok,
          exitCode: report.exitCode,
          logs: report.logs.map((l) => redactSecrets(l)),
          changedPaths: report.changedPaths,
          error: report.error ? redactSecrets(report.error) : undefined,
        });

        if (!report.ok) {
          anyActionFailed = true;
          firstFailureMsg = report.error || `Action "${action.type}" failed (exitCode=${report.exitCode}).`;
          break;
        }
      }

      const verification = await this.verifier.verifyRecovery(target, adapter, plan.application, {
        requireLiveHealth: params.requireLiveHealth,
      });
      job.verification = verification;
      job.finishedAtIso = new Date().toISOString();

      // NEVER claim success if any action failed OR independent verification failed!
      if (anyActionFailed || !verification.verified) {
        job.status = 'failed';
        job.error = firstFailureMsg || verification.summary;
        plan.status = 'failed';
      } else {
        job.status = 'verified';
        plan.status = 'verified';
      }

      this.jobs.set(job.id, job);
      this.plans.set(plan.id, plan);

      this.auditLog.record({
        jobId: job.id,
        planId: plan.id,
        targetId: target.id,
        actor: params.actor,
        startedAtIso,
        finishedAtIso: job.finishedAtIso,
        detectedIssue: plan.explanation.whatFailed,
        evidence: plan.explanation.evidence,
        proposedActions: plan.actions.map((a) => `${a.type}:${a.description}`),
        approvalDecision: plan.approvedBy ? `approved-by:${plan.approvedBy}` : `policy:${policy.mode}`,
        executedActions: executedActions.map((a) => ({
          actionId: a.actionId,
          type: a.actionType,
          exitCode: a.exitCode,
          ok: a.ok,
        })),
        healthCheckResult: {
          url: verification.health.url,
          healthy: verification.health.healthy,
          statusCode: verification.health.statusCode,
          error: verification.health.error,
        },
        rollbackStatus: job.rollbackStatus,
        finalOutcome: job.status === 'verified' ? 'verified' : 'failed',
      });

      return job;
    } finally {
      this.activeRepairTargets.delete(target.id);
    }
  }

  public rollbackJob(params: { jobId: string; actor: string }): {
    ok: boolean;
    job: RepairJobRecord | null;
    restoredFiles: string[];
    removedDirectories: string[];
    skippedUserModifiedFiles: string[];
    error?: string;
  } {
    const job = this.jobs.get(params.jobId);
    if (!job || !job.backupId) {
      return {
        ok: false,
        job: job ?? null,
        restoredFiles: [],
        removedDirectories: [],
        skippedUserModifiedFiles: [],
        error: `No rollback snapshot found for repair job "${params.jobId}".`,
      };
    }

    const res = this.rollbackManager.rollback(job.backupId);
    job.rollbackStatus = res.ok ? 'rolled-back' : 'rollback-failed';
    if (res.ok) {
      job.status = 'rolled-back';
      const plan = this.plans.get(job.planId);
      if (plan) {
        plan.status = 'rolled-back';
        this.plans.set(plan.id, plan);
      }
    }
    this.jobs.set(job.id, job);

    this.auditLog.record({
      jobId: job.id,
      planId: job.planId,
      targetId: job.targetId,
      actor: params.actor,
      startedAtIso: job.startedAtIso,
      finishedAtIso: new Date().toISOString(),
      detectedIssue: `Rollback of job ${job.id}`,
      evidence: [
        `Restored files: ${res.restoredFiles.length}`,
        `Removed dirs: ${res.removedDirectories.length}`,
        `Skipped externally modified files: ${res.skippedUserModifiedFiles.length}`,
      ],
      proposedActions: ['restore-backup'],
      approvalDecision: `operator-rollback:${params.actor}`,
      executedActions: [{ actionId: 'rollback', type: 'restore-backup', exitCode: res.ok ? 0 : 1, ok: res.ok }],
      rollbackStatus: job.rollbackStatus,
      finalOutcome: res.ok ? 'rolled-back' : 'failed',
    });

    return { ...res, job };
  }
}

export const defaultRemediationExecutor = new RemediationExecutor();
