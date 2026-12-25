import express, { type Response, type Router } from 'express';
import {
  createOperationRateLimiter,
  type AuthMiddleware,
  type AuthenticatedRequest,
  type OperationRateLimitConsumer,
} from '../authMiddleware.ts';
import { createEmergencyStopGuard } from '../../db/securityPolicyRepository.ts';
import { getQuantumShield } from '../quantumShieldCrypto.ts';
import { redactSensitiveTokens } from '../geminiClient.ts';
import type {
  AutomationMode,
  ConnectionType,
  RemediationType,
  ServerPlatform,
} from '../serverAdapters/adapterTypes.ts';
import {
  defaultServerTargetRegistry,
  type ServerTargetRegistry,
} from '../serverAdapters/targetRegistry.ts';
import {
  defaultRemediationExecutor,
  type RemediationExecutor,
} from './RemediationExecutor.ts';

export interface ServerIntelligenceRoutersOptions {
  requireVerifiedUser: AuthMiddleware;
  targetRegistry?: ServerTargetRegistry;
  remediationExecutor?: RemediationExecutor;
  consumeRateLimit?: OperationRateLimitConsumer;
}

const defaultRepairRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

function cleanStr(val: unknown, fallback = '', max = 160): string {
  if (typeof val !== 'string') return fallback;
  return val.trim().slice(0, max);
}

function sanitizeRepairError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback;
  return redactSensitiveTokens(raw).slice(0, 280) || fallback;
}

/**
 * Mounts:
 * - /api/server-intelligence (targets, discovery, status)
 * - /api/repair (diagnose, plan, approve, execute, rollback, jobs, audit)
 * - /api/automation (policies)
 */
export function createServerIntelligenceRouters(options: ServerIntelligenceRoutersOptions): {
  serverIntelligenceRouter: Router;
  repairRouter: Router;
  automationRouter: Router;
} {
  const targetRegistry = options.targetRegistry ?? defaultServerTargetRegistry;
  const executor = options.remediationExecutor ?? defaultRemediationExecutor;
  const consumeRateLimit = options.consumeRateLimit ?? defaultRepairRateLimitConsumer;
  const enforceEmergencyStop = createEmergencyStopGuard({
    actionLabel: 'Server Intelligence & AI Repair operations',
  });

  const repairDiagnoseRateLimit = createOperationRateLimiter({
    operation: 'repair_diagnose',
    maxRequests: 15,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const repairMutateRateLimit = createOperationRateLimiter({
    operation: 'repair_execute',
    maxRequests: 10,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  const isAllowedTarget = (
    targetId: string,
    user?: AuthenticatedRequest['authUser'],
    requireAdminForShared = false
  ): boolean => {
    const target = targetRegistry.getTarget(targetId);
    if (!target) return true; // let downstream return 404
    if (!target.ownerUid) {
      return requireAdminForShared ? Boolean(user?.isAdmin) : true;
    }
    return Boolean(user?.uid && target.ownerUid === user.uid);
  };

  // 1. /api/server-intelligence
  const serverIntelligenceRouter = express.Router();
  serverIntelligenceRouter.use(options.requireVerifiedUser);

  serverIntelligenceRouter.get('/targets', (req: AuthenticatedRequest, res: Response) => {
    const targets = targetRegistry.listTargets(req.authUser?.uid);
    const visibleTargetIds = new Set(targets.map((t) => t.id));
    const plans = executor.listPlans().filter((p) => visibleTargetIds.has(p.targetId));
    const pendingRepairs = plans.filter((p) => p.status === 'awaiting-approval' || p.status === 'proposed').length;
    res.json({
      targets,
      summary: {
        totalTargets: targets.length,
        authorizedTargets: targets.filter((t) => t.authorized).length,
        pendingRepairs,
      },
    });
  });

  serverIntelligenceRouter.post(
    '/targets',
    enforceEmergencyStop,
    (req: AuthenticatedRequest, res: Response) => {
      try {
        const target = targetRegistry.registerTarget({
          id: cleanStr(req.body?.id, '', 64) || undefined,
          name: cleanStr(req.body?.name, '', 80),
          platform: cleanStr(req.body?.platform, '', 32) as ServerPlatform,
          connectionType: cleanStr(req.body?.connectionType, '', 32) as ConnectionType,
          authorized: req.body?.authorized === true,
          credentialRef: cleanStr(req.body?.credentialRef, '', 120) || undefined,
          allowedPaths: Array.isArray(req.body?.allowedPaths) ? req.body.allowedPaths : [],
          host: cleanStr(req.body?.host, '', 253) || undefined,
          port: typeof req.body?.port === 'number' ? req.body.port : undefined,
          sshUser: cleanStr(req.body?.sshUser, '', 64) || undefined,
          knownHostsPath: cleanStr(req.body?.knownHostsPath, '', 240) || undefined,
          containerName: cleanStr(req.body?.containerName, '', 128) || undefined,
          healthUrl: cleanStr(req.body?.healthUrl, '', 256) || undefined,
          ownerUid: req.authUser?.uid,
        });
        res.status(201).json({ target });
      } catch (err) {
        res.status(400).json({ error: sanitizeRepairError(err, 'Unable to register target.') });
      }
    }
  );

  serverIntelligenceRouter.get(
    '/targets/:id/status',
    async (req: AuthenticatedRequest, res: Response) => {
      const targetId = cleanStr(req.params.id, '', 64);
      const application = cleanStr(req.query.application, 'god-x', 64);
      const target = targetRegistry.getTarget(targetId);
      if (!target) {
        res.status(404).json({ error: `Target "${targetId}" not found.` });
        return;
      }
      if (target.ownerUid && target.ownerUid !== req.authUser?.uid) {
        res.status(403).json({ error: 'Target belongs to another operator.' });
        return;
      }
      if (!target.authorized) {
        res.status(403).json({ error: `Target "${targetId}" is not authorized.` });
        return;
      }
      try {
        const adapter = targetRegistry.resolveAdapter(target);
        const capabilities = await adapter.detect(target);
        const inventory = await adapter.inspect(target, application);
        const health = await adapter.healthCheck(target, application);
        const policy = executor.policyEngine.getPolicy(target.id);
        res.json({
          target,
          capabilities,
          inventory,
          health,
          policy,
        });
      } catch (err) {
        console.error('[GOD-X ServerIntel] Target status error:', err);
        res.status(502).json({ error: 'Unable to retrieve target status.' });
      }
    }
  );

  // 2. /api/repair
  const repairRouter = express.Router();
  repairRouter.use(options.requireVerifiedUser);

  repairRouter.post(
    '/diagnose',
    repairDiagnoseRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const targetId = cleanStr(req.body?.targetId, 'local-godx-host', 64);
      const application = cleanStr(req.body?.application, 'god-x', 64);
      if (!isAllowedTarget(targetId, req.authUser, false)) {
        res.status(403).json({ error: 'Target belongs to another operator.' });
        return;
      }
      const enableAiEnrichment = req.body?.enableAiEnrichment !== false;
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      try {
        const result = await executor.diagnoseTarget({
          targetId,
          application,
          actor,
          enableAiEnrichment,
        });
        res.json(result);
      } catch (err) {
        const msg = sanitizeRepairError(err, 'Diagnostic inspection failed.');
        const status = msg.includes('Unknown targetId') ? 404 : msg.includes('not authorized') ? 403 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  repairRouter.post(
    '/plan',
    repairDiagnoseRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const targetId = cleanStr(req.body?.targetId, 'local-godx-host', 64);
      const application = cleanStr(req.body?.application, 'god-x', 64);
      if (!isAllowedTarget(targetId, req.authUser, false)) {
        res.status(403).json({ error: 'Target belongs to another operator.' });
        return;
      }
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      try {
        const { plan, report } = await executor.diagnoseTarget({
          targetId,
          application,
          actor,
          enableAiEnrichment: req.body?.enableAiEnrichment !== false,
        });
        res.json({ plan, findings: plan.findings, report });
      } catch (err) {
        const msg = sanitizeRepairError(err, 'Repair planning failed.');
        const status = msg.includes('Unknown targetId') ? 404 : msg.includes('not authorized') ? 403 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  repairRouter.post(
    '/approve',
    enforceEmergencyStop,
    repairMutateRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const planId = cleanStr(req.body?.planId, '', 80);
      if (!planId) {
        res.status(400).json({ error: 'planId is required.' });
        return;
      }
      const existingPlan = executor.getPlan(planId);
      if (existingPlan && !isAllowedTarget(existingPlan.targetId, req.authUser, true)) {
        res.status(403).json({ error: 'Repair plan approval requires owner or administrator authorization.' });
        return;
      }
      const actionIds = Array.isArray(req.body?.actionIds)
        ? req.body.actionIds.filter((id: unknown): id is string => typeof id === 'string')
        : undefined;
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      try {
        const plan = executor.approvePlan({ planId, actor, actionIds });
        res.json({ plan });
      } catch (err) {
        const msg = sanitizeRepairError(err, 'Unable to approve repair plan.');
        const status = msg.includes('not found') ? 404 : msg.includes('not authorized') ? 403 : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  repairRouter.post(
    '/execute',
    enforceEmergencyStop,
    repairMutateRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const planId = cleanStr(req.body?.planId, '', 80);
      if (!planId) {
        res.status(400).json({ error: 'planId is required.' });
        return;
      }
      const existingPlan = executor.getPlan(planId);
      if (existingPlan && !isAllowedTarget(existingPlan.targetId, req.authUser, true)) {
        res.status(403).json({ error: 'Repair plan execution requires owner or administrator authorization.' });
        return;
      }
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      try {
        const job = await executor.executePlan({
          planId,
          actor,
          requireLiveHealth: req.body?.requireLiveHealth !== false,
        });
        res.status(job.status === 'failed' ? 422 : 200).json({ job });
      } catch (err) {
        const msg = sanitizeRepairError(err, 'Repair execution failed.');
        const status = msg.includes('not found')
          ? 404
          : msg.includes('already executing')
            ? 409
            : msg.includes('rejected') || msg.includes('not authorized')
              ? 403
              : 400;
        res.status(status).json({ error: msg });
      }
    }
  );

  repairRouter.post(
    '/rollback',
    enforceEmergencyStop,
    repairMutateRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const jobId = cleanStr(req.body?.jobId, '', 80);
      if (!jobId) {
        res.status(400).json({ error: 'jobId is required.' });
        return;
      }
      const existingJob = executor.getJob(jobId);
      if (existingJob && !isAllowedTarget(existingJob.targetId, req.authUser, true)) {
        res.status(403).json({ error: 'Repair job rollback requires owner or administrator authorization.' });
        return;
      }
      const actor = req.authUser?.email || req.authUser?.uid || 'operator';
      const result = executor.rollbackJob({ jobId, actor });
      if (!result.ok) {
        res.status(404).json({ error: redactSensitiveTokens(result.error || 'Rollback failed.').slice(0, 240) });
        return;
      }
      res.json(result);
    }
  );

  repairRouter.get('/jobs/:id', (req: AuthenticatedRequest, res: Response) => {
    const jobId = cleanStr(req.params.id, '', 80);
    const job = executor.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Repair job "${jobId}" not found.` });
      return;
    }
    if (!isAllowedTarget(job.targetId, req.authUser, false)) {
      res.status(403).json({ error: 'Repair job belongs to another operator.' });
      return;
    }
    res.json({ job });
  });

  repairRouter.get('/jobs', (req: AuthenticatedRequest, res: Response) => {
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : undefined;
    if (targetId && !isAllowedTarget(targetId, req.authUser, false)) {
      res.status(403).json({ error: 'Target belongs to another operator.' });
      return;
    }
    const visibleTargetIds = new Set(targetRegistry.listTargets(req.authUser?.uid).map((t) => t.id));
    res.json({
      jobs: executor.listJobs(targetId).filter((j) => visibleTargetIds.has(j.targetId)),
      plans: executor.listPlans(targetId).filter((p) => visibleTargetIds.has(p.targetId)),
    });
  });

  repairRouter.get('/audit', (req: AuthenticatedRequest, res: Response) => {
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : undefined;
    if (targetId && !isAllowedTarget(targetId, req.authUser, false)) {
      res.status(403).json({ error: 'Target belongs to another operator.' });
      return;
    }
    const visibleTargetIds = new Set(targetRegistry.listTargets(req.authUser?.uid).map((t) => t.id));
    const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 50;
    const entries = executor.auditLog
      .list({
        targetId,
        limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      })
      .filter((entry) => visibleTargetIds.has(entry.targetId));
    res.json({ entries });
  });

  // 3. /api/automation
  const automationRouter = express.Router();
  automationRouter.use(options.requireVerifiedUser);

  automationRouter.get('/policies', (req: AuthenticatedRequest, res: Response) => {
    const targetIds = targetRegistry.listTargets(req.authUser?.uid).map((t) => t.id);
    res.json({ policies: executor.policyEngine.listPolicies(targetIds) });
  });

  automationRouter.put(
    '/policies',
    enforceEmergencyStop,
    repairMutateRateLimit,
    (req: AuthenticatedRequest, res: Response) => {
      const targetId = cleanStr(req.body?.targetId, 'local-godx-host', 64);
      const target = targetRegistry.getTarget(targetId);
      if (!target) {
        res.status(404).json({ error: `Unknown targetId "${targetId}".` });
        return;
      }
      if (!isAllowedTarget(targetId, req.authUser, true)) {
        res.status(403).json({ error: 'Updating policy on a shared or unowned target requires administrator authorization.' });
        return;
      }
      const mode = cleanStr(req.body?.mode, 'assisted-repair', 40) as AutomationMode;
      const enabled = req.body?.enabled !== false;
      const paused = req.body?.paused === true;
      const allowedSafeActionTypes = Array.isArray(req.body?.allowedSafeActionTypes)
        ? (req.body.allowedSafeActionTypes.filter((t: unknown): t is RemediationType => typeof t === 'string'))
        : undefined;
      const updatedBy = req.authUser?.email || req.authUser?.uid || 'operator';
      try {
        const policy = executor.policyEngine.updatePolicy({
          targetId,
          mode,
          enabled,
          paused,
          allowedSafeActionTypes,
          updatedBy,
        });
        res.json({ policy });
      } catch (err) {
        res.status(400).json({ error: sanitizeRepairError(err, 'Unable to update automation policy.') });
      }
    }
  );

  return { serverIntelligenceRouter, repairRouter, automationRouter };
}
