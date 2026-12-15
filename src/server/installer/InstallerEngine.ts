import type {
  InstallationInventory,
  InstallationPlan,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import {
  defaultServerTargetRegistry,
  type ServerTargetRegistry,
} from '../serverAdapters/targetRegistry.ts';
import { DependencyResolver } from './DependencyResolver.ts';
import { EnvironmentScanner } from './EnvironmentScanner.ts';
import { InstallationDetector } from './InstallationDetector.ts';
import { InstallationExecutor } from './InstallationExecutor.ts';
import { InstallationPlanner } from './InstallationPlanner.ts';
import { InstallationRegistry } from './InstallationRegistry.ts';
import { InstallationRollback } from './InstallationRollback.ts';
import { InstallationVerifier } from './InstallationVerifier.ts';
import type {
  DependencyResolutionReport,
  EnvironmentScanResult,
  InstallationJobRecord,
  PackageArtifactChecksum,
} from './installerTypes.ts';

export class InstallerEngine {
  public readonly scanner: EnvironmentScanner;
  public readonly detector: InstallationDetector;
  public readonly dependencyResolver: DependencyResolver;
  public readonly planner: InstallationPlanner;
  public readonly rollbackManager: InstallationRollback;
  public readonly verifier: InstallationVerifier;
  public readonly registry: InstallationRegistry;
  public readonly executor: InstallationExecutor;

  public readonly targetRegistry: ServerTargetRegistry;

  constructor(targetRegistry: ServerTargetRegistry = defaultServerTargetRegistry) {
    this.targetRegistry = targetRegistry;
    this.scanner = new EnvironmentScanner();
    this.detector = new InstallationDetector();
    this.dependencyResolver = new DependencyResolver();
    this.planner = new InstallationPlanner();
    this.rollbackManager = new InstallationRollback();
    this.verifier = new InstallationVerifier();
    this.registry = new InstallationRegistry();
    this.executor = new InstallationExecutor(this.registry, this.rollbackManager, this.verifier);
  }

  private resolveTarget(targetId: string): ServerTarget {
    const target = this.targetRegistry.getTarget(targetId);
    if (!target) {
      throw new Error(`Unknown targetId "${targetId}". Register and authorize the target first.`);
    }
    if (!target.authorized) {
      throw new Error(`Target "${targetId}" is not authorized.`);
    }
    return target;
  }

  public async detectTarget(
    targetId: string,
    application = 'god-x'
  ): Promise<{
    target: ServerTarget;
    scan: EnvironmentScanResult;
    inventory: InstallationInventory;
    dependencies: DependencyResolutionReport;
  }> {
    const target = this.resolveTarget(targetId);
    const adapter = this.targetRegistry.resolveAdapter(target);
    const scan = await this.scanner.scan(target, adapter);
    const inventory = await this.detector.detect(target, adapter, application);
    const dependencies =
      target.connectionType === 'local'
        ? this.dependencyResolver.resolve(inventory.installPath)
        : {
            installPath: inventory.installPath,
            lockfilePresent: false,
            lockfileType: 'none' as const,
            dependencies: [],
            missingPackages: inventory.missingDependencies,
            checksumVerified: true,
            checksumErrors: [],
            rejectedScripts: [],
          };

    return { target, scan, inventory, dependencies };
  }

  public async createInstallationPlan(params: {
    targetId: string;
    application?: string;
    artifacts?: PackageArtifactChecksum[];
    configDefaults?: Record<string, string>;
    proposedScripts?: string[];
  }): Promise<{
    plan: InstallationPlan;
    scan: EnvironmentScanResult;
    inventory: InstallationInventory;
    dependencies: DependencyResolutionReport;
  }> {
    const application = params.application || 'god-x';
    const { target, scan, inventory } = await this.detectTarget(params.targetId, application);
    const dependencies =
      target.connectionType === 'local'
        ? this.dependencyResolver.resolve(inventory.installPath, {
            artifacts: params.artifacts,
            proposedScripts: params.proposedScripts,
          })
        : {
            installPath: inventory.installPath,
            lockfilePresent: false,
            lockfileType: 'none' as const,
            dependencies: [],
            missingPackages: inventory.missingDependencies,
            checksumVerified: true,
            checksumErrors: [],
            rejectedScripts: [],
          };

    const plan = this.planner.createPlan({
      inventory,
      scan,
      dependencies,
      artifacts: params.artifacts,
      configDefaults: params.configDefaults,
    });
    this.registry.savePlan(plan);
    return { plan, scan, inventory, dependencies };
  }

  public async executePlan(params: {
    planId: string;
    actor: string;
    approved: boolean;
    configDefaults?: Record<string, string>;
    resumeFromJobId?: string;
    requireLiveHealth?: boolean;
    simulateInterruptAfterStepId?: string;
  }): Promise<InstallationJobRecord> {
    const plan = this.registry.getPlan(params.planId);
    if (!plan) {
      throw new Error(`Unknown installation planId "${params.planId}".`);
    }
    const target = this.resolveTarget(plan.targetId);
    const adapter = this.targetRegistry.resolveAdapter(target);
    return this.executor.execute({
      target,
      adapter,
      plan,
      actor: params.actor,
      approved: params.approved,
      configDefaults: params.configDefaults,
      resumeFromJobId: params.resumeFromJobId,
      requireLiveHealth: params.requireLiveHealth,
      simulateInterruptAfterStepId: params.simulateInterruptAfterStepId,
    });
  }

  public rollbackJob(jobId: string): {
    ok: boolean;
    job: InstallationJobRecord | null;
    restoredFiles: string[];
    removedDirectories: string[];
    skippedModifiedFiles: string[];
    error?: string;
  } {
    const job = this.registry.getJob(jobId);
    if (!job || !job.backupId) {
      return {
        ok: false,
        job: job ?? null,
        restoredFiles: [],
        removedDirectories: [],
        skippedModifiedFiles: [],
        error: `No rollback backup found for installation job "${jobId}".`,
      };
    }
    const result = this.rollbackManager.rollback(job.backupId);
    if (result.ok) {
      job.status = 'rolled-back';
      job.logs.push(
        `Rolled back installation job: restored ${result.restoredFiles.length} file(s), skipped ${result.skippedModifiedFiles.length} externally modified file(s).`
      );
      this.registry.saveJob(job);
    }
    return { ...result, job };
  }
}

export const defaultInstallerEngine = new InstallerEngine();
