import express, { type Request, type Response, type Router } from 'express';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../../db/securityPolicyRepository.ts';
import {
  createOperationRateLimiter,
  type AuthMiddleware,
  type AuthenticatedRequest,
  type OperationRateLimitConsumer,
} from '../authMiddleware.ts';
import { getQuantumShield } from '../quantumShieldCrypto.ts';
import {
  listDigitalCoreAuditEvents,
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
import {
  decideHumanApproval,
  grantPermission,
  listApprovalsForTenant,
  listPermissionsForTenant,
  requestHumanApproval,
  revokePermission,
} from './identityPermissionCore.ts';
import { getPrivacyAndDataBoundaryPolicy } from './privacyBoundary.ts';
import {
  executeControlledTool,
  listRegisteredTools,
  listToolExecutionsForTenant,
} from './toolExecutionGateway.ts';
import {
  CANONICAL_PERMISSIONS,
  SUPPORTED_DEVICE_TYPES,
  type ActionClass,
  type AuditCategory,
  type PrincipalType,
  type RiskLevel,
} from './types.ts';

export interface DigitalCoreRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  requireVerifiedAdmin: AuthMiddleware;
  emergencyStopStore?: EmergencyStopPolicyStore;
  rateLimitConsume?: OperationRateLimitConsumer;
}

export function createDigitalCoreRouter(options: DigitalCoreRouterOptions): Router {
  const router = express.Router();
  const estopStore = options.emergencyStopStore ?? defaultEmergencyStopStore;

  const consumeRateLimit: OperationRateLimitConsumer =
    options.rateLimitConsume ??
    ((params) => getQuantumShield().getStateStore().rateLimits.consume(params));

  const digitalCoreWriteLimiter = createOperationRateLimiter({
    operation: 'digital_core_write',
    maxRequests: 30,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  const deviceEnrollLimiter = createOperationRateLimiter({
    operation: 'digital_core_device_enroll',
    maxRequests: 10,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  const enforceEmergencyStop = createEmergencyStopGuard({
    store: estopStore,
    actionLabel: 'Digital Core sensitive operations',
  });

  // --------------------------------------------------------------------------
  // 1. Privacy & Data Boundary Policy (Verified User)
  // --------------------------------------------------------------------------
  router.get('/privacy-policy', options.requireVerifiedUser, (_req: Request, res: Response) => {
    res.json({
      ok: true,
      policy: getPrivacyAndDataBoundaryPolicy(),
    });
  });

  // --------------------------------------------------------------------------
  // 2. Tenant Overview (Verified User)
  // --------------------------------------------------------------------------
  router.get(
    '/overview',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUser!.uid;
      try {
        const [permissions, approvals, devices, executions, emergencyStop] = await Promise.all([
          listPermissionsForTenant(uid),
          listApprovalsForTenant(uid),
          listDevicesForTenant(uid),
          listToolExecutionsForTenant(uid, 20),
          estopStore.getEffectiveState(uid),
        ]);
        res.json({
          ok: true,
          tenantId: uid,
          emergencyStop,
          counts: {
            activePermissions: permissions.filter((p) => p.isActive).length,
            totalPermissions: permissions.length,
            pendingApprovals: approvals.filter((a) => a.status === 'pending').length,
            activeDevices: devices.filter((d) => d.registrationStatus === 'active').length,
            recentToolExecutions: executions.length,
          },
          supportedDeviceTypes: Array.from(SUPPORTED_DEVICE_TYPES),
          canonicalPermissions: CANONICAL_PERMISSIONS,
          registeredTools: listRegisteredTools(),
        });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to load Digital Core overview.',
        });
      }
    }
  );

  // --------------------------------------------------------------------------
  // 3. Centralized Identity & Permission Core Routes
  // --------------------------------------------------------------------------
  router.get(
    '/permissions',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const grants = await listPermissionsForTenant(req.authUser!.uid);
        res.json({ ok: true, grants });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to list permission grants.',
        });
      }
    }
  );

  router.post(
    '/permissions/grant',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    enforceEmergencyStop,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const body = (req.body || {}) as Record<string, unknown>;
      const principalType = body.principalType;
      if (principalType !== 'agent' && principalType !== 'integration' && principalType !== 'device') {
        res.status(400).json({ error: 'principalType must be "agent", "integration", or "device".' });
        return;
      }
      const actionClass = body.actionClass;
      if (
        actionClass !== 'read_only' &&
        actionClass !== 'state_changing' &&
        actionClass !== 'destructive' &&
        actionClass !== 'sensitive'
      ) {
        res.status(400).json({
          error: 'actionClass must be "read_only", "state_changing", "destructive", or "sensitive".',
        });
        return;
      }
      const targetTenantId =
        typeof body.tenantId === 'string' && body.tenantId.trim()
          ? body.tenantId.trim()
          : user.uid;

      try {
        const grant = await grantPermission({
          callerType: user.isAdmin ? 'admin' : 'user',
          callerUid: user.uid,
          callerActor: user.email || user.uid,
          callerIsAdmin: user.isAdmin,
          tenantId: targetTenantId,
          principalType: principalType as PrincipalType,
          principalId: String(body.principalId || ''),
          permission: String(body.permission || ''),
          actionClass: actionClass as ActionClass,
          requiresHumanApproval: Boolean(body.requiresHumanApproval),
          ttlHours: typeof body.ttlHours === 'number' ? body.ttlHours : undefined,
          constraints:
            body.constraints && typeof body.constraints === 'object' && !Array.isArray(body.constraints)
              ? (body.constraints as Record<string, unknown>)
              : undefined,
        });
        res.status(201).json({ ok: true, grant });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to grant permission.';
        const status = msg.startsWith('Forbidden') ? 403 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  router.post(
    '/permissions/:grantId/revoke',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      try {
        const grant = await revokePermission({
          grantId: String(req.params.grantId || '').trim(),
          callerUid: user.uid,
          callerActor: user.email || user.uid,
          callerIsAdmin: user.isAdmin,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        });
        res.json({ ok: true, grant });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to revoke permission.';
        const status = msg.startsWith('Forbidden') ? 403 : msg.includes('not found') ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  // --------------------------------------------------------------------------
  // 4. Human Approval Workflow Routes
  // --------------------------------------------------------------------------
  router.get(
    '/approvals',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const approvals = await listApprovalsForTenant(req.authUser!.uid);
        res.json({ ok: true, approvals });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to list human approvals.',
        });
      }
    }
  );

  router.post(
    '/approvals',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    enforceEmergencyStop,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const body = (req.body || {}) as Record<string, unknown>;
      const principalType = body.principalType;
      if (
        principalType !== 'agent' &&
        principalType !== 'integration' &&
        principalType !== 'device' &&
        principalType !== 'user'
      ) {
        res.status(400).json({ error: 'Invalid principalType.' });
        return;
      }
      const riskLevel =
        body.riskLevel === 'critical' || body.riskLevel === 'high' || body.riskLevel === 'medium'
          ? (body.riskLevel as RiskLevel)
          : 'high';
      const principalId = typeof body.principalId === 'string' ? body.principalId.trim() : '';
      const operation = typeof body.operation === 'string' ? body.operation.trim() : '';
      const resourceTarget =
        typeof body.resourceTarget === 'string' ? body.resourceTarget.trim() : '';
      const rationale = typeof body.rationale === 'string' ? body.rationale.trim() : '';
      if (!principalId || !operation || !resourceTarget || !rationale) {
        res.status(400).json({
          error: 'principalId, operation, resourceTarget, and rationale are required.',
        });
        return;
      }

      try {
        const approval = await requestHumanApproval({
          tenantId: user.uid,
          principalType,
          principalId,
          operation,
          resourceTarget,
          riskLevel,
          rationale,
          requestedBy: user.email || user.uid,
          correlationId: typeof body.correlationId === 'string' ? body.correlationId : undefined,
          ttlMinutes: typeof body.ttlMinutes === 'number' ? body.ttlMinutes : undefined,
        });
        res.status(201).json({ ok: true, approval });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to request human approval.',
        });
      }
    }
  );

  router.post(
    '/approvals/:approvalId/decide',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const decision = req.body?.decision;
      if (decision !== 'approved' && decision !== 'rejected') {
        res.status(400).json({ error: 'decision must be "approved" or "rejected".' });
        return;
      }
      try {
        const approval = await decideHumanApproval({
          approvalId: String(req.params.approvalId || '').trim(),
          callerType: user.isAdmin ? 'admin' : 'user',
          callerUid: user.uid,
          callerActor: user.email || user.uid,
          callerIsAdmin: user.isAdmin,
          decision,
          decisionNote: typeof req.body?.decisionNote === 'string' ? req.body.decisionNote : undefined,
        });
        res.json({ ok: true, approval });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to decide approval.';
        const status = msg.startsWith('Forbidden') ? 403 : msg.includes('not found') ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  // --------------------------------------------------------------------------
  // 5. Authorized Device Registry Routes
  // --------------------------------------------------------------------------
  router.get(
    '/devices',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const devices = await listDevicesForTenant(req.authUser!.uid);
        res.json({ ok: true, devices, supportedDeviceTypes: Array.from(SUPPORTED_DEVICE_TYPES) });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to list authorized devices.',
        });
      }
    }
  );

  router.post(
    '/devices/enrollment-tokens',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    enforceEmergencyStop,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const issued = await createDeviceEnrollmentToken({
          tenantId: user.uid,
          authorizedBy: user.email || user.uid,
          isAdmin: user.isAdmin,
          displayName: String(body.displayName || ''),
          deviceType: String(body.deviceType || ''),
          capabilities: body.capabilities,
          permissionScope: body.permissionScope,
          authMethod:
            body.authMethod === 'mtls_cert_sha256' ? 'mtls_cert_sha256' : 'device_token_sha256',
          ttlMinutes: typeof body.ttlMinutes === 'number' ? body.ttlMinutes : undefined,
          credentialTtlHours:
            typeof body.credentialTtlHours === 'number' ? body.credentialTtlHours : undefined,
        });
        res.status(201).json({ ok: true, enrollment: issued });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to authorize device enrollment.',
        });
      }
    }
  );

  // Atomic one-time token redemption (no Firebase JWT required; authenticates via owner-issued single-use token)
  router.post(
    '/devices/enroll',
    deviceEnrollLimiter,
    async (req: Request, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      try {
        const result = await redeemDeviceEnrollmentToken({
          enrollmentToken: String(body.enrollmentToken || ''),
          certificateRef: typeof body.certificateRef === 'string' ? body.certificateRef : undefined,
          metadata:
            body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
              ? (body.metadata as Record<string, unknown>)
              : undefined,
        });
        if (!result) {
          res.status(401).json({
            error: 'Enrollment token is invalid, expired, revoked, or already redeemed.',
          });
          return;
        }
        res.status(201).json({
          ok: true,
          device: result.device,
          deviceCredential: result.plainDeviceCredential,
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Device enrollment failed.',
        });
      }
    }
  );

  // Device heartbeat authenticated strictly by device credential (constant-time SHA-256) with per-device rate limit
  router.post(
    '/devices/:deviceId/heartbeat',
    // Apply a coarse IP bucket before credential verification. Never let an
    // unauthenticated caller consume another device's identity-specific quota.
    async (req: Request, res: Response, next) => {
      try {
        const rate = await consumeRateLimit({
          principalId: `ip:${req.ip || 'unknown'}`,
          operation: 'digital_core_device_heartbeat_ip',
          maxRequests: 120,
          windowMs: 60_000,
        });
        res.setHeader('X-RateLimit-Limit', String(rate.limit));
        res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          res.status(429).json({
            error: `Heartbeat request rate limit exceeded (${rate.limit} req/60s). Retry in ${rate.retryAfterSec}s.`,
          });
          return;
        }
        next();
      } catch {
        res.status(503).json({
          error: 'Rate-limiting security state store is temporarily unavailable. Request rejected fail-closed.',
        });
      }
    },
    async (req: Request, res: Response) => {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        res.status(401).json({ error: 'Device Bearer credential is required.' });
        return;
      }
      const result = await verifyDeviceCredentialAndTouch({
        deviceId: String(req.params.deviceId || '').trim(),
        plainCredential: token,
        certificateRef:
          typeof req.headers['x-god-device-cert'] === 'string'
            ? req.headers['x-god-device-cert']
            : undefined,
      });
      if (!result.verified || !result.device) {
        res.status(401).json({ error: result.reason || 'Device credential could not be verified.' });
        return;
      }

      // Consume the per-device bucket only after the credential is verified.
      try {
        const rate = await consumeRateLimit({
          principalId: `device:${result.device.id}`,
          operation: 'digital_core_device_heartbeat',
          maxRequests: 60,
          windowMs: 60_000,
        });
        res.setHeader('X-RateLimit-Limit', String(rate.limit));
        res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          res.status(429).json({
            error: `Rate limit exceeded for device heartbeat (${rate.limit} req/60s). Retry in ${rate.retryAfterSec}s.`,
          });
          return;
        }
      } catch {
        res.status(503).json({
          error: 'Rate-limiting security state store is temporarily unavailable. Request rejected fail-closed.',
        });
        return;
      }

      res.json({ ok: true, device: result.device });
    }
  );

  router.post(
    '/devices/:deviceId/revoke',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      try {
        const device = await revokeDevice({
          deviceId: String(req.params.deviceId || '').trim(),
          callerUid: user.uid,
          callerActor: user.email || user.uid,
          callerIsAdmin: user.isAdmin,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        });
        res.json({ ok: true, device });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to revoke device.';
        const status = msg.startsWith('Forbidden') ? 403 : msg.includes('not found') ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  router.delete(
    '/devices/:deviceId',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      try {
        const result = await removeDevice({
          deviceId: String(req.params.deviceId || '').trim(),
          callerUid: user.uid,
          callerActor: user.email || user.uid,
          callerIsAdmin: user.isAdmin,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to remove device.';
        const status = msg.startsWith('Forbidden') ? 403 : msg.includes('not found') ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  // --------------------------------------------------------------------------
  // 6. Controlled Tool Execution Gateway Routes
  // --------------------------------------------------------------------------
  router.get('/tools', options.requireVerifiedUser, (_req: Request, res: Response) => {
    res.json({ ok: true, tools: listRegisteredTools() });
  });

  router.get(
    '/tools/executions',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const executions = await listToolExecutionsForTenant(req.authUser!.uid, 50);
        res.json({ ok: true, executions });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to list tool execution records.',
        });
      }
    }
  );

  router.post(
    '/tools/execute',
    options.requireVerifiedUser,
    digitalCoreWriteLimiter,
    enforceEmergencyStop,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const body = (req.body || {}) as Record<string, unknown>;
      const principalType = body.principalType;
      if (principalType !== 'agent' && principalType !== 'integration' && principalType !== 'device') {
        res.status(400).json({ error: 'principalType must be "agent", "integration", or "device".' });
        return;
      }

      const result = await executeControlledTool({
        toolId: String(body.toolId || ''),
        input:
          body.input && typeof body.input === 'object' && !Array.isArray(body.input)
            ? (body.input as Record<string, unknown>)
            : {},
        tenantId: user.uid,
        principalType: principalType as PrincipalType,
        requestingAgentId: String(body.requestingAgentId || ''),
        callerActor: user.email || user.uid,
        callerIsAdmin: user.isAdmin,
        correlationId: typeof body.correlationId === 'string' ? body.correlationId : undefined,
        approvalId: typeof body.approvalId === 'string' ? body.approvalId : undefined,
        selfDeclaredOnly: Boolean(body.selfDeclaredOnly),
        explicitExternalConsent:
          typeof body.explicitExternalConsent === 'boolean'
            ? body.explicitExternalConsent
            : undefined,
        emergencyStopStore: estopStore,
      });

      const status = result.ok
        ? 200
        : result.status === 'blocked_emergency_stop'
          ? 423
          : result.permissionDecision === 'approval_required'
            ? 409
            : result.status === 'timed_out'
              ? 504
              : 403;

      res.status(status).json(result);
    }
  );

  // --------------------------------------------------------------------------
  // 7. Append-Only Operational Audit Ledger Routes (Read-Only; Never Mutable)
  // --------------------------------------------------------------------------
  router.get(
    '/audit',
    options.requireVerifiedUser,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.authUser!;
      const scopeAll = req.query.scope === 'global' && user.isAdmin;
      const category =
        typeof req.query.category === 'string' ? (req.query.category as AuditCategory) : undefined;
      const correlationId =
        typeof req.query.correlationId === 'string' ? req.query.correlationId : undefined;
      const limit = Number(req.query.limit) || 50;

      try {
        const events = await listDigitalCoreAuditEvents({
          tenantId: scopeAll ? null : user.uid,
          category,
          correlationId,
          limit,
        });
        res.json({ ok: true, scope: scopeAll ? 'global' : 'tenant', events });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to read audit ledger.',
        });
      }
    }
  );

  router.get(
    '/audit/verify',
    options.requireVerifiedAdmin,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        const verification = await verifyDigitalCoreAuditChain(500);
        res.json({ ok: true, verification });
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to verify audit hash chain.',
        });
      }
    }
  );

  return router;
}
