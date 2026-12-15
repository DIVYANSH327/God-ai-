import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  InstallationInventory,
  InstallationPlan,
  InstallationStep,
} from '../serverAdapters/adapterTypes.ts';
import type {
  DependencyResolutionReport,
  EnvironmentScanResult,
  PackageArtifactChecksum,
} from './installerTypes.ts';

export class InstallationPlanner {
  /**
   * Produces an idempotent installation plan:
   * - Never blindly reinstalls a healthy working installation.
   * - Preserves existing user configuration and creates backups before config updates.
   * - Installs only missing or incompatible components.
   */
  public createPlan(params: {
    inventory: InstallationInventory;
    scan: EnvironmentScanResult;
    dependencies: DependencyResolutionReport;
    artifacts?: PackageArtifactChecksum[];
    configDefaults?: Record<string, string>;
  }): InstallationPlan {
    const { inventory, scan, dependencies } = params;
    const steps: InstallationStep[] = [];
    const warnings: string[] = [...scan.warnings];

    if (dependencies.rejectedScripts.length > 0) {
      throw new Error('Rejected unverified remote installation script.');
    }

    if (inventory.state === 'incompatible-runtime') {
      warnings.push(
        'Incompatible runtime detected. Runtime upgrades require explicit human approval and are never performed automatically.'
      );
      return {
        id: `instplan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        targetId: inventory.targetId,
        application: inventory.application,
        installPath: inventory.installPath,
        currentState: inventory.state,
        idempotentNoOp: true,
        preservesExistingConfig: true,
        requiresApproval: true,
        steps: [],
        warnings,
        createdAtIso: new Date().toISOString(),
      };
    }

    // Never blindly reinstall an already healthy working application
    if (inventory.state === 'healthy' && dependencies.missingPackages.length === 0 && !params.artifacts?.length) {
      return {
        id: `instplan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        targetId: inventory.targetId,
        application: inventory.application,
        installPath: inventory.installPath,
        currentState: inventory.state,
        idempotentNoOp: true,
        preservesExistingConfig: true,
        requiresApproval: false,
        steps: [
          {
            id: 'step-verify-healthy',
            kind: 'verify-installation',
            description: 'Confirm existing healthy installation without modifying files or data',
            targetPath: inventory.installPath,
            required: true,
            reversible: true,
            requiresApproval: false,
            status: 'pending',
          },
        ],
        warnings,
        createdAtIso: new Date().toISOString(),
      };
    }

    if (!fs.existsSync(inventory.installPath)) {
      steps.push({
        id: 'step-create-install-dir',
        kind: 'create-directory',
        description: `Create installation directory ${inventory.installPath}`,
        targetPath: inventory.installPath,
        required: true,
        reversible: true,
        requiresApproval: false,
        status: 'pending',
      });
    }

    for (let i = 0; i < (params.artifacts?.length ?? 0); i += 1) {
      const artifact = params.artifacts![i];
      steps.push({
        id: `step-verify-checksum-${i + 1}`,
        kind: 'verify-checksum',
        description: `Verify SHA-256 checksum for ${path.basename(artifact.filePath)}`,
        targetPath: artifact.filePath,
        expectedSha256: artifact.expectedSha256,
        required: true,
        reversible: true,
        requiresApproval: false,
        status: 'pending',
      });
    }

    if (dependencies.missingPackages.length > 0) {
      steps.push({
        id: 'step-install-missing-deps',
        kind: 'install-dependencies',
        description: `Install missing dependencies (${dependencies.missingPackages.join(', ')}) using lockfile`,
        targetPath: inventory.installPath,
        packages: dependencies.missingPackages,
        required: true,
        reversible: false,
        requiresApproval: true,
        status: 'pending',
      });
    }

    const envFilePath = path.join(inventory.installPath, '.env');
    if (params.configDefaults && Object.keys(params.configDefaults).length > 0) {
      if (fs.existsSync(envFilePath)) {
        steps.push({
          id: 'step-backup-env',
          kind: 'backup-config',
          description: `Back up existing configuration ${envFilePath} before applying missing defaults`,
          targetPath: envFilePath,
          required: true,
          reversible: true,
          requiresApproval: false,
          status: 'pending',
        });
      }
      steps.push({
        id: 'step-write-config',
        kind: 'write-config',
        description: `Merge non-destructive default configuration keys into ${envFilePath}`,
        targetPath: envFilePath,
        required: true,
        reversible: true,
        requiresApproval: true,
        status: 'pending',
      });
    }

    steps.push({
      id: 'step-verify-final',
      kind: 'verify-installation',
      description: 'Verify installed files, dependencies, and health readiness',
      targetPath: inventory.installPath,
      required: true,
      reversible: true,
      requiresApproval: false,
      status: 'pending',
    });

    return {
      id: `instplan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      targetId: inventory.targetId,
      application: inventory.application,
      installPath: inventory.installPath,
      currentState: inventory.state,
      idempotentNoOp: false,
      preservesExistingConfig: true,
      requiresApproval: steps.some((step) => step.requiresApproval),
      steps,
      warnings,
      createdAtIso: new Date().toISOString(),
    };
  }
}
