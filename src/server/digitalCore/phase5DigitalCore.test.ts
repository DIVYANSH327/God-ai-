import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Response } from 'express';
import { eq } from 'drizzle-orm';

import { db } from '../../db/index.ts';
import {
  digitalCoreDeviceEnrollmentTokens,
  digitalCoreDevices,
  digitalCoreHumanApprovals,
  digitalCorePermissionGrants,
  digitalCoreToolExecutions,
  godSecurityPolicies,
} from '../../db/schema.ts';
import {
  PostgresEmergencyStopPolicyStore,
  buildUserPolicyScopeKey,
} from '../../db/securityPolicyRepository.ts';
import {
  createAuthMiddlewares,
  type AuthenticatedRequest,
  type AuthMiddleware,
} from '../authMiddleware.ts';
import { createEmergencyStopRouter } from '../emergencyStopRoutes.ts';
import {
  abortActiveMissionsForEmergencyStop,
  runGodCommanderMission,
} from '../multiAgentOrchestrator.ts';
import { getQuantumShield, initializeQuantumShieldAsync } from '../quantumShieldCrypto.ts';
import {
  claimTaskExecutionSlot,
  clearTaskSlotsForTests,
  createCorrelationId,
  executeWithTimeoutAndRetry,
  markTaskSlotCompleted,
  signAndVerifyAgentEnvelope,
  validateAgentMessageEnvelope,
} from './agentCommunicationBus.ts';
import {
  computeAuditEntryHash,
  listDigitalCoreAuditEvents,
  recordDigitalCoreAudit,
  scrubAuditObject,
  scrubAuditText,
  verifyDigitalCoreAuditChain,
} from './auditLedger.ts';
import {
  createDeviceEnrollmentToken,
  listDevicesForTenant,
  redeemDeviceEnrollmentToken,
  removeDevice,
  revokeDevice,
  verifyDeviceCredentialAndTouch,
} from './deviceRegistry.ts';
import { createDigitalCoreRouter } from './digitalCoreRoutes.ts';
import {
  authorizePrincipalOperation,
  decideHumanApproval,
  grantPermission,
  listPermissionsForTenant,
  requestHumanApproval,
  revokePermission,
  verifyPrincipalIdentity,
} from './identityPermissionCore.ts';
import {
  evaluateExternalEgressPolicy,
  getPrivacyAndDataBoundaryPolicy,
} from './privacyBoundary.ts';
import {
  assertSafeConfinedPath,
  executeControlledTool,
  listToolExecutionsForTenant,
  validatePublicNetworkTarget,
  type ToolDefinition,
} from './toolExecutionGateway.ts';
import type { AgentMessageEnvelope } from './types.ts';

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  try {
    const addr = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function makeFakeAuth(user: {
  uid: string;
  email: string;
  isAdmin?: boolean;
}): AuthMiddleware {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    req.authUser = {
      uid: user.uid,
      email: user.email,
      isAdmin: Boolean(user.isAdmin),
      emailVerified: true,
    };
    next();
  };
}

function makeDynamicRoleAuth(usersByToken: Record<string, { uid: string; email: string; isAdmin: boolean }>) {
  return createAuthMiddlewares({
    verifyIdToken: async (token: string) => {
      const entry = usersByToken[token];
      if (!entry) throw new Error('Invalid token');
      return {
        uid: entry.uid,
        email: entry.email,
        email_verified: true,
        admin: entry.isAdmin,
      };
    },
  });
}

async function cleanupTenantData(tenantId: string): Promise<void> {
  await db.delete(digitalCoreToolExecutions).where(eq(digitalCoreToolExecutions.tenantId, tenantId));
  await db.delete(digitalCoreHumanApprovals).where(eq(digitalCoreHumanApprovals.tenantId, tenantId));
  await db.delete(digitalCorePermissionGrants).where(eq(digitalCorePermissionGrants.tenantId, tenantId));
  await db.delete(digitalCoreDevices).where(eq(digitalCoreDevices.tenantId, tenantId));
  await db
    .delete(digitalCoreDeviceEnrollmentTokens)
    .where(eq(digitalCoreDeviceEnrollmentTokens.tenantId, tenantId));
  await db
    .delete(godSecurityPolicies)
    .where(eq(godSecurityPolicies.scopeKey, buildUserPolicyScopeKey(tenantId)));
}

// ============================================================================
// 1. Identity & Permission Core — Zero-Trust, Least-Privilege, Escalation & Tenant Isolation
// ============================================================================
test('Phase 5 [1]: Identity & Permission Core blocks self-declared identity, privilege escalation, expired/revoked grants, and cross-tenant access', async () => {
  await initializeQuantumShieldAsync();
  const tenantA = `p5-perm-a-${crypto.randomUUID().slice(0, 8)}`;
  const tenantB = `p5-perm-b-${crypto.randomUUID().slice(0, 8)}`;

  try {
    // Self-declared agent identity MUST be rejected
    const selfDeclared = await verifyPrincipalIdentity({
      principalType: 'agent',
      principalId: 'research_agent',
      tenantId: tenantA,
      selfDeclaredOnly: true,
    });
    assert.equal(selfDeclared.verified, false);
    assert.match(selfDeclared.reason, /Self-declared identity/i);

    // Unregistered agent identity MUST be rejected
    const unknownAgent = await verifyPrincipalIdentity({
      principalType: 'agent',
      principalId: 'rogue_unregistered_agent',
      tenantId: tenantA,
    });
    assert.equal(unknownAgent.verified, false);

    // Registered ML-DSA-65 native agent MUST verify
    const verifiedNative = await verifyPrincipalIdentity({
      principalType: 'agent',
      principalId: 'research_agent',
      tenantId: tenantA,
    });
    assert.equal(verifiedNative.verified, true);
    assert.ok(verifiedNative.keyId);

    // Privilege escalation: agent attempting to grant permissions MUST be blocked
    await assert.rejects(
      async () =>
        grantPermission({
          callerType: 'agent',
          callerUid: tenantA,
          callerActor: 'research_agent',
          callerIsAdmin: false,
          tenantId: tenantA,
          principalType: 'agent',
          principalId: 'research_agent',
          permission: 'tool:device_registry:read',
          actionClass: 'read_only',
        }),
      /Forbidden: agents and devices cannot grant permissions/i
    );

    // Wildcard / shell / hardware-actuation permissions MUST be rejected
    for (const badPerm of ['*', 'shell:exec', 'hardware:actuate', 'personal_files:auto', 'unknown:perm']) {
      await assert.rejects(
        async () =>
          grantPermission({
            callerType: 'admin',
            callerUid: tenantA,
            callerActor: 'admin@test',
            callerIsAdmin: true,
            tenantId: tenantA,
            principalType: 'agent',
            principalId: 'research_agent',
            permission: badPerm,
            actionClass: 'read_only',
          }),
        /prohibited|Unknown permission/i
      );
    }

    // Cross-tenant grant by non-admin MUST be rejected
    await assert.rejects(
      async () =>
        grantPermission({
          callerType: 'user',
          callerUid: tenantB,
          callerActor: 'user-b@test',
          callerIsAdmin: false,
          tenantId: tenantA,
          principalType: 'agent',
          principalId: 'research_agent',
          permission: 'tool:device_registry:read',
          actionClass: 'read_only',
        }),
      /Forbidden: cannot grant permissions for another tenant/i
    );

    // Non-admin cannot grant destructive permission
    await assert.rejects(
      async () =>
        grantPermission({
          callerType: 'user',
          callerUid: tenantA,
          callerActor: 'user-a@test',
          callerIsAdmin: false,
          tenantId: tenantA,
          principalType: 'agent',
          principalId: 'security_agent',
          permission: 'tool:device_registry:revoke',
          actionClass: 'destructive',
        }),
      /Forbidden: only verified administrators may grant destructive/i
    );

    // Valid grant -> authorize succeeds -> cross-tenant revoke denied -> owner revoke -> authorize denied
    const grant = await grantPermission({
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'user-a@test',
      callerIsAdmin: false,
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      ttlHours: 1,
    });
    assert.equal(grant.isActive, true);

    const allowCheck = await authorizePrincipalOperation({
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      operationName: 'device_registry_read',
    });
    assert.equal(allowCheck.allowed, true);

    // Cross-tenant authorization MUST fail (grant belongs to tenantA, not tenantB)
    const crossTenantAuthz = await authorizePrincipalOperation({
      tenantId: tenantB,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      operationName: 'device_registry_read',
    });
    assert.equal(crossTenantAuthz.allowed, false);

    // Cross-tenant revoke MUST fail
    await assert.rejects(
      async () =>
        revokePermission({
          grantId: grant.id,
          callerUid: tenantB,
          callerActor: 'user-b@test',
          callerIsAdmin: false,
        }),
      /Forbidden: permission grant belongs to another tenant/i
    );

    // Owner revokes grant -> authorization immediately denied
    const revoked = await revokePermission({
      grantId: grant.id,
      callerUid: tenantA,
      callerActor: 'user-a@test',
      callerIsAdmin: false,
      reason: 'Rotation drill',
    });
    assert.equal(revoked.isActive, false);
    assert.ok(revoked.revokedAt);

    const postRevokeCheck = await authorizePrincipalOperation({
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      operationName: 'device_registry_read',
    });
    assert.equal(postRevokeCheck.allowed, false);

    // Expired grant MUST be denied
    const expGrant = await grantPermission({
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'user-a@test',
      callerIsAdmin: false,
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      ttlHours: 1,
    });
    await db
      .update(digitalCorePermissionGrants)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(digitalCorePermissionGrants.id, expGrant.id));

    const expiredCheck = await authorizePrincipalOperation({
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'research_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
      operationName: 'device_registry_read',
    });
    assert.equal(expiredCheck.allowed, false);
  } finally {
    await cleanupTenantData(tenantA);
    await cleanupTenantData(tenantB);
  }
});

// ============================================================================
// 2. Authorized Device Registry — Atomic Enrollment, Credential Expiry/Revocation & Tenant Isolation
// ============================================================================
test('Phase 5 [2]: Authorized Device Registry enforces explicit enrollment, atomic token redemption, credential validation, and cascade revocation', async () => {
  const tenantA = `p5-dev-a-${crypto.randomUUID().slice(0, 8)}`;
  const tenantB = `p5-dev-b-${crypto.randomUUID().slice(0, 8)}`;

  try {
    // Reject prohibited automatic personal-device access / hardware actuation capabilities
    await assert.rejects(
      async () =>
        createDeviceEnrollmentToken({
          tenantId: tenantA,
          authorizedBy: 'owner-a@test',
          isAdmin: false,
          displayName: 'Personal Laptop',
          deviceType: 'personal_computer',
          capabilities: ['auto_file_access'],
        }),
      /prohibited in Phase 5/i
    );
    await assert.rejects(
      async () =>
        createDeviceEnrollmentToken({
          tenantId: tenantA,
          authorizedBy: 'owner-a@test',
          isAdmin: false,
          displayName: 'Warehouse Arm',
          deviceType: 'robotics_hardware',
          capabilities: ['physical_actuate'],
        }),
      /prohibited in Phase 5/i
    );

    // Reject non-least-privilege device permission scope
    await assert.rejects(
      async () =>
        createDeviceEnrollmentToken({
          tenantId: tenantA,
          authorizedBy: 'owner-a@test',
          isAdmin: false,
          displayName: 'Pi Edge',
          deviceType: 'raspberry_pi',
          permissionScope: ['tool:device_registry:revoke'],
        }),
      /not allowed/i
    );

    // Issue single-use token for ESP32 sensor node and race 6 concurrent redemptions
    const issued = await createDeviceEnrollmentToken({
      tenantId: tenantA,
      authorizedBy: 'owner-a@test',
      isAdmin: false,
      displayName: 'ESP32 Warehouse Telemetry',
      deviceType: 'esp32',
      capabilities: ['telemetry_heartbeat', 'temp_sensor_read'],
      permissionScope: ['device:heartbeat:send', 'device:telemetry:submit'],
      ttlMinutes: 15,
    });
    assert.match(issued.plainEnrollmentToken, /^god_enr_/);

    const raceResults = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        redeemDeviceEnrollmentToken({
          enrollmentToken: issued.plainEnrollmentToken,
          metadata: { firmware: `1.0.${i}`, apiKey: 'AIzaSyFakeSecretShouldBeScrubbed123456' },
        })
      )
    );
    const winners = raceResults.filter((r): r is NonNullable<typeof r> => r !== null);
    assert.equal(winners.length, 1, 'Exactly one concurrent device enrollment must succeed');

    const { device, plainDeviceCredential } = winners[0];
    assert.equal(device.tenantId, tenantA);
    assert.equal(device.deviceType, 'esp32');
    assert.equal(device.registrationStatus, 'active');
    assert.equal(device.metadata.apiKey, '[REDACTED]');

    // Device credential verification succeeds with real credential and fails with wrong credential
    const validTouch = await verifyDeviceCredentialAndTouch({
      deviceId: device.id,
      plainCredential: plainDeviceCredential,
    });
    assert.equal(validTouch.verified, true);
    assert.equal(validTouch.device?.connectionStatus, 'online');

    const wrongTouch = await verifyDeviceCredentialAndTouch({
      deviceId: device.id,
      plainCredential: 'god_dev_wrong_credential_0000000000',
    });
    assert.equal(wrongTouch.verified, false);

    // Grant device a permission so we can verify cascade revocation
    await grantPermission({
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'owner-a@test',
      callerIsAdmin: false,
      tenantId: tenantA,
      principalType: 'device',
      principalId: device.id,
      permission: 'device:telemetry:submit',
      actionClass: 'read_only',
    });

    // Cross-tenant revoke and delete MUST be rejected
    await assert.rejects(
      async () =>
        revokeDevice({
          deviceId: device.id,
          callerUid: tenantB,
          callerActor: 'attacker-b@test',
          callerIsAdmin: false,
        }),
      /Forbidden: device belongs to another tenant/i
    );
    await assert.rejects(
      async () =>
        removeDevice({
          deviceId: device.id,
          callerUid: tenantB,
          callerActor: 'attacker-b@test',
          callerIsAdmin: false,
        }),
      /Forbidden: device belongs to another tenant/i
    );

    // Expired device credential MUST fail verification
    await db
      .update(digitalCoreDevices)
      .set({ credentialExpiresAt: new Date(Date.now() - 10_000) })
      .where(eq(digitalCoreDevices.id, device.id));
    const expiredTouch = await verifyDeviceCredentialAndTouch({
      deviceId: device.id,
      plainCredential: plainDeviceCredential,
    });
    assert.equal(expiredTouch.verified, false);
    assert.match(expiredTouch.reason, /expired/i);

    // Restore expiry and revoke device -> credential rejected AND device permissions cascade-revoked
    await db
      .update(digitalCoreDevices)
      .set({ credentialExpiresAt: new Date(Date.now() + 3600_000) })
      .where(eq(digitalCoreDevices.id, device.id));

    const revoked = await revokeDevice({
      deviceId: device.id,
      callerUid: tenantA,
      callerActor: 'owner-a@test',
      callerIsAdmin: false,
      reason: 'Decommissioned unit',
    });
    assert.equal(revoked.registrationStatus, 'revoked');

    const revokedTouch = await verifyDeviceCredentialAndTouch({
      deviceId: device.id,
      plainCredential: plainDeviceCredential,
    });
    assert.equal(revokedTouch.verified, false);

    const grantsAfterRevoke = await listPermissionsForTenant(tenantA);
    assert.equal(
      grantsAfterRevoke.filter((g) => g.principalId === device.id && g.isActive).length,
      0
    );

    // Owner removal removes device from registry
    const removed = await removeDevice({
      deviceId: device.id,
      callerUid: tenantA,
      callerActor: 'owner-a@test',
      callerIsAdmin: false,
    });
    assert.equal(removed.removed, true);
    assert.equal((await listDevicesForTenant(tenantA)).length, 0);
  } finally {
    await cleanupTenantData(tenantA);
    await cleanupTenantData(tenantB);
  }
});

// ============================================================================
// 3. Controlled Tool Execution Gateway — Shell Block, Confinement, Human Approval, Timeouts & Resource Caps
// ============================================================================
test('Phase 5 [3]: Controlled Tool Gateway blocks shell execution, enforces schemas/confinement/approvals/timeouts/output caps', async () => {
  await initializeQuantumShieldAsync();
  const tenantA = `p5-tool-a-${crypto.randomUUID().slice(0, 8)}`;

  try {
    // Path confinement and SSRF network target validation
    assert.throws(
      () => assertSafeConfinedPath('/tmp/godx-sandbox', '../../etc/passwd'),
      /confinement violation/i
    );
    assert.throws(
      () => assertSafeConfinedPath('/tmp/godx-sandbox', '/etc/shadow'),
      /confinement violation/i
    );
    assert.ok(assertSafeConfinedPath('/tmp/godx-sandbox', 'reports/run1.json').endsWith('reports/run1.json'));

    assert.equal(validatePublicNetworkTarget('http://127.0.0.1:8080').valid, false);
    assert.equal(validatePublicNetworkTarget('http://169.254.169.254/latest/meta-data').valid, false);
    assert.equal(validatePublicNetworkTarget('example.com; rm -rf /').valid, false);
    assert.equal(validatePublicNetworkTarget('https://example.com').valid, true);

    // Arbitrary shell/command tools MUST be permanently denied
    const shellAttempt = await executeControlledTool({
      toolId: 'bash',
      input: { command: 'id' },
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: true,
    });
    assert.equal(shellAttempt.ok, false);
    assert.equal(shellAttempt.status, 'denied');
    assert.match(shellAttempt.reason, /permanently prohibited/i);

    // Strict input schema rejects unknown keys before execution
    const badSchemaAttempt = await executeControlledTool({
      toolId: 'device_registry_read',
      input: { unexpectedKey: true },
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
    });
    assert.equal(badSchemaAttempt.ok, false);
    assert.match(badSchemaAttempt.reason, /schema validation failed/i);

    // Without permission grant, read-only tool is denied
    const noGrantAttempt = await executeControlledTool({
      toolId: 'device_registry_read',
      input: {},
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
    });
    assert.equal(noGrantAttempt.ok, false);
    assert.equal(noGrantAttempt.permissionDecision, 'deny');

    // Grant read-only permission -> tool succeeds
    await grantPermission({
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'user@test',
      callerIsAdmin: false,
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'security_agent',
      permission: 'tool:device_registry:read',
      actionClass: 'read_only',
    });

    const readOk = await executeControlledTool({
      toolId: 'device_registry_read',
      input: {},
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
    });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.status, 'succeeded');

    // Sensitive action (`sensitive_audit_export`) requires explicit human approval, succeeds once, and rejects replay
    await grantPermission({
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'user@test',
      callerIsAdmin: false,
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'security_agent',
      permission: 'tool:sensitive_audit:export',
      actionClass: 'sensitive',
    });

    const needsApproval = await executeControlledTool({
      toolId: 'sensitive_audit_export',
      input: { limit: 5 },
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
    });
    assert.equal(needsApproval.ok, false);
    assert.equal(needsApproval.permissionDecision, 'approval_required');

    // Queue approval -> non-human agent CANNOT approve -> human approves -> succeeds once -> replay fails
    const approvalReq = await requestHumanApproval({
      tenantId: tenantA,
      principalType: 'agent',
      principalId: 'security_agent',
      operation: 'sensitive_audit_export',
      resourceTarget: 'dc_audit_events:export',
      riskLevel: 'high',
      rationale: 'Phase 5 verification export',
      requestedBy: 'security_agent',
    });

    await assert.rejects(
      async () =>
        decideHumanApproval({
          approvalId: approvalReq.id,
          callerType: 'agent',
          callerUid: tenantA,
          callerActor: 'security_agent',
          callerIsAdmin: false,
          decision: 'approved',
        }),
      /only a verified human operator/i
    );

    const approved = await decideHumanApproval({
      approvalId: approvalReq.id,
      callerType: 'user',
      callerUid: tenantA,
      callerActor: 'user@test',
      callerIsAdmin: false,
      decision: 'approved',
      decisionNote: 'Verified audit review',
    });
    assert.equal(approved.status, 'approved');

    const exportOk = await executeControlledTool({
      toolId: 'sensitive_audit_export',
      input: { limit: 5 },
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
      approvalId: approvalReq.id,
    });
    assert.equal(exportOk.ok, true);

    // Replaying the exact same single-use approval MUST fail
    const exportReplay = await executeControlledTool({
      toolId: 'sensitive_audit_export',
      input: { limit: 5 },
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
      approvalId: approvalReq.id,
    });
    assert.equal(exportReplay.ok, false);
    assert.equal(exportReplay.status, 'denied');

    // Tool timeout & output byte resource cap enforcement
    const slowTool: ToolDefinition = {
      id: 'test_slow_tool',
      description: 'Test timeout enforcement',
      actionClass: 'read_only',
      requiredPermission: 'tool:device_registry:read',
      requiresHumanApproval: false,
      defaultTimeoutMs: 500,
      maxOutputBytes: 1024,
      dataClassification: 'operational_telemetry',
      validateInput: () => ({ valid: true, sanitized: {} }),
      execute: async (_in, ctx) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ ok: true }), 400);
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('aborted'));
          });
        }),
    };

    const timedOut = await executeControlledTool({
      toolId: 'test_slow_tool',
      input: {},
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
      timeoutMsOverride: 60,
      customToolOverrides: { test_slow_tool: slowTool },
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'timed_out');

    const bigOutputTool: ToolDefinition = {
      ...slowTool,
      id: 'test_big_output_tool',
      maxOutputBytes: 128,
      execute: async () => ({ blob: 'X'.repeat(512) }),
    };

    const capExceeded = await executeControlledTool({
      toolId: 'test_big_output_tool',
      input: {},
      tenantId: tenantA,
      principalType: 'agent',
      requestingAgentId: 'security_agent',
      callerActor: 'user@test',
      callerIsAdmin: false,
      customToolOverrides: { test_big_output_tool: bigOutputTool },
    });
    assert.equal(capExceeded.ok, false);
    assert.equal(capExceeded.status, 'failed');
    assert.match(capExceeded.reason, /TOOL_RESOURCE_LIMIT/i);

    const history = await listToolExecutionsForTenant(tenantA, 20);
    assert.ok(history.length >= 6);
  } finally {
    await cleanupTenantData(tenantA);
  }
});

// ============================================================================
// 4. Agent Communication Control Plane — Validation, Escalation Block, Duplicate Prevention, Timeout/Retry
// ============================================================================
test('Phase 5 [4]: Agent Communication Bus rejects malformed/expired/escalating envelopes, blocks duplicate tasks, and isolates timeouts', async () => {
  await initializeQuantumShieldAsync();
  clearTaskSlotsForTests();

  const tenantA = `p5-bus-a-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const baseEnvelope: AgentMessageEnvelope = {
    messageId: `msg-${crypto.randomUUID().slice(0, 8)}`,
    correlationId: createCorrelationId('test'),
    missionId: 'mission-p5-bus',
    taskId: 'task-1',
    tenantId: tenantA,
    senderAgentId: 'god_commander',
    recipientAgentId: 'research_agent',
    messageType: 'task_dispatch',
    payload: { objective: 'Verify public advisories' },
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };

  // Valid envelope passes schema & ML-DSA-65 signing/verification
  assert.equal(validateAgentMessageEnvelope(baseEnvelope).valid, true);
  const signedOk = await signAndVerifyAgentEnvelope(baseEnvelope);
  assert.equal(signedOk.verified, true);
  assert.ok(signedOk.keyId);

  // Malformed envelope (missing required fields) rejected
  assert.equal(validateAgentMessageEnvelope({ messageId: 'm1' }).valid, false);

  // Expired envelope rejected
  const expiredRes = validateAgentMessageEnvelope({
    ...baseEnvelope,
    issuedAt: new Date(now - 120_000).toISOString(),
    expiresAt: new Date(now - 60_000).toISOString(),
  });
  assert.equal(expiredRes.valid, false);

  // Self-escalation payload rejected
  const escalateRes = validateAgentMessageEnvelope({
    ...baseEnvelope,
    payload: { nested: { grantPermission: 'admin:all' } },
  });
  assert.equal(escalateRes.valid, false);
  assert.match(escalateRes.reason || '', /privilege-escalation/i);

  // Unregistered/spoofed agent identity rejected by ML-DSA-65 verifier
  const spoofedVerify = await signAndVerifyAgentEnvelope({
    ...baseEnvelope,
    senderAgentId: 'fake_spoofed_agent',
  });
  assert.equal(spoofedVerify.verified, false);

  // Duplicate task prevention
  const firstClaim = claimTaskExecutionSlot({
    tenantId: tenantA,
    missionId: 'mission-dup',
    taskId: 'task-dup-1',
    agentId: 'research_agent',
    objective: 'Check CVE-2026-0001',
    correlationId: baseEnvelope.correlationId,
  });
  assert.equal(firstClaim.accepted, true);
  const dupClaim = claimTaskExecutionSlot({
    tenantId: tenantA,
    missionId: 'mission-dup',
    taskId: 'task-dup-1',
    agentId: 'research_agent',
    objective: 'Check CVE-2026-0001',
    correlationId: baseEnvelope.correlationId,
  });
  assert.equal(dupClaim.accepted, false);
  assert.equal(dupClaim.duplicate, true);
  markTaskSlotCompleted(firstClaim.fingerprint);

  // Timeout + retry + failure isolation
  let attemptsSeen = 0;
  const retryResult = await executeWithTimeoutAndRetry({
    operationName: 'transient_test_op',
    timeoutMs: 300,
    maxRetries: 2,
    retryDelayMs: 15,
    fn: async (attempt) => {
      attemptsSeen = attempt;
      if (attempt === 1) throw new Error('Transient network reset');
      return 'recovered';
    },
  });
  assert.equal(retryResult.ok, true);
  if (retryResult.ok) assert.equal(retryResult.value, 'recovered');
  assert.equal(attemptsSeen, 2);

  const timeoutResult = await executeWithTimeoutAndRetry({
    operationName: 'hanging_test_op',
    timeoutMs: 60,
    maxRetries: 0,
    fn: async () => new Promise((resolve) => setTimeout(() => resolve('late'), 300)),
  });
  assert.equal(timeoutResult.ok, false);
  if (!timeoutResult.ok) assert.equal(timeoutResult.timedOut, true);
});

// ============================================================================
// 5. Privacy Boundaries, Secret Scrubbing & Tamper-Evident Audit Hash Chain
// ============================================================================
test('Phase 5 [5]: Privacy policy blocks restricted/unconsented egress and audit ledger scrubs secrets and verifies hash chain', async () => {
  const tenantA = `p5-priv-a-${crypto.randomUUID().slice(0, 8)}`;

  const policy = getPrivacyAndDataBoundaryPolicy();
  assert.equal(policy.personalDeviceDataPolicy.automaticAccessPermitted, false);
  assert.equal(policy.personalDeviceDataPolicy.hardwareActuationPermittedInPhase5, false);

  // Restricted secrets MUST NEVER be transmitted externally
  const secretEgress = await evaluateExternalEgressPolicy({
    tenantId: tenantA,
    actor: 'research_agent',
    destinationService: 'gemini_api',
    classification: 'restricted_secret',
    explicitUserAuthorization: true,
    externalServiceConfigured: true,
  });
  assert.equal(secretEgress.allowed, false);

  // Unconfigured external service MUST be blocked
  const unconfiguredEgress = await evaluateExternalEgressPolicy({
    tenantId: tenantA,
    actor: 'research_agent',
    destinationService: 'gemini_api',
    classification: 'public_reference',
    explicitUserAuthorization: true,
    externalServiceConfigured: false,
  });
  assert.equal(unconfiguredEgress.allowed, false);

  // Personal device private data without explicit user authorization MUST be blocked
  const personalBlocked = await evaluateExternalEgressPolicy({
    tenantId: tenantA,
    actor: 'research_agent',
    destinationService: 'gemini_api',
    classification: 'personal_device_private',
    explicitUserAuthorization: false,
    externalServiceConfigured: true,
  });
  assert.equal(personalBlocked.allowed, false);

  // Secret scrubbing on audit text and nested objects
  const scrubbedText = scrubAuditText(
    'Bearer eyJhbGciOiJSUzI1NiJ9.secret.sig api_key=AIzaSy12345678901234567890 password=SuperSecret99!'
  );
  assert.doesNotMatch(scrubbedText, /eyJhbGciOiJSUzI1NiJ9/);
  assert.doesNotMatch(scrubbedText, /AIzaSy12345678901234567890/);
  assert.doesNotMatch(scrubbedText, /SuperSecret99/);

  const scrubbedObj = scrubAuditObject({
    safeField: 'ok',
    password: 'hidden',
    nested: { apiToken: 'sk-1234567890abcdef123456' },
  });
  assert.equal(scrubbedObj.safeField, 'ok');
  assert.equal(scrubbedObj.password, '[REDACTED]');
  assert.equal((scrubbedObj.nested as Record<string, unknown>).apiToken, '[REDACTED]');

  // Append-only audit write & live SHA-256 hash chain verification
  const corrId = createCorrelationId('audit');
  const rec = await recordDigitalCoreAudit({
    category: 'sensitive_data',
    eventType: 'SENSITIVE_DATA_ACCESS',
    severity: 'info',
    tenantId: tenantA,
    actor: 'operator@test',
    actorType: 'user',
    target: 'workspace:audit-check',
    correlationId: corrId,
    outcome: 'allow',
    detail: 'Verified audit write with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.123456 scrubbed.',
  });
  assert.doesNotMatch(rec.detail, /eyJhbGciOiJIUzI1NiJ9/);

  // Tamper detection mathematical proof: changing any field alters entryHash
  const recomputed = computeAuditEntryHash({
    id: rec.id,
    timestampIso: rec.timestamp,
    category: rec.category,
    eventType: rec.eventType,
    severity: rec.severity,
    tenantId: rec.tenantId,
    actor: rec.actor,
    actorType: rec.actorType,
    target: rec.target,
    correlationId: rec.correlationId,
    outcome: rec.outcome,
    detail: rec.detail,
    prevHash: rec.prevHash,
  });
  assert.equal(recomputed, rec.entryHash);

  const tampered = computeAuditEntryHash({
    id: rec.id,
    timestampIso: rec.timestamp,
    category: rec.category,
    eventType: rec.eventType,
    severity: rec.severity,
    tenantId: rec.tenantId,
    actor: rec.actor,
    actorType: rec.actorType,
    target: rec.target,
    correlationId: rec.correlationId,
    outcome: 'deny', // tampered field
    detail: rec.detail,
    prevHash: rec.prevHash,
  });
  assert.notEqual(tampered, rec.entryHash);

  const liveChain = await verifyDigitalCoreAuditChain(1000);
  assert.equal(liveChain.valid, true, `Audit chain verification failed: ${liveChain.reason}`);
  assert.ok(liveChain.checkedCount >= 1);
});

// ============================================================================
// 6. Emergency Stop Phase 5 Controls — Safe Shutdown of Active Missions, Persistence Across Restarts, Admin-Only Reset
// ============================================================================
test('Phase 5 [6]: Emergency Stop cancels active missions, blocks Digital Core, survives restart, and enforces admin-only reset', async () => {
  await initializeQuantumShieldAsync();
  clearTaskSlotsForTests();

  const tenantA = `p5-estop-a-${crypto.randomUUID().slice(0, 8)}`;
  const adminUid = `p5-admin-${crypto.randomUUID().slice(0, 8)}`;
  const store1 = new PostgresEmergencyStopPolicyStore();
  const { requireVerifiedFirebaseUser, requireVerifiedAdmin } = makeDynamicRoleAuth({
    'tok-user': { uid: tenantA, email: `${tenantA}@test`, isAdmin: false },
    'tok-admin': { uid: adminUid, email: `${adminUid}@test`, isAdmin: true },
  });

  const app1 = express();
  app1.use(express.json());
  app1.use(
    '/api/system/emergency-stop',
    createEmergencyStopRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      store: store1,
      onEmergencyStopEngaged: (info) => abortActiveMissionsForEmergencyStop(info),
    })
  );
  app1.use(
    '/api/digital-core',
    createDigitalCoreRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      requireVerifiedAdmin,
      emergencyStopStore: store1,
    })
  );

  try {
    await withServer(app1, async (baseUrl) => {
      // Unauthenticated Digital Core request MUST return 401
      const unauthRes = await fetch(`${baseUrl}/api/digital-core/overview`);
      assert.equal(unauthRes.status, 401);

      // Non-admin attempting admin-only /audit/verify MUST return 403
      const nonAdminVerify = await fetch(`${baseUrl}/api/digital-core/audit/verify`, {
        headers: { Authorization: 'Bearer tok-user' },
      });
      assert.equal(nonAdminVerify.status, 403);

      // Admin /audit/verify succeeds
      const adminVerify = await fetch(`${baseUrl}/api/digital-core/audit/verify`, {
        headers: { Authorization: 'Bearer tok-admin' },
      });
      assert.equal(adminVerify.status, 200);

      // Launch an active in-flight mission that waits for abort signal
      let missionStartedResolve!: () => void;
      const missionStarted = new Promise<void>((resolve) => {
        missionStartedResolve = resolve;
      });

      const activeMissionPromise = runGodCommanderMission({
        userId: tenantA,
        missionId: `m-estop-${crypto.randomUUID().slice(0, 6)}`,
        objective: 'Analyze SOC telemetry baseline',
        enabledAgentIds: ['research_agent'],
        preferredAgentIds: ['research_agent'],
        stepTimeoutMs: 5000,
        customStepExecutor: async ({ signal }) => {
          missionStartedResolve();
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve({ summary: 'Completed normally' }), 4000);
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('Aborted by Emergency Stop safe shutdown'));
            });
          });
        },
      });

      await missionStarted;

      // Engage Emergency Stop -> triggers safe shutdown cancelling active mission
      const engageRes = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tok-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          engaged: true,
          scope: 'user',
          reason: 'Phase 5 safe shutdown drill',
        }),
      });
      assert.equal(engageRes.status, 200);
      const engageJson = (await engageRes.json()) as {
        safeShutdown: { cancelledMissionIds: string[] };
        safetyNotice: string;
      };
      assert.equal(engageJson.safeShutdown.cancelledMissionIds.length, 1);
      assert.match(engageJson.safetyNotice, /does NOT guarantee physical safety/i);

      const completedMission = await activeMissionPromise;
      assert.equal(completedMission.status, 'cancelled');

      // Digital Core sensitive operations MUST be blocked with 423 while Emergency Stop is engaged
      const blockedGrant = await fetch(`${baseUrl}/api/digital-core/permissions/grant`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          principalType: 'agent',
          principalId: 'research_agent',
          permission: 'tool:device_registry:read',
          actionClass: 'read_only',
        }),
      });
      assert.equal(blockedGrant.status, 423);

      // Non-admin reset MUST be rejected with 403
      const nonAdminReset = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tok-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ engaged: false, scope: 'user' }),
      });
      assert.equal(nonAdminReset.status, 403);
    });

    // Simulate server restart: brand-new PostgresEmergencyStopPolicyStore + fresh Express app
    const storeAfterRestart = new PostgresEmergencyStopPolicyStore();
    const persistedState = await storeAfterRestart.getEffectiveState(tenantA);
    assert.equal(persistedState.engaged, true, 'Emergency Stop must persist across restarts');

    const app2 = express();
    app2.use(express.json());
    app2.use(
      '/api/system/emergency-stop',
      createEmergencyStopRouter({
        requireVerifiedUser: requireVerifiedFirebaseUser,
        store: storeAfterRestart,
      })
    );

    await withServer(app2, async (baseUrl) => {
      // Verified administrator resets Emergency Stop for tenantA
      const adminReset = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tok-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          engaged: false,
          scope: 'user',
          targetUserId: tenantA,
          reason: 'Administrator verified safe recovery',
        }),
      });
      assert.equal(adminReset.status, 200);
    });

    const postReset = await storeAfterRestart.getEffectiveState(tenantA);
    assert.equal(postReset.engaged, false);

    // Verify activation, denied reset, and admin reset are all recorded in dc_audit_events
    const auditEvents = await listDigitalCoreAuditEvents({
      tenantId: tenantA,
      category: 'emergency_stop',
      limit: 20,
    });
    const eventTypes = new Set(auditEvents.map((e) => e.eventType));
    assert.ok(eventTypes.has('EMERGENCY_STOP_ACTIVATED'));
    assert.ok(eventTypes.has('EMERGENCY_STOP_RESET_DENIED'));
    assert.ok(eventTypes.has('EMERGENCY_STOP_RESET'));
  } finally {
    await cleanupTenantData(tenantA);
  }
});

// ============================================================================
// 7. Auth Failure Audit Logging Verification
// ============================================================================
test('Phase 5 [7]: Auth middleware triggers onAuthFailure audit callback without exposing raw tokens', async () => {
  const captured: Array<{ reason: string; path: string; method: string }> = [];
  const { requireVerifiedFirebaseUser } = createAuthMiddlewares({
    verifyIdToken: async () => {
      throw new Error('expired jwt');
    },
    onAuthFailure: (info) => captured.push(info),
  });

  const app = express();
  app.get('/api/protected', requireVerifiedFirebaseUser, (_req, res) => res.json({ ok: true }));

  await withServer(app, async (baseUrl) => {
    const noHdr = await fetch(`${baseUrl}/api/protected`);
    assert.equal(noHdr.status, 401);

    const badJwt = await fetch(`${baseUrl}/api/protected`, {
      headers: { Authorization: 'Bearer fake.secret.jwt.token' },
    });
    assert.equal(badJwt.status, 401);
  });

  assert.equal(captured.length, 2);
  assert.equal(captured[0].reason, 'missing_bearer_header');
  assert.equal(captured[1].reason, 'invalid_or_expired_token');
  assert.doesNotMatch(JSON.stringify(captured), /fake\.secret\.jwt\.token/);
});

// ============================================================================
// 8. Digital Core End-to-End HTTP Flow (Enrollment, Heartbeat, Grant, Tool Execution)
// ============================================================================
test('Phase 5 [8]: Digital Core HTTP routes enforce authenticated device enrollment, heartbeat, permissions, and tool execution', async () => {
  await initializeQuantumShieldAsync();
  const tenantA = `p5-http-a-${crypto.randomUUID().slice(0, 8)}`;
  const userAuth = makeFakeAuth({ uid: tenantA, email: `${tenantA}@test`, isAdmin: false });
  const adminAuth = makeFakeAuth({ uid: `${tenantA}-adm`, email: 'adm@test', isAdmin: true });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/digital-core',
    createDigitalCoreRouter({
      requireVerifiedUser: userAuth,
      requireVerifiedAdmin: adminAuth,
      rateLimitConsume: () => ({ allowed: true, remaining: 29, retryAfterSec: 0, limit: 30 }),
    })
  );

  try {
    await withServer(app, async (baseUrl) => {
      // 1. Privacy policy endpoint
      const privRes = await fetch(`${baseUrl}/api/digital-core/privacy-policy`);
      assert.equal(privRes.status, 200);

      // 2. Authorize device enrollment token for a Raspberry Pi
      const tokRes = await fetch(`${baseUrl}/api/digital-core/devices/enrollment-tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: 'Lab Raspberry Pi 5',
          deviceType: 'raspberry_pi',
          capabilities: ['sensor_telemetry'],
          permissionScope: ['device:heartbeat:send'],
        }),
      });
      assert.equal(tokRes.status, 201);
      const tokJson = (await tokRes.json()) as { enrollment: { plainEnrollmentToken: string } };

      // 3. Redeem token via /devices/enroll
      const enrollRes = await fetch(`${baseUrl}/api/digital-core/devices/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enrollmentToken: tokJson.enrollment.plainEnrollmentToken,
          metadata: { os: 'Debian 12' },
        }),
      });
      assert.equal(enrollRes.status, 201);
      const enrollJson = (await enrollRes.json()) as {
        device: { id: string };
        deviceCredential: string;
      };

      // 4. Device heartbeat with real credential succeeds, wrong credential returns 401
      const hbOk = await fetch(
        `${baseUrl}/api/digital-core/devices/${encodeURIComponent(enrollJson.device.id)}/heartbeat`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${enrollJson.deviceCredential}` },
        }
      );
      assert.equal(hbOk.status, 200);

      const hbBad = await fetch(
        `${baseUrl}/api/digital-core/devices/${encodeURIComponent(enrollJson.device.id)}/heartbeat`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer god_dev_invalid' },
        }
      );
      assert.equal(hbBad.status, 401);

      // 5. Grant read permission to security_agent & execute device_registry_read via HTTP gateway
      const grantRes = await fetch(`${baseUrl}/api/digital-core/permissions/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          principalType: 'agent',
          principalId: 'security_agent',
          permission: 'tool:device_registry:read',
          actionClass: 'read_only',
        }),
      });
      assert.equal(grantRes.status, 201);

      const toolRes = await fetch(`${baseUrl}/api/digital-core/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toolId: 'device_registry_read',
          principalType: 'agent',
          requestingAgentId: 'security_agent',
          input: {},
        }),
      });
      assert.equal(toolRes.status, 200);
      const toolJson = (await toolRes.json()) as { ok: boolean; output: { count: number } };
      assert.equal(toolJson.ok, true);
      assert.equal(toolJson.output.count, 1);

      // 6. Overview reflects registered device, active grant, and tool execution
      const ovRes = await fetch(`${baseUrl}/api/digital-core/overview`);
      assert.equal(ovRes.status, 200);
      const ovJson = (await ovRes.json()) as {
        counts: { activePermissions: number; activeDevices: number; recentToolExecutions: number };
      };
      assert.equal(ovJson.counts.activePermissions, 1);
      assert.equal(ovJson.counts.activeDevices, 1);
      assert.ok(ovJson.counts.recentToolExecutions >= 1);
    });
  } finally {
    await cleanupTenantData(tenantA);
  }
});
