export type ServerPlatform =
  | 'windows'
  | 'linux'
  | 'macos'
  | 'docker'
  | 'kubernetes';

export type ConnectionType =
  | 'local'
  | 'ssh'
  | 'container'
  | 'future-cloud';

export interface ServerTarget {
  id: string;
  name: string;
  platform: ServerPlatform;
  connectionType: ConnectionType;
  authorized: boolean;
  credentialRef?: string;
  allowedPaths: string[];
  host?: string;
  port?: number;
  sshUser?: string;
  knownHostsPath?: string;
  containerName?: string;
  healthUrl?: string;
  ownerUid?: string;
  createdAtIso?: string;
}

export interface ServerCapabilities {
  os: string;
  architecture: string;
  runtimeVersions: Record<string, string>;
  packageManagers: string[];
  availableDiskBytes?: number;
  availableMemoryBytes?: number;
  availablePorts: number[];
  dockerAvailable: boolean;
  serviceManagers: string[];
  runtimeWarnings?: string[];
  supported?: boolean;
}

export type InstallationState =
  | 'not-installed'
  | 'healthy'
  | 'degraded'
  | 'partially-installed'
  | 'incompatible-runtime'
  | 'config-invalid';

export interface InstallationInventory {
  targetId: string;
  application: string;
  installPath: string;
  state: InstallationState;
  installedVersion: string | null;
  supportedVersionRange: string;
  detectedFiles: string[];
  missingFiles: string[];
  missingDependencies: string[];
  incompatibleRuntimes: string[];
  configValid: boolean;
  configIssues: string[];
  healthRouteDefined: boolean;
  portListening: boolean;
  healthStatus: 'healthy' | 'unhealthy' | 'unreachable';
  inspectedAtIso: string;
}

export interface InstallationStep {
  id: string;
  kind:
    | 'create-directory'
    | 'backup-config'
    | 'verify-checksum'
    | 'install-dependencies'
    | 'write-config'
    | 'build-application'
    | 'verify-installation';
  description: string;
  targetPath?: string;
  required: boolean;
  reversible: boolean;
  requiresApproval: boolean;
  checksumSha256?: string;
  expectedSha256?: string;
  packages?: string[];
  status?: 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
}

export interface InstallationPlan {
  id: string;
  targetId: string;
  application: string;
  installPath: string;
  currentState: InstallationState;
  idempotentNoOp: boolean;
  preservesExistingConfig: boolean;
  requiresApproval: boolean;
  steps: InstallationStep[];
  warnings: string[];
  createdAtIso: string;
}

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export type RemediationType =
  | 'create-directory'
  | 'verify-dependency'
  | 'install-dependency'
  | 'repair-configuration'
  | 'restore-backup'
  | 'restart-service'
  | 'rebuild-application'
  | 'repair-permissions'
  | 'run-health-check'
  | 'rollback-installation';

export interface RemediationAction {
  id: string;
  type: RemediationType;
  risk: RiskLevel;
  targetId: string;
  description: string;
  reason: string;
  reversible: boolean;
  requiresApproval: boolean;
  parameters: Record<string, unknown>;
}

export interface DiagnosticFinding {
  id: string;
  severity: 'info' | 'warning' | 'error' | 'critical';
  component: string;
  title: string;
  evidence: string[];
  probableCause: string;
  confidence: number;
  affectedPaths?: string[];
  affectedServices?: string[];
}

export interface DiagnosticReport {
  id: string;
  targetId: string;
  application: string;
  collectedAtIso: string;
  capabilities: ServerCapabilities;
  inventory: InstallationInventory;
  health: HealthReport;
  logExcerpt: string[];
  logAvailable: boolean;
  findings: DiagnosticFinding[];
}

export interface HealthReport {
  targetId: string;
  application: string;
  url: string;
  checkedAtIso: string;
  processAlive: boolean;
  portListening: boolean;
  healthy: boolean;
  statusCode: number | null;
  latencyMs: number;
  responseStatus?: string;
  error?: string;
}

export interface ExecutionReport {
  ok: boolean;
  targetId: string;
  operation: string;
  startedAtIso: string;
  finishedAtIso: string;
  exitCode: number | null;
  logs: string[];
  changedPaths: string[];
  backupId?: string;
  error?: string;
}

export interface RepairPlan {
  id: string;
  targetId: string;
  application: string;
  summary: string;
  explanation: {
    whatFailed: string;
    whyItFailed: string;
    evidence: string[];
    affectedItems: string[];
    proposedChanges: string[];
    reversible: boolean;
    expectedResult: string;
  };
  findings: DiagnosticFinding[];
  actions: RemediationAction[];
  requiresHumanApproval: boolean;
  rollbackAvailable: boolean;
  source: 'deterministic' | 'ai-assisted';
  approvedActionIds: string[];
  approvedBy?: string;
  approvedAtIso?: string;
  status:
    | 'proposed'
    | 'awaiting-approval'
    | 'executing'
    | 'verified'
    | 'failed'
    | 'rolled-back';
  createdAtIso: string;
}

export type AutomationMode =
  | 'diagnose-only'
  | 'assisted-repair'
  | 'approved-safe-auto-repair';

export interface AutomationPolicy {
  targetId: string;
  mode: AutomationMode;
  enabled: boolean;
  paused: boolean;
  allowedSafeActionTypes: RemediationType[];
  updatedBy: string;
  updatedAtIso: string;
}

export interface ServerAdapter {
  readonly platform: ServerPlatform;
  readonly connectionType: ConnectionType;
  detect(target: ServerTarget): Promise<ServerCapabilities>;
  inspect(target: ServerTarget, application: string): Promise<InstallationInventory>;
  install(target: ServerTarget, plan: InstallationPlan): Promise<ExecutionReport>;
  diagnose(target: ServerTarget, application: string): Promise<DiagnosticReport>;
  executeRemediation(target: ServerTarget, action: RemediationAction): Promise<ExecutionReport>;
  healthCheck(target: ServerTarget, application: string): Promise<HealthReport>;
}
