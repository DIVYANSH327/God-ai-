import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../../cli/redact.ts';
import type {
  InstallationPlan,
  ServerAdapter,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import { isPathWithinAllowedRoots } from '../serverAdapters/localServerAdapter.ts';
import { computeFileSha256 } from './DependencyResolver.ts';
import type { InstallationRegistry } from './InstallationRegistry.ts';
import type { InstallationRollback } from './InstallationRollback.ts';
import type { InstallationJobRecord } from './installerTypes.ts';
import type { InstallationVerifier } from './InstallationVerifier.ts';

export interface ExecuteInstallationOptions {
  target: ServerTarget;
  adapter: ServerAdapter;
  plan: InstallationPlan;
  actor: string;
  approved: boolean;
  configDefaults?: Record<string, string>;
  resumeFromJobId?: string;
  requireLiveHealth?: boolean;
  simulateInterruptAfterStepId?: string;
}

export class InstallationExecutor {
  private readonly registry: InstallationRegistry;
  private readonly rollback: InstallationRollback;
  private readonly verifier: InstallationVerifier;

  constructor(
    registry: InstallationRegistry,
    rollback: InstallationRollback,
    verifier: InstallationVerifier
  ) {
    this.registry = registry;
    this.rollback = rollback;
    this.verifier = verifier;
  }

  public async execute(options: ExecuteInstallationOptions): Promise<InstallationJobRecord> {
    const { target, adapter, plan, actor, approved } = options;

    if (!target.authorized) {
      throw new Error(`Target "${target.id}" is not authorized for installation.`);
    }
    if (plan.requiresApproval && !approved) {
      throw new Error(
        `Installation plan "${plan.id}" modifies target state and requires explicit user approval.`
      );
    }
    if (target.connectionType === 'local' && !isPathWithinAllowedRoots(plan.installPath, target.allowedPaths)) {
      throw new Error(`Install path "${plan.installPath}" is outside target.allowedPaths.`);
    }

    if (!this.registry.acquireTargetLock(target.id)) {
      throw new Error(`An installation job is already running on target "${target.id}".`);
    }

    const previousJob = options.resumeFromJobId
      ? this.registry.getJob(options.resumeFromJobId)
      : null;

    const jobId = `instjob-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const backupRecord = this.rollback.createBackupRecord(jobId, target.id);
    const completedStepIds: string[] = previousJob ? [...previousJob.completedStepIds] : [];
    const logs: string[] = [
      `[${new Date().toISOString()}] Starting installation job ${jobId} for ${plan.application} on ${target.id} (actor=${redactSecrets(actor)})`,
    ];

    if (previousJob) {
      logs.push(
        `Resuming interrupted job ${previousJob.id} (${completedStepIds.length} step(s) already completed).`
      );
    }

    const job: InstallationJobRecord = {
      id: jobId,
      targetId: target.id,
      application: plan.application,
      actor: redactSecrets(actor),
      plan,
      status: 'running',
      completedStepIds,
      backupId: backupRecord.backupId,
      logs,
      startedAtIso: new Date().toISOString(),
    };
    this.registry.saveJob(job);

    try {
      for (const step of plan.steps) {
        if (completedStepIds.includes(step.id)) {
          step.status = 'skipped';
          logs.push(`Skipping already-completed step "${step.id}".`);
          continue;
        }

        step.status = 'running';
        logs.push(`Executing step "${step.id}": ${step.description}`);

        if (step.kind === 'create-directory' && step.targetPath) {
          if (target.connectionType === 'local' && !isPathWithinAllowedRoots(step.targetPath, target.allowedPaths)) {
            throw new Error(`Disallowed directory outside allowedPaths: ${step.targetPath}`);
          }
          if (target.connectionType === 'local') {
            const existed = fs.existsSync(step.targetPath);
            fs.mkdirSync(step.targetPath, { recursive: true });
            if (!existed) {
              this.rollback.recordCreatedDirectory(backupRecord.backupId, step.targetPath);
            }
          } else {
            const report = await adapter.install(target, { ...plan, steps: [step] });
            logs.push(...report.logs.map((l) => redactSecrets(l)));
            if (!report.ok) throw new Error(report.error || 'Remote directory creation failed');
          }
        } else if (step.kind === 'verify-checksum') {
          if (!step.targetPath || !step.expectedSha256) {
            throw new Error(`Checksum step "${step.id}" is missing targetPath or expectedSha256.`);
          }
          if (!fs.existsSync(step.targetPath)) {
            throw new Error(`Downloaded artifact not found: ${step.targetPath}`);
          }
          const actualSha = computeFileSha256(step.targetPath);
          if (actualSha.toLowerCase() !== step.expectedSha256.trim().toLowerCase()) {
            throw new Error(
              `Checksum verification failed for ${path.basename(step.targetPath)}: expected ${step.expectedSha256}, got ${actualSha}`
            );
          }
          logs.push(`Verified SHA-256 checksum for ${path.basename(step.targetPath)}.`);
        } else if (step.kind === 'backup-config' && step.targetPath) {
          if (!isPathWithinAllowedRoots(step.targetPath, target.allowedPaths)) {
            throw new Error(`Config backup path outside allowedPaths: ${step.targetPath}`);
          }
          this.rollback.snapshotFileBeforeWrite(backupRecord.backupId, step.targetPath);
          logs.push(`Captured pre-change backup snapshot for ${step.targetPath}.`);
        } else if (step.kind === 'write-config' && step.targetPath) {
          if (!isPathWithinAllowedRoots(step.targetPath, target.allowedPaths)) {
            throw new Error(`Config write path outside allowedPaths: ${step.targetPath}`);
          }
          const resolved = path.resolve(step.targetPath);
          this.rollback.snapshotFileBeforeWrite(backupRecord.backupId, resolved);
          const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
          const existingKeys = new Set(
            existing
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith('#') && l.includes('='))
              .map((l) => l.slice(0, l.indexOf('=')).trim())
          );
          const additions: string[] = [];
          for (const [k, v] of Object.entries(options.configDefaults ?? {})) {
            if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(k) || /[\r\n\0]/.test(v)) continue;
            // Preserve existing user configuration keys!
            if (!existingKeys.has(k)) {
              additions.push(`${k}=${v}`);
            }
          }
          const nextContent = [existing.trimEnd(), ...additions].filter(Boolean).join('\n') + '\n';
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, nextContent, 'utf8');
          this.rollback.markFileWritten(backupRecord.backupId, resolved);
          logs.push(
            additions.length > 0
              ? `Appended ${additions.length} missing default config key(s) while preserving existing settings.`
              : 'All config keys already present; existing user configuration preserved untouched.'
          );
        } else if (step.kind === 'install-dependencies' || step.kind === 'build-application') {
          const report = await adapter.install(target, { ...plan, steps: [step] });
          logs.push(...report.logs.map((l) => redactSecrets(l)));
          if (!report.ok) {
            throw new Error(report.error || `Step "${step.id}" failed with exit code ${report.exitCode}`);
          }
        } else if (step.kind === 'verify-installation') {
          const verification = await this.verifier.verify(target, adapter, plan.application, {
            requireLiveHealth: options.requireLiveHealth,
          });
          job.verification = verification;
          logs.push(
            verification.verified
              ? `Installation verification passed (state=${verification.inventoryState}).`
              : `Installation verification reported issues: ${verification.issues.join('; ')}`
          );
          if (!verification.verified) {
            throw new Error(`Verification failed: ${verification.issues.join('; ')}`);
          }
        }

        step.status = 'completed';
        completedStepIds.push(step.id);
        this.registry.saveJob(job);

        if (options.simulateInterruptAfterStepId && step.id === options.simulateInterruptAfterStepId) {
          job.status = 'interrupted';
          job.error = `Installation interrupted after step "${step.id}". Resume with resumeFromJobId="${job.id}".`;
          job.finishedAtIso = new Date().toISOString();
          logs.push(job.error);
          this.registry.saveJob(job);
          return job;
        }
      }

      job.status = 'completed';
      job.finishedAtIso = new Date().toISOString();
      logs.push(`Installation job ${job.id} completed cleanly.`);
      this.registry.saveJob(job);
      return job;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const failedStep = plan.steps.find((s) => s.status === 'running');
      if (failedStep) {
        failedStep.status = 'failed';
        job.failedStepId = failedStep.id;
      }
      job.status = 'failed';
      job.error = msg;
      job.finishedAtIso = new Date().toISOString();
      logs.push(`Installation job failed: ${msg}`);
      this.registry.saveJob(job);
      return job;
    } finally {
      this.registry.releaseTargetLock(target.id);
    }
  }
}
