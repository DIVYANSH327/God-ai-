import path from 'node:path';
import type {
  AutomationMode,
  AutomationPolicy,
  RemediationAction,
  RemediationType,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';
import { isPathWithinAllowedRoots } from '../serverAdapters/localServerAdapter.ts';
import {
  ALWAYS_APPROVAL_REQUIRED_TYPES,
  SAFE_AUTO_REPAIR_ACTION_TYPES,
  validateRemediationActionSchema,
} from './repairTypes.ts';

export interface PolicyEvaluationResult {
  allowed: boolean;
  requiresHumanApproval: boolean;
  reasons: string[];
}

export class RepairPolicyEngine {
  private readonly policies = new Map<string, AutomationPolicy>();

  public getPolicy(targetId: string): AutomationPolicy {
    const existing = this.policies.get(targetId);
    if (existing) return existing;
    return {
      targetId,
      mode: 'assisted-repair',
      enabled: true,
      paused: false,
      allowedSafeActionTypes: ['create-directory', 'verify-dependency', 'run-health-check'],
      updatedBy: 'system-default',
      updatedAtIso: new Date().toISOString(),
    };
  }

  public listPolicies(targetIds: string[]): AutomationPolicy[] {
    const seen = new Set<string>();
    const results: AutomationPolicy[] = [];
    for (const id of [...targetIds, ...this.policies.keys()]) {
      if (seen.has(id)) continue;
      seen.add(id);
      results.push(this.getPolicy(id));
    }
    return results;
  }

  public updatePolicy(params: {
    targetId: string;
    mode: AutomationMode;
    enabled: boolean;
    paused: boolean;
    allowedSafeActionTypes?: RemediationType[];
    updatedBy: string;
  }): AutomationPolicy {
    if (
      params.mode !== 'diagnose-only' &&
      params.mode !== 'assisted-repair' &&
      params.mode !== 'approved-safe-auto-repair'
    ) {
      throw new Error(`Invalid automation mode "${String(params.mode)}".`);
    }

    // Filter allowedSafeActionTypes strictly to the safe low-risk subset
    const safeActions = (params.allowedSafeActionTypes ?? ['create-directory', 'verify-dependency', 'run-health-check'])
      .filter((type) => SAFE_AUTO_REPAIR_ACTION_TYPES.has(type));

    const updated: AutomationPolicy = {
      targetId: params.targetId,
      mode: params.mode,
      enabled: Boolean(params.enabled),
      paused: Boolean(params.paused),
      allowedSafeActionTypes: safeActions,
      updatedBy: params.updatedBy,
      updatedAtIso: new Date().toISOString(),
    };
    this.policies.set(params.targetId, updated);
    return updated;
  }

  private validateActionPathBounds(target: ServerTarget, action: RemediationAction): string[] {
    const errors: string[] = [];
    const pathCandidates: string[] = [];

    if (typeof action.parameters.path === 'string') {
      pathCandidates.push(action.parameters.path);
    }
    if (typeof action.parameters.projectRoot === 'string') {
      pathCandidates.push(action.parameters.projectRoot);
    }

    for (const rawPath of pathCandidates) {
      if (!rawPath.trim() || rawPath.includes('\0')) {
        errors.push(`Invalid empty or NUL path parameter in action "${action.id}".`);
        continue;
      }
      if (target.connectionType === 'local') {
        if (!isPathWithinAllowedRoots(rawPath, target.allowedPaths)) {
          errors.push(
            `Path "${path.resolve(rawPath)}" is outside approved directories for target "${target.id}".`
          );
        }
      } else if (target.connectionType === 'ssh') {
        const clean = rawPath.replace(/\/+$/, '');
        const ok =
          /^\/[a-zA-Z0-9._/-]{1,240}$/.test(clean) &&
          !clean.includes('..') &&
          target.allowedPaths.some((root) => {
            const cleanRoot = root.replace(/\/+$/, '');
            return clean === cleanRoot || clean.startsWith(`${cleanRoot}/`);
          });
        if (!ok) {
          errors.push(`Remote path "${rawPath}" is outside approved directories for target "${target.id}".`);
        }
      }
    }

    return errors;
  }

  /**
   * Deterministically validates every proposed remediation action before execution.
   * AI-generated actions can NEVER bypass target authorization, path containment,
   * risk rules, or human approval requirements.
   */
  public evaluateAction(params: {
    target: ServerTarget | null;
    action: unknown;
    approvedByHuman: boolean;
    policyOverride?: AutomationPolicy;
  }): PolicyEvaluationResult {
    const { target, action, approvedByHuman } = params;
    const reasons: string[] = [];

    if (!target) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: ['Unknown targetId: target is not registered in the allowlist.'],
      };
    }

    if (!target.authorized) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: [`Target "${target.id}" is not authorized for remediation.`],
      };
    }

    const schemaCheck = validateRemediationActionSchema(action, target.id);
    if (!schemaCheck.valid) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: schemaCheck.errors,
      };
    }

    const typedAction = action as RemediationAction;
    const pathErrors = this.validateActionPathBounds(target, typedAction);
    if (pathErrors.length > 0) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: pathErrors,
      };
    }

    // Validate required parameters per action type
    if (typedAction.type === 'create-directory' && typeof typedAction.parameters.path !== 'string') {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: ['create-directory requires a string "path" parameter.'],
      };
    }
    if (
      typedAction.type === 'repair-configuration' &&
      (typeof typedAction.parameters.path !== 'string' ||
        typeof typedAction.parameters.key !== 'string' ||
        typeof typedAction.parameters.value !== 'string')
    ) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: ['repair-configuration requires string "path", "key", and "value" parameters.'],
      };
    }

    const policy = params.policyOverride ?? this.getPolicy(target.id);
    if (!policy.enabled || policy.paused) {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: [`Automation/remediation policy for target "${target.id}" is paused or disabled.`],
      };
    }

    if (policy.mode === 'diagnose-only') {
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons: ['Target is in Mode 1 (Diagnose Only). No modifying actions are permitted.'],
      };
    }

    const isAlwaysApproval =
      ALWAYS_APPROVAL_REQUIRED_TYPES.has(typedAction.type) ||
      typedAction.risk !== 'low' ||
      !typedAction.reversible;

    const eligibleForSafeAuto =
      policy.mode === 'approved-safe-auto-repair' &&
      !isAlwaysApproval &&
      SAFE_AUTO_REPAIR_ACTION_TYPES.has(typedAction.type) &&
      policy.allowedSafeActionTypes.includes(typedAction.type);

    const requiresHumanApproval = !eligibleForSafeAuto;

    if (requiresHumanApproval && !approvedByHuman) {
      reasons.push(
        `Action "${typedAction.type}" (risk=${typedAction.risk}) requires explicit human approval under mode "${policy.mode}".`
      );
      return {
        allowed: false,
        requiresHumanApproval: true,
        reasons,
      };
    }

    return {
      allowed: true,
      requiresHumanApproval,
      reasons: [],
    };
  }
}
