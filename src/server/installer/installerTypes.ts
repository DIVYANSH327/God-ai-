import type {
  InstallationInventory,
  InstallationPlan,
  ServerCapabilities,
} from '../serverAdapters/adapterTypes.ts';

export type {
  InstallationInventory,
  InstallationPlan,
  InstallationState,
  InstallationStep,
} from '../serverAdapters/adapterTypes.ts';

export interface EnvironmentScanResult {
  targetId: string;
  scannedAtIso: string;
  capabilities: ServerCapabilities;
  diskSufficient: boolean;
  memorySufficient: boolean;
  writePermissionOk: boolean;
  runtimeCompatible: boolean;
  warnings: string[];
}

export interface DependencyCheckSpec {
  packageName: string;
  required: boolean;
  installed: boolean;
  installedVersion: string | null;
  lockedVersion: string | null;
}

export interface PackageArtifactChecksum {
  filePath: string;
  expectedSha256: string;
}

export interface DependencyResolutionReport {
  installPath: string;
  lockfilePresent: boolean;
  lockfileType: 'package-lock.json' | 'none';
  dependencies: DependencyCheckSpec[];
  missingPackages: string[];
  checksumVerified: boolean;
  checksumErrors: string[];
  rejectedScripts: string[];
}

export interface BackupFileEntry {
  filePath: string;
  existedBefore: boolean;
  originalContent?: string;
  originalSha256?: string;
  writtenSha256?: string;
}

export interface InstallationBackupRecord {
  backupId: string;
  jobId: string;
  targetId: string;
  createdAtIso: string;
  files: BackupFileEntry[];
  createdDirectories: string[];
}

export interface InstallationVerificationResult {
  verified: boolean;
  checkedAtIso: string;
  inventoryState: InstallationInventory['state'];
  dependenciesOk: boolean;
  configOk: boolean;
  healthRouteDefined: boolean;
  healthCheckPassed: boolean;
  issues: string[];
}

export type InstallationJobStatus =
  | 'planned'
  | 'running'
  | 'interrupted'
  | 'completed'
  | 'failed'
  | 'rolled-back';

export interface InstallationJobRecord {
  id: string;
  targetId: string;
  application: string;
  actor: string;
  plan: InstallationPlan;
  status: InstallationJobStatus;
  completedStepIds: string[];
  failedStepId?: string;
  backupId?: string;
  verification?: InstallationVerificationResult;
  logs: string[];
  startedAtIso: string;
  finishedAtIso?: string;
  error?: string;
}
