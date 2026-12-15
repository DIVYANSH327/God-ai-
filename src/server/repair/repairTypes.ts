import type {
  AutomationMode,
  AutomationPolicy,
  DiagnosticFinding,
  DiagnosticReport,
  ExecutionReport,
  HealthReport,
  RemediationAction,
  RemediationType,
  RepairPlan,
  RiskLevel,
} from '../serverAdapters/adapterTypes.ts';

export type {
  AutomationMode,
  AutomationPolicy,
  DiagnosticFinding,
  DiagnosticReport,
  ExecutionReport,
  HealthReport,
  RemediationAction,
  RemediationType,
  RepairPlan,
  RiskLevel,
};

export const VALID_RISK_LEVELS = new Set<RiskLevel>(['low', 'medium', 'high', 'critical']);

export const VALID_REMEDIATION_TYPES = new Set<RemediationType>([
  'create-directory',
  'verify-dependency',
  'install-dependency',
  'repair-configuration',
  'restore-backup',
  'restart-service',
  'rebuild-application',
  'repair-permissions',
  'run-health-check',
  'rollback-installation',
]);

/**
 * Only low-risk, reversible actions eligible for Mode 3 ("approved-safe-auto-repair")
 * when explicitly enabled by an authorized operator policy.
 */
export const SAFE_AUTO_REPAIR_ACTION_TYPES = new Set<RemediationType>([
  'create-directory',
  'verify-dependency',
  'run-health-check',
]);

/**
 * High-impact or system-modifying action types that ALWAYS require explicit human approval.
 */
export const ALWAYS_APPROVAL_REQUIRED_TYPES = new Set<RemediationType>([
  'install-dependency',
  'repair-configuration',
  'restore-backup',
  'restart-service',
  'rebuild-application',
  'repair-permissions',
  'rollback-installation',
]);

export const FORBIDDEN_PARAMETER_KEYS = new Set([
  'command',
  'cmd',
  'shell',
  'script',
  'bash',
  'powershell',
  'eval',
  'exec',
]);

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateRemediationActionSchema(
  raw: unknown,
  expectedTargetId?: string
): SchemaValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['RemediationAction must be a JSON object.'] };
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.id !== 'string' || !/^[a-zA-Z0-9._-]{2,80}$/.test(obj.id)) {
    errors.push('Invalid action id.');
  }
  if (typeof obj.type !== 'string' || !VALID_REMEDIATION_TYPES.has(obj.type as RemediationType)) {
    errors.push(`Unknown or unsupported action type "${String(obj.type)}".`);
  }
  if (typeof obj.risk !== 'string' || !VALID_RISK_LEVELS.has(obj.risk as RiskLevel)) {
    errors.push(`Invalid risk level "${String(obj.risk)}".`);
  }
  if (typeof obj.targetId !== 'string' || !obj.targetId.trim()) {
    errors.push('Missing targetId.');
  } else if (expectedTargetId && obj.targetId !== expectedTargetId) {
    errors.push(`Action targetId "${obj.targetId}" does not match plan targetId "${expectedTargetId}".`);
  }
  if (typeof obj.description !== 'string' || obj.description.trim().length < 3) {
    errors.push('Action description must be a non-empty string.');
  }
  if (typeof obj.reason !== 'string' || obj.reason.trim().length < 3) {
    errors.push('Action reason must be a non-empty string.');
  }
  if (typeof obj.reversible !== 'boolean') {
    errors.push('Action reversible flag must be boolean.');
  }
  if (typeof obj.requiresApproval !== 'boolean') {
    errors.push('Action requiresApproval flag must be boolean.');
  }
  if (!obj.parameters || typeof obj.parameters !== 'object' || Array.isArray(obj.parameters)) {
    errors.push('Action parameters must be a plain object.');
  } else {
    const params = obj.parameters as Record<string, unknown>;
    for (const key of Object.keys(params)) {
      if (FORBIDDEN_PARAMETER_KEYS.has(key.toLowerCase())) {
        errors.push(`Forbidden free-form execution parameter "${key}" is rejected.`);
      }
    }
    if ('command' in obj || 'shell' in obj || 'script' in obj) {
      errors.push('Free-form command/shell/script execution fields are strictly forbidden.');
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validateRepairPlanSchema(raw: unknown): SchemaValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['RepairPlan must be a JSON object.'] };
  }
  const plan = raw as Record<string, unknown>;
  if (typeof plan.id !== 'string' || !plan.id.trim()) errors.push('Missing plan.id.');
  if (typeof plan.targetId !== 'string' || !plan.targetId.trim()) errors.push('Missing plan.targetId.');
  if (!Array.isArray(plan.findings)) errors.push('plan.findings must be an array.');
  if (!Array.isArray(plan.actions)) {
    errors.push('plan.actions must be an array.');
  } else {
    for (let i = 0; i < plan.actions.length; i += 1) {
      const check = validateRemediationActionSchema(
        plan.actions[i],
        typeof plan.targetId === 'string' ? plan.targetId : undefined
      );
      if (!check.valid) {
        errors.push(`actions[${i}]: ${check.errors.join('; ')}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export interface RepairActionExecutionEntry {
  actionId: string;
  actionType: RemediationType;
  risk: RiskLevel;
  approved: boolean;
  ok: boolean;
  exitCode: number | null;
  logs: string[];
  changedPaths: string[];
  error?: string;
}

export interface RepairVerificationReport {
  verified: boolean;
  checkedAtIso: string;
  health: HealthReport;
  remainingCriticalFindings: number;
  summary: string;
}

export interface RepairJobRecord {
  id: string;
  planId: string;
  targetId: string;
  application: string;
  actor: string;
  mode: AutomationMode;
  status: 'running' | 'verified' | 'failed' | 'rolled-back';
  backupId?: string;
  executedActions: RepairActionExecutionEntry[];
  verification?: RepairVerificationReport;
  rollbackStatus: 'not-needed' | 'available' | 'rolled-back' | 'rollback-failed';
  startedAtIso: string;
  finishedAtIso?: string;
  error?: string;
}

export interface RepairAuditEntry {
  id: string;
  jobId: string;
  planId?: string;
  targetId: string;
  actor: string;
  startedAtIso: string;
  finishedAtIso: string;
  detectedIssue: string;
  evidence: string[];
  proposedActions: string[];
  approvalDecision: string;
  executedActions: Array<{
    actionId: string;
    type: RemediationType;
    exitCode: number | null;
    ok: boolean;
  }>;
  healthCheckResult?: {
    url: string;
    healthy: boolean;
    statusCode: number | null;
    error?: string;
  };
  rollbackStatus: string;
  finalOutcome: 'verified' | 'failed' | 'rejected' | 'rolled-back' | 'diagnosed';
}
