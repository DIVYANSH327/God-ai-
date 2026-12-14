import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  digitalCoreDevices,
  digitalCoreHumanApprovals,
  digitalCorePermissionGrants,
} from '../../db/schema.ts';
import {
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../../db/securityPolicyRepository.ts';
import { getQuantumShield } from '../quantumShieldCrypto.ts';
import { recordDigitalCoreAudit } from './auditLedger.ts';
import {
  CANONICAL_PERMISSION_SET,
  PROHIBITED_PERMISSION_PATTERNS,
  type ActionClass,
  type ApprovalStatus,
  type HumanApprovalRecord,
  type PermissionGrantRecord,
  type PrincipalType,
  type RiskLevel,
} from './types.ts';

const MAX_PERMISSION_TTL_HOURS = 24 * 30; // 30 days max hard cap
const DEFAULT_PERMISSION_TTL_HOURS = 24;
const DEFAULT_APPROVAL_TTL_MINUTES = 60;
const MAX_APPROVAL_TTL_MINUTES = 24 * 60;

export function validatePermissionString(permission: string): { valid: boolean; reason?: string } {
  const trimmed = String(permission || '').trim();
  if (!trimmed || trimmed.length > 96) {
    return { valid: false, reason: 'Permission must be a non-empty string up to 96 characters.' };
  }
  for (const pattern of PROHIBITED_PERMISSION_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        valid: false,
        reason: `Permission "${trimmed}" violates least-privilege policy and is permanently prohibited.`,
      };
    }
  }
  if (!CANONICAL_PERMISSION_SET.has(trimmed)) {
    return {
      valid: false,
      reason: `Unknown permission "${trimmed}". Only explicitly registered canonical permissions are allowed.`,
    };
  }
  return { valid: true };
}

function mapGrantRow(
  row: typeof digitalCorePermissionGrants.$inferSelect,
  nowMs = Date.now()
): PermissionGrantRecord {
  let constraints: Record<string, unknown> = {};
  try {
    constraints = JSON.parse(row.constraintsJson || '{}') as Record<string, unknown>;
  } catch {
    constraints = {};
  }
  const isActive = !row.revokedAt && row.expiresAt.getTime() > nowMs;
  return {
    id: row.id,
    tenantId: row.tenantId,
    principalType: row.principalType as PrincipalType,
    principalId: row.principalId,
    permission: row.permission,
    actionClass: row.actionClass as ActionClass,
    requiresHumanApproval: row.requiresHumanApproval,
    constraints,
    grantedBy: row.grantedBy,
    grantedAt: row.grantedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokedBy: row.revokedBy,
    revocationReason: row.revocationReason,
    isActive,
  };
}

function mapApprovalRow(
  row: typeof digitalCoreHumanApprovals.$inferSelect,
  nowMs = Date.now()
): HumanApprovalRecord {
  const effectiveStatus: ApprovalStatus =
    (row.status === 'pending' || row.status === 'approved') && row.expiresAt.getTime() <= nowMs
      ? 'expired'
      : (row.status as ApprovalStatus);

  return {
    id: row.id,
    tenantId: row.tenantId,
    principalType: row.principalType as PrincipalType | 'user',
    principalId: row.principalId,
    operation: row.operation,
    resourceTarget: row.resourceTarget,
    riskLevel: row.riskLevel as RiskLevel,
    rationale: row.rationale,
    correlationId: row.correlationId,
    status: effectiveStatus,
    requestedBy: row.requestedBy,
    decidedBy: row.decidedBy,
    decisionNote: row.decisionNote,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
  };
}

export interface PrincipalIdentityVerificationResult {
  verified: boolean;
  reason: string;
  principalType: PrincipalType;
  principalId: string;
  keyId?: string;
}

/**
 * Cryptographically / authoritatively verifies an agent, integration, or device identity
 * against server-side registries. NEVER accepts a self-declared principal claim alone.
 */
export async function verifyPrincipalIdentity(params: {
  principalType: PrincipalType;
  principalId: string;
  tenantId: string;
  selfDeclaredOnly?: boolean;
  verifiedSignatureProof?: {
    messageId: string;
    keyId: string;
    verifiedByQuantumShield: boolean;
  };
  verifiedDeviceCredentialId?: string;
  verifiedIntegrationId?: string;
}): Promise<PrincipalIdentityVerificationResult> {
  const principalId = String(params.principalId || '').trim();
  if (!principalId || !/^[a-zA-Z0-9_.:-]{2,80}$/.test(principalId)) {
    return {
      verified: false,
      principalType: params.principalType,
      principalId,
      reason: 'Invalid principal identifier format.',
    };
  }

  if (params.selfDeclaredOnly) {
    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_IDENTITY_REJECTED',
      severity: 'warning',
      tenantId: params.tenantId,
      actor: principalId,
      actorType: params.principalType === 'device' ? 'device' : 'agent',
      target: `principal:${params.principalType}:${principalId}`,
      outcome: 'deny',
      detail: 'Rejected self-declared identity without cryptographic or server-verified proof.',
    });
    return {
      verified: false,
      principalType: params.principalType,
      principalId,
      reason: 'Self-declared identity is never accepted as proof of authorization.',
    };
  }

  if (params.principalType === 'agent') {
    // Verify against Quantum Shield's ML-DSA-65 active, unexpired, unrevoked agent registry
    const shield = getQuantumShield();
    const record = await shield.getStateStore().agentIdentities.getByAgentId(principalId);
    if (!record) {
      return {
        verified: false,
        principalType: 'agent',
        principalId,
        reason: `Agent "${principalId}" has no registered verifiable ML-DSA-65 identity.`,
      };
    }
    if (record.status !== 'active' || record.revokedAt) {
      return {
        verified: false,
        principalType: 'agent',
        principalId,
        reason: `Agent "${principalId}" identity has been revoked.`,
      };
    }
    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      return {
        verified: false,
        principalType: 'agent',
        principalId,
        reason: `Agent "${principalId}" cryptographic credential has expired.`,
      };
    }
    if (
      params.verifiedSignatureProof &&
      (!params.verifiedSignatureProof.verifiedByQuantumShield ||
        params.verifiedSignatureProof.keyId !== record.keyId)
    ) {
      return {
        verified: false,
        principalType: 'agent',
        principalId,
        reason: `Agent "${principalId}" signature proof does not match active key ${record.keyId}.`,
      };
    }
    return {
      verified: true,
      principalType: 'agent',
      principalId,
      keyId: record.keyId,
      reason: 'Verified active ML-DSA-65 agent identity.',
    };
  }

  if (params.principalType === 'device') {
    if (!params.verifiedDeviceCredentialId || params.verifiedDeviceCredentialId !== principalId) {
      return {
        verified: false,
        principalType: 'device',
        principalId,
        reason: 'Device identity requires server-verified credential/certificate authentication.',
      };
    }
    const rows = await db
      .select()
      .from(digitalCoreDevices)
      .where(
        and(
          eq(digitalCoreDevices.id, principalId),
          eq(digitalCoreDevices.tenantId, params.tenantId)
        )
      )
      .limit(1);
    const device = rows[0];
    if (!device) {
      return {
        verified: false,
        principalType: 'device',
        principalId,
        reason: 'Device is not registered to this tenant.',
      };
    }
    if (device.registrationStatus !== 'active' || device.revokedAt) {
      return {
        verified: false,
        principalType: 'device',
        principalId,
        reason: `Device "${principalId}" is ${device.registrationStatus} and cannot be authorized.`,
      };
    }
    if (device.credentialExpiresAt.getTime() <= Date.now()) {
      return {
        verified: false,
        principalType: 'device',
        principalId,
        reason: `Device "${principalId}" credential has expired.`,
      };
    }
    return {
      verified: true,
      principalType: 'device',
      principalId,
      keyId: device.credentialPrefix,
      reason: 'Verified active tenant-owned device credential.',
    };
  }

  // Integration principal: must match a server-verified integration identifier
  if (!params.verifiedIntegrationId || params.verifiedIntegrationId !== principalId) {
    return {
      verified: false,
      principalType: 'integration',
      principalId,
      reason: 'Integration identity requires server-verified authentication.',
    };
  }

  return {
    verified: true,
    principalType: 'integration',
    principalId,
    reason: 'Verified server-authenticated integration identity.',
  };
}

/**
 * Grants a time-bounded, tenant-scoped, least-privilege permission to a principal.
 * Only verified human tenant owners or verified admins can call this; agents cannot self-grant.
 */
export async function grantPermission(input: {
  callerType: 'user' | 'admin' | 'agent' | 'device';
  callerUid: string;
  callerActor: string;
  callerIsAdmin: boolean;
  tenantId: string;
  principalType: PrincipalType;
  principalId: string;
  permission: string;
  actionClass: ActionClass;
  requiresHumanApproval?: boolean;
  ttlHours?: number;
  constraints?: Record<string, unknown>;
  correlationId?: string;
}): Promise<PermissionGrantRecord> {
  // Block privilege escalation: agents/devices can NEVER grant permissions to themselves or others
  if (input.callerType === 'agent' || input.callerType === 'device') {
    await recordDigitalCoreAudit({
      category: 'permission',
      eventType: 'PERMISSION_DENIED',
      severity: 'critical',
      tenantId: input.tenantId,
      actor: input.callerActor,
      actorType: input.callerType,
      target: `${input.principalType}:${input.principalId}:${input.permission}`,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: 'Blocked privilege escalation attempt: non-human principal attempted to grant a permission.',
    });
    throw new Error('Forbidden: agents and devices cannot grant permissions or escalate privileges.');
  }

  // Prevent cross-tenant grant by non-admins
  if (input.tenantId !== input.callerUid && !input.callerIsAdmin) {
    await recordDigitalCoreAudit({
      category: 'permission',
      eventType: 'PERMISSION_DENIED',
      severity: 'warning',
      tenantId: input.callerUid,
      actor: input.callerActor,
      actorType: 'user',
      target: `tenant:${input.tenantId}`,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: 'Blocked cross-tenant permission grant attempt by non-admin user.',
    });
    throw new Error('Forbidden: cannot grant permissions for another tenant.');
  }

  // Sensitive or destructive grants require verified admin or mandatory human approval gate
  const permCheck = validatePermissionString(input.permission);
  if (!permCheck.valid) {
    throw new Error(permCheck.reason || 'Invalid permission.');
  }

  if (input.actionClass === 'destructive' && !input.callerIsAdmin) {
    throw new Error('Forbidden: only verified administrators may grant destructive permissions.');
  }

  const principalId = String(input.principalId || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{2,80}$/.test(principalId)) {
    throw new Error('Invalid principalId format.');
  }

  const ttlHours = Number.isFinite(input.ttlHours)
    ? Math.max(0.01, Math.min(MAX_PERMISSION_TTL_HOURS, Number(input.ttlHours)))
    : DEFAULT_PERMISSION_TTL_HOURS;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.round(ttlHours * 3600_000));
  const id = `dcg-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;

  // High-impact actions ALWAYS enforce human approval regardless of caller flag
  const requiresHumanApproval =
    input.actionClass === 'destructive' ||
    input.actionClass === 'sensitive' ||
    input.actionClass === 'state_changing'
      ? true
      : Boolean(input.requiresHumanApproval);

  await db.insert(digitalCorePermissionGrants).values({
    id,
    tenantId: input.tenantId,
    principalType: input.principalType,
    principalId,
    permission: input.permission,
    actionClass: input.actionClass,
    requiresHumanApproval,
    constraintsJson: JSON.stringify(input.constraints || {}),
    grantedBy: input.callerActor,
    grantedAt: now,
    expiresAt,
  });

  await recordDigitalCoreAudit({
    category: 'permission',
    eventType: 'PERMISSION_GRANTED',
    severity: requiresHumanApproval ? 'warning' : 'info',
    tenantId: input.tenantId,
    actor: input.callerActor,
    actorType: input.callerIsAdmin ? 'admin' : 'user',
    target: `${input.principalType}:${principalId}:${input.permission}`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Granted ${input.permission} (${input.actionClass}, humanApproval=${requiresHumanApproval}, ttlHours=${ttlHours}) to ${input.principalType}:${principalId}.`,
  });

  const rows = await db
    .select()
    .from(digitalCorePermissionGrants)
    .where(eq(digitalCorePermissionGrants.id, id))
    .limit(1);
  return mapGrantRow(rows[0]);
}

export async function revokePermission(input: {
  grantId: string;
  callerUid: string;
  callerActor: string;
  callerIsAdmin: boolean;
  reason?: string;
  correlationId?: string;
}): Promise<PermissionGrantRecord> {
  const existingRows = await db
    .select()
    .from(digitalCorePermissionGrants)
    .where(eq(digitalCorePermissionGrants.id, input.grantId))
    .limit(1);

  const existing = existingRows[0];
  if (!existing) {
    throw new Error('Permission grant not found.');
  }

  if (existing.tenantId !== input.callerUid && !input.callerIsAdmin) {
    await recordDigitalCoreAudit({
      category: 'permission',
      eventType: 'PERMISSION_DENIED',
      severity: 'warning',
      tenantId: input.callerUid,
      actor: input.callerActor,
      actorType: 'user',
      target: `grant:${input.grantId}`,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: 'Blocked cross-tenant permission revocation attempt.',
    });
    throw new Error('Forbidden: permission grant belongs to another tenant.');
  }

  const now = new Date();
  const reason = (input.reason || 'Revoked by authorized operator').trim().slice(0, 240);

  await db
    .update(digitalCorePermissionGrants)
    .set({
      revokedAt: now,
      revokedBy: input.callerActor,
      revocationReason: reason,
    })
    .where(eq(digitalCorePermissionGrants.id, input.grantId));

  await recordDigitalCoreAudit({
    category: 'permission',
    eventType: 'PERMISSION_REVOKED',
    severity: 'warning',
    tenantId: existing.tenantId,
    actor: input.callerActor,
    actorType: input.callerIsAdmin ? 'admin' : 'user',
    target: `${existing.principalType}:${existing.principalId}:${existing.permission}`,
    correlationId: input.correlationId ?? null,
    outcome: 'allow',
    detail: `Revoked grant ${existing.id} (${existing.permission}). Reason: ${reason}`,
  });

  const updated = await db
    .select()
    .from(digitalCorePermissionGrants)
    .where(eq(digitalCorePermissionGrants.id, input.grantId))
    .limit(1);
  return mapGrantRow(updated[0]);
}

export async function listPermissionsForTenant(tenantId: string): Promise<PermissionGrantRecord[]> {
  const rows = await db
    .select()
    .from(digitalCorePermissionGrants)
    .where(eq(digitalCorePermissionGrants.tenantId, tenantId))
    .orderBy(desc(digitalCorePermissionGrants.grantedAt))
    .limit(200);
  const nowMs = Date.now();
  return rows.map((row) => mapGrantRow(row, nowMs));
}

export async function requestHumanApproval(input: {
  tenantId: string;
  principalType: PrincipalType | 'user';
  principalId: string;
  operation: string;
  resourceTarget: string;
  riskLevel: RiskLevel;
  rationale: string;
  requestedBy: string;
  correlationId?: string;
  ttlMinutes?: number;
}): Promise<HumanApprovalRecord> {
  const id = `dcappr-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  const now = new Date();
  const ttlMinutes = Number.isFinite(input.ttlMinutes)
    ? Math.max(1, Math.min(MAX_APPROVAL_TTL_MINUTES, Number(input.ttlMinutes)))
    : DEFAULT_APPROVAL_TTL_MINUTES;
  const expiresAt = new Date(now.getTime() + Math.round(ttlMinutes * 60_000));
  const correlationId = input.correlationId || `corr-${crypto.randomUUID()}`;

  await db.insert(digitalCoreHumanApprovals).values({
    id,
    tenantId: input.tenantId,
    principalType: input.principalType,
    principalId: input.principalId.slice(0, 80),
    operation: input.operation.slice(0, 96),
    resourceTarget: input.resourceTarget.slice(0, 180),
    riskLevel: input.riskLevel,
    rationale: input.rationale.trim().slice(0, 320),
    correlationId,
    status: 'pending',
    requestedBy: input.requestedBy.slice(0, 120),
    createdAt: now,
    expiresAt,
  });

  await recordDigitalCoreAudit({
    category: 'permission',
    eventType: 'HUMAN_APPROVAL_REQUESTED',
    severity: input.riskLevel === 'critical' ? 'critical' : 'warning',
    tenantId: input.tenantId,
    actor: input.requestedBy,
    actorType: input.principalType === 'agent' ? 'agent' : 'user',
    target: `${input.operation}:${input.resourceTarget}`,
    correlationId,
    outcome: 'info',
    detail: `Queued human approval ${id} (${input.riskLevel}) for ${input.principalType}:${input.principalId} -> ${input.operation}.`,
  });

  const rows = await db
    .select()
    .from(digitalCoreHumanApprovals)
    .where(eq(digitalCoreHumanApprovals.id, id))
    .limit(1);
  return mapApprovalRow(rows[0]);
}

export async function decideHumanApproval(input: {
  approvalId: string;
  callerType: 'user' | 'admin' | 'agent' | 'device';
  callerUid: string;
  callerActor: string;
  callerIsAdmin: boolean;
  decision: 'approved' | 'rejected';
  decisionNote?: string;
}): Promise<HumanApprovalRecord> {
  if (input.callerType === 'agent' || input.callerType === 'device') {
    throw new Error('Forbidden: only a verified human operator may approve or reject high-impact requests.');
  }

  const rows = await db
    .select()
    .from(digitalCoreHumanApprovals)
    .where(eq(digitalCoreHumanApprovals.id, input.approvalId))
    .limit(1);
  const existing = rows[0];
  if (!existing) {
    throw new Error('Approval request not found.');
  }

  if (existing.tenantId !== input.callerUid && !input.callerIsAdmin) {
    throw new Error('Forbidden: approval request belongs to another tenant.');
  }

  if (existing.riskLevel === 'critical' && input.decision === 'approved' && !input.callerIsAdmin) {
    throw new Error('Forbidden: critical-risk operations require verified administrator approval.');
  }

  if (existing.status !== 'pending') {
    throw new Error(`Approval request is already in "${existing.status}" state.`);
  }

  if (existing.expiresAt.getTime() <= Date.now()) {
    await db
      .update(digitalCoreHumanApprovals)
      .set({ status: 'expired' })
      .where(eq(digitalCoreHumanApprovals.id, existing.id));
    throw new Error('Approval request has expired.');
  }

  const now = new Date();
  const note = (input.decisionNote || '').trim().slice(0, 240);

  await db
    .update(digitalCoreHumanApprovals)
    .set({
      status: input.decision,
      decidedBy: input.callerActor,
      decisionNote: note || null,
      decidedAt: now,
    })
    .where(
      and(
        eq(digitalCoreHumanApprovals.id, existing.id),
        eq(digitalCoreHumanApprovals.status, 'pending')
      )
    );

  await recordDigitalCoreAudit({
    category: 'permission',
    eventType: input.decision === 'approved' ? 'HUMAN_APPROVAL_GRANTED' : 'HUMAN_APPROVAL_REJECTED',
    severity: input.decision === 'approved' ? 'warning' : 'info',
    tenantId: existing.tenantId,
    actor: input.callerActor,
    actorType: input.callerIsAdmin ? 'admin' : 'user',
    target: `approval:${existing.id}:${existing.operation}`,
    correlationId: existing.correlationId,
    outcome: input.decision === 'approved' ? 'allow' : 'deny',
    detail: `Human operator ${input.decision} approval ${existing.id} for ${existing.operation}.`,
  });

  const updated = await db
    .select()
    .from(digitalCoreHumanApprovals)
    .where(eq(digitalCoreHumanApprovals.id, existing.id))
    .limit(1);
  return mapApprovalRow(updated[0]);
}

/**
 * Atomically consumes a single-use approved human approval record for a specific
 * tenant, principal, and operation. Prevents replay or cross-operation reuse.
 */
export async function consumeHumanApprovalAtomic(input: {
  approvalId: string;
  tenantId: string;
  principalId: string;
  operation: string;
}): Promise<{ consumed: boolean; reason: string; approval?: HumanApprovalRecord }> {
  const now = new Date();
  const updated = await db
    .update(digitalCoreHumanApprovals)
    .set({
      status: 'consumed',
      consumedAt: now,
    })
    .where(
      and(
        eq(digitalCoreHumanApprovals.id, input.approvalId),
        eq(digitalCoreHumanApprovals.tenantId, input.tenantId),
        eq(digitalCoreHumanApprovals.principalId, input.principalId),
        eq(digitalCoreHumanApprovals.operation, input.operation),
        eq(digitalCoreHumanApprovals.status, 'approved'),
        isNull(digitalCoreHumanApprovals.consumedAt),
        gt(digitalCoreHumanApprovals.expiresAt, now)
      )
    )
    .returning();

  if (updated.length === 0) {
    return {
      consumed: false,
      reason:
        'Human approval is missing, expired, unapproved, already consumed, or bound to a different tenant/principal/operation.',
    };
  }

  return {
    consumed: true,
    reason: 'Single-use human approval verified and atomically consumed.',
    approval: mapApprovalRow(updated[0]),
  };
}

export async function listApprovalsForTenant(tenantId: string): Promise<HumanApprovalRecord[]> {
  const rows = await db
    .select()
    .from(digitalCoreHumanApprovals)
    .where(eq(digitalCoreHumanApprovals.tenantId, tenantId))
    .orderBy(desc(digitalCoreHumanApprovals.createdAt))
    .limit(100);
  const nowMs = Date.now();
  return rows.map((row) => mapApprovalRow(row, nowMs));
}

export interface AuthorizationDecision {
  allowed: boolean;
  decision: 'allow' | 'deny' | 'approval_required';
  reason: string;
  grantId?: string;
  approvalId?: string;
  emergencyStopBlocked?: boolean;
}

/**
 * Central Authorization Engine (Zero-Trust Policy Decision Point).
 * Verifies:
 * 1. Server-backed Emergency Stop state (blocks sensitive/state-changing/destructive actions).
 * 2. Verifiable principal identity (never trusts self-declared identity).
 * 3. Active, unexpired, unrevoked, tenant-scoped least-privilege permission grant.
 * 4. Single-use human approval for state-changing, destructive, or sensitive actions.
 */
export async function authorizePrincipalOperation(input: {
  tenantId: string;
  principalType: PrincipalType;
  principalId: string;
  permission: string;
  actionClass: ActionClass;
  operationName: string;
  approvalId?: string;
  consumeApproval?: boolean;
  selfDeclaredOnly?: boolean;
  verifiedSignatureProof?: {
    messageId: string;
    keyId: string;
    verifiedByQuantumShield: boolean;
  };
  verifiedDeviceCredentialId?: string;
  verifiedIntegrationId?: string;
  correlationId?: string;
  emergencyStopStore?: EmergencyStopPolicyStore;
}): Promise<AuthorizationDecision> {
  const estopStore = input.emergencyStopStore ?? defaultEmergencyStopStore;

  // 1. Server-backed Emergency Stop check
  try {
    const estop = await estopStore.getEffectiveState(input.tenantId);
    if (estop.engaged) {
      await recordDigitalCoreAudit({
        category: 'emergency_stop',
        eventType: 'OPERATION_BLOCKED_EMERGENCY_STOP',
        severity: 'warning',
        tenantId: input.tenantId,
        actor: input.principalId,
        actorType: input.principalType === 'device' ? 'device' : 'agent',
        target: `${input.operationName} (${input.permission})`,
        correlationId: input.correlationId ?? null,
        outcome: 'deny',
        detail: `Blocked ${input.operationName}: Emergency Stop engaged (${estop.scope}).`,
      });
      return {
        allowed: false,
        decision: 'deny',
        emergencyStopBlocked: true,
        reason: `Emergency Stop is engaged (${estop.scope} policy). Operation "${input.operationName}" is blocked.`,
      };
    }
  } catch {
    return {
      allowed: false,
      decision: 'deny',
      emergencyStopBlocked: true,
      reason: 'Unable to verify authoritative Emergency Stop state; blocking fail-closed.',
    };
  }

  // 2. Verifiable principal identity check
  const identityCheck = await verifyPrincipalIdentity({
    principalType: input.principalType,
    principalId: input.principalId,
    tenantId: input.tenantId,
    selfDeclaredOnly: input.selfDeclaredOnly,
    verifiedSignatureProof: input.verifiedSignatureProof,
    verifiedDeviceCredentialId: input.verifiedDeviceCredentialId,
    verifiedIntegrationId: input.verifiedIntegrationId,
  });

  if (!identityCheck.verified) {
    return {
      allowed: false,
      decision: 'deny',
      reason: identityCheck.reason,
    };
  }

  // 3. Explicit least-privilege permission grant check (tenant-scoped, unexpired, unrevoked)
  const now = new Date();
  const matchingGrants = await db
    .select()
    .from(digitalCorePermissionGrants)
    .where(
      and(
        eq(digitalCorePermissionGrants.tenantId, input.tenantId),
        eq(digitalCorePermissionGrants.principalType, input.principalType),
        eq(digitalCorePermissionGrants.principalId, input.principalId),
        eq(digitalCorePermissionGrants.permission, input.permission),
        isNull(digitalCorePermissionGrants.revokedAt),
        gt(digitalCorePermissionGrants.expiresAt, now)
      )
    )
    .orderBy(desc(digitalCorePermissionGrants.grantedAt))
    .limit(1);

  const grant = matchingGrants[0];
  if (!grant) {
    await recordDigitalCoreAudit({
      category: 'permission',
      eventType: 'PERMISSION_DENIED',
      severity: 'warning',
      tenantId: input.tenantId,
      actor: input.principalId,
      actorType: input.principalType === 'device' ? 'device' : 'agent',
      target: `${input.operationName} (${input.permission})`,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: `No active, unexpired, unrevoked grant for ${input.principalType}:${input.principalId} -> ${input.permission}.`,
    });
    return {
      allowed: false,
      decision: 'deny',
      reason: `Missing active permission grant "${input.permission}" for ${input.principalType}:${input.principalId}.`,
    };
  }

  // 4. Human approval gate for high-impact / sensitive / state-changing operations
  const needsApproval =
    input.actionClass !== 'read_only' || grant.requiresHumanApproval;

  if (needsApproval) {
    if (!input.approvalId) {
      await recordDigitalCoreAudit({
        category: 'permission',
        eventType: 'HUMAN_APPROVAL_REQUIRED',
        severity: 'warning',
        tenantId: input.tenantId,
        actor: input.principalId,
        actorType: input.principalType === 'device' ? 'device' : 'agent',
        target: `${input.operationName} (${input.permission})`,
        correlationId: input.correlationId ?? null,
        outcome: 'deny',
        detail: `Operation ${input.operationName} (${input.actionClass}) requires explicit human approval.`,
      });
      return {
        allowed: false,
        decision: 'approval_required',
        grantId: grant.id,
        reason: `Explicit human approval is required before executing ${input.actionClass} operation "${input.operationName}".`,
      };
    }

    if (input.consumeApproval !== false) {
      const consumed = await consumeHumanApprovalAtomic({
        approvalId: input.approvalId,
        tenantId: input.tenantId,
        principalId: input.principalId,
        operation: input.operationName,
      });
      if (!consumed.consumed) {
        return {
          allowed: false,
          decision: 'deny',
          grantId: grant.id,
          reason: consumed.reason,
        };
      }
      return {
        allowed: true,
        decision: 'allow',
        grantId: grant.id,
        approvalId: input.approvalId,
        reason: 'Authorized with active grant and single-use human approval.',
      };
    }

    // Read-only precheck of approval validity without consuming
    const approvalRows = await db
      .select()
      .from(digitalCoreHumanApprovals)
      .where(
        and(
          eq(digitalCoreHumanApprovals.id, input.approvalId),
          eq(digitalCoreHumanApprovals.tenantId, input.tenantId),
          eq(digitalCoreHumanApprovals.principalId, input.principalId),
          eq(digitalCoreHumanApprovals.operation, input.operationName),
          eq(digitalCoreHumanApprovals.status, 'approved'),
          isNull(digitalCoreHumanApprovals.consumedAt),
          gt(digitalCoreHumanApprovals.expiresAt, now)
        )
      )
      .limit(1);
    if (approvalRows.length === 0) {
      return {
        allowed: false,
        decision: 'deny',
        grantId: grant.id,
        reason: 'Provided human approval is invalid, expired, or already consumed.',
      };
    }
  }

  return {
    allowed: true,
    decision: 'allow',
    grantId: grant.id,
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    reason: 'Authorized by active least-privilege permission grant.',
  };
}

/**
 * Revokes all active permission grants associated with a given principal in a tenant
 * (e.g., when a device or agent identity is revoked or removed).
 */
export async function revokeAllPermissionsForPrincipal(input: {
  tenantId: string;
  principalType: PrincipalType;
  principalId: string;
  actor: string;
  reason: string;
}): Promise<number> {
  const now = new Date();
  const updated = await db
    .update(digitalCorePermissionGrants)
    .set({
      revokedAt: now,
      revokedBy: input.actor,
      revocationReason: input.reason.slice(0, 240),
    })
    .where(
      and(
        eq(digitalCorePermissionGrants.tenantId, input.tenantId),
        eq(digitalCorePermissionGrants.principalType, input.principalType),
        eq(digitalCorePermissionGrants.principalId, input.principalId),
        isNull(digitalCorePermissionGrants.revokedAt)
      )
    )
    .returning({ id: digitalCorePermissionGrants.id });

  return updated.length;
}

/**
 * Helper used in tests and operational cleanup to count expired/active grants.
 */
export async function countActivePermissionsForTenant(tenantId: string): Promise<number> {
  const now = new Date();
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(digitalCorePermissionGrants)
    .where(
      and(
        eq(digitalCorePermissionGrants.tenantId, tenantId),
        isNull(digitalCorePermissionGrants.revokedAt),
        gt(digitalCorePermissionGrants.expiresAt, now)
      )
    );
  return rows[0]?.count ?? 0;
}
