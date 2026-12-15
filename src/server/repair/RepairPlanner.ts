import crypto from 'node:crypto';
import path from 'node:path';
import type {
  DiagnosticFinding,
  DiagnosticReport,
  RemediationAction,
  RepairPlan,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import { ALWAYS_APPROVAL_REQUIRED_TYPES } from './repairTypes.ts';

export class RepairPlanner {
  /**
   * Builds a structured, policy-ready RepairPlan from verified diagnostic findings.
   * Every action uses the strict typed RemediationType contract (never free-form commands).
   */
  public buildPlan(params: {
    target: ServerTarget;
    report: DiagnosticReport;
    findings: DiagnosticFinding[];
    aiSummary?: string;
    aiProposedActions?: RemediationAction[];
  }): RepairPlan {
    const { target, report, findings } = params;
    const actions: RemediationAction[] = [];
    const installPath = report.inventory.installPath;
    const runtimeDir = target.allowedPaths[1] || path.join(installPath, '.godx-runtime');

    const addAction = (action: Omit<RemediationAction, 'id'>) => {
      const id = `act-${action.type}-${crypto.randomBytes(3).toString('hex')}`;
      const enforcedApproval =
        action.requiresApproval ||
        ALWAYS_APPROVAL_REQUIRED_TYPES.has(action.type) ||
        action.risk !== 'low' ||
        !action.reversible;
      actions.push({
        ...action,
        id,
        requiresApproval: enforcedApproval,
      });
    };

    const hasLogFinding = findings.some((f) => f.component === 'runtime-logs' || f.component === 'logging');
    const hasDepFinding = findings.some((f) => f.component === 'dependencies');
    const hasConfigFinding = findings.some((f) => f.component === 'configuration');
    const hasHealthFinding = findings.some(
      (f) =>
        f.component === 'service-process' ||
        f.component === 'service-health' ||
        f.component === 'health-check' ||
        f.component === 'process-lifecycle' ||
        f.component === 'docker-container' ||
        f.component === 'remote-service'
    );

    if (hasLogFinding && target.connectionType === 'local') {
      addAction({
        type: 'create-directory',
        risk: 'low',
        targetId: target.id,
        description: `Ensure runtime log directory exists at ${runtimeDir}`,
        reason: 'Runtime logs were missing or unavailable; creating the scoped directory enables durable crash diagnostics.',
        reversible: true,
        requiresApproval: false,
        parameters: { path: runtimeDir },
      });
    }

    if (hasDepFinding) {
      addAction({
        type: 'verify-dependency',
        risk: 'low',
        targetId: target.id,
        description: `Verify installed packages in ${installPath}`,
        reason: 'Confirm exact missing packages before attempting installation.',
        reversible: true,
        requiresApproval: false,
        parameters: { projectRoot: installPath },
      });
      addAction({
        type: 'install-dependency',
        risk: 'medium',
        targetId: target.id,
        description: `Install missing dependencies in ${installPath} using lockfile`,
        reason: 'Required packages are absent from node_modules.',
        reversible: false,
        requiresApproval: true,
        parameters: { projectRoot: installPath },
      });
    }

    if (hasConfigFinding && target.connectionType === 'local') {
      const envPath = path.join(installPath, '.env');
      addAction({
        type: 'repair-configuration',
        risk: 'medium',
        targetId: target.id,
        description: `Restore loopback-safe HOST=127.0.0.1 in ${envPath}`,
        reason: 'Server bind configuration failed validation; resetting HOST to 127.0.0.1 with pre-change backup restores safe local startup.',
        reversible: true,
        requiresApproval: true,
        parameters: { path: envPath, key: 'HOST', value: '127.0.0.1' },
      });
    }

    if (hasHealthFinding) {
      if (target.platform === 'docker') {
        addAction({
          type: 'restart-service',
          risk: 'medium',
          targetId: target.id,
          description: `Restart authorized Docker container ${target.containerName || target.name}`,
          reason: 'Container health verification failed.',
          reversible: true,
          requiresApproval: true,
          parameters: { application: report.application },
        });
      }
      addAction({
        type: 'run-health-check',
        risk: 'low',
        targetId: target.id,
        description: `Verify live /api/health endpoint for ${report.application}`,
        reason: 'Confirm actual HTTP 200 ready response after remediation.',
        reversible: true,
        requiresApproval: false,
        parameters: { application: report.application },
      });
    }

    // Merge validated AI-proposed actions if provided (deduplicated by type + description)
    for (const aiAct of params.aiProposedActions ?? []) {
      const duplicate = actions.some(
        (existing) => existing.type === aiAct.type && existing.description === aiAct.description
      );
      if (!duplicate) {
        addAction({
          type: aiAct.type,
          risk: aiAct.risk,
          targetId: target.id,
          description: aiAct.description,
          reason: aiAct.reason,
          reversible: aiAct.reversible,
          requiresApproval: aiAct.requiresApproval,
          parameters: aiAct.parameters,
        });
      }
    }

    const requiresHumanApproval = actions.some((a) => a.requiresApproval);
    const affectedItems = Array.from(
      new Set(
        findings.flatMap((f) => [...(f.affectedPaths ?? []), ...(f.affectedServices ?? [])])
      )
    );
    const primaryFinding = findings[0];

    return {
      id: `repplan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      targetId: target.id,
      application: report.application,
      summary:
        params.aiSummary ||
        (primaryFinding
          ? `${primaryFinding.title} (${findings.length} finding(s) analyzed)`
          : 'No critical failures detected; system appears healthy.'),
      explanation: {
        whatFailed: primaryFinding ? primaryFinding.title : 'No active failure detected',
        whyItFailed: primaryFinding
          ? primaryFinding.probableCause
          : 'All diagnostic checks passed without critical errors.',
        evidence: findings.flatMap((f) => f.evidence).slice(0, 12),
        affectedItems: affectedItems.length > 0 ? affectedItems : [installPath],
        proposedChanges:
          actions.length > 0
            ? actions.map((a) => `[${a.risk.toUpperCase()}] ${a.description}`)
            : ['No modifications required.'],
        reversible: actions.every((a) => a.reversible),
        expectedResult:
          actions.length > 0
            ? `Target "${target.name}" passes live /api/health verification with durable logs and clean configuration.`
            : 'Service remains healthy without unnecessary changes.',
      },
      findings,
      actions,
      requiresHumanApproval,
      rollbackAvailable: actions.some((a) => a.type === 'repair-configuration' || a.type === 'create-directory'),
      source: params.aiSummary ? 'ai-assisted' : 'deterministic',
      approvedActionIds: [],
      status: requiresHumanApproval ? 'awaiting-approval' : 'proposed',
      createdAtIso: new Date().toISOString(),
    };
  }
}
