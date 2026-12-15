import express, { type Response, type Router } from 'express';
import type { AuthMiddleware, AuthenticatedRequest } from '../authMiddleware.ts';
import { createEmergencyStopGuard } from '../../db/securityPolicyRepository.ts';
import { defaultInstallerEngine, type InstallerEngine } from './InstallerEngine.ts';
import type { PackageArtifactChecksum } from './installerTypes.ts';

export interface InstallerRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  engine?: InstallerEngine;
}

function sanitizeString(value: unknown, fallback = '', maxLen = 128): string {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLen);
}

export function createInstallerRouter(options: InstallerRouterOptions): Router {
  const router = express.Router();
  const engine = options.engine ?? defaultInstallerEngine;
  const enforceEmergencyStop = createEmergencyStopGuard({
    actionLabel: 'Server Installer Engine operations',
  });

  router.use(options.requireVerifiedUser);

  const isAllowedTarget = (targetId: string, uid?: string): boolean => {
    const target = engine.targetRegistry.getTarget(targetId);
    if (!target) return true; // let engine return 404 for unknown targets
    if (!target.ownerUid) return true;
    return Boolean(uid && target.ownerUid === uid);
  };

  router.post('/detect', async (req: AuthenticatedRequest, res: Response) => {
    const targetId = sanitizeString(req.body?.targetId, 'local-godx-host', 64);
    const application = sanitizeString(req.body?.application, 'god-x', 64);
    if (!isAllowedTarget(targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Target belongs to another operator.' });
      return;
    }
    try {
      const result = await engine.detectTarget(targetId, application);
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('Unknown targetId') ? 404 : msg.includes('not authorized') ? 403 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/plan', enforceEmergencyStop, async (req: AuthenticatedRequest, res: Response) => {
    const targetId = sanitizeString(req.body?.targetId, 'local-godx-host', 64);
    const application = sanitizeString(req.body?.application, 'god-x', 64);
    if (!isAllowedTarget(targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Target belongs to another operator.' });
      return;
    }
    const artifacts: PackageArtifactChecksum[] = Array.isArray(req.body?.artifacts)
      ? req.body.artifacts
          .filter(
            (a: unknown): a is PackageArtifactChecksum =>
              Boolean(a && typeof a === 'object' && typeof (a as PackageArtifactChecksum).filePath === 'string' && typeof (a as PackageArtifactChecksum).expectedSha256 === 'string')
          )
          .slice(0, 10)
      : [];
    const configDefaults =
      req.body?.configDefaults && typeof req.body.configDefaults === 'object' && !Array.isArray(req.body.configDefaults)
        ? Object.fromEntries(
            Object.entries(req.body.configDefaults as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string')
              .slice(0, 20)
          ) as Record<string, string>
        : undefined;

    try {
      const result = await engine.createInstallationPlan({
        targetId,
        application,
        artifacts,
        configDefaults,
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('Unknown targetId') ? 404 : msg.includes('not authorized') ? 403 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/execute', enforceEmergencyStop, async (req: AuthenticatedRequest, res: Response) => {
    const planId = sanitizeString(req.body?.planId, '', 80);
    if (!planId) {
      res.status(400).json({ error: 'planId is required.' });
      return;
    }
    const existingPlan = engine.registry.getPlan(planId);
    if (existingPlan && !isAllowedTarget(existingPlan.targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Installation plan belongs to another operator.' });
      return;
    }
    const approved = req.body?.approved === true;
    const resumeFromJobId = sanitizeString(req.body?.resumeFromJobId, '', 80) || undefined;
    const configDefaults =
      req.body?.configDefaults && typeof req.body.configDefaults === 'object' && !Array.isArray(req.body.configDefaults)
        ? Object.fromEntries(
            Object.entries(req.body.configDefaults as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string')
              .slice(0, 20)
          ) as Record<string, string>
        : undefined;
    const actor = req.authUser?.email || req.authUser?.uid || 'unknown-operator';

    try {
      const job = await engine.executePlan({
        planId,
        actor,
        approved,
        configDefaults,
        resumeFromJobId,
      });
      res.status(job.status === 'failed' ? 422 : 200).json({ job });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes('Unknown')
        ? 404
        : msg.includes('not authorized') || msg.includes('requires explicit user approval')
          ? 403
          : msg.includes('already running')
            ? 409
            : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/jobs/:id/rollback', enforceEmergencyStop, (req: AuthenticatedRequest, res: Response) => {
    const jobId = sanitizeString(req.params.id, '', 80);
    const existingJob = engine.registry.getJob(jobId);
    if (existingJob && !isAllowedTarget(existingJob.targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Installation job belongs to another operator.' });
      return;
    }
    const result = engine.rollbackJob(jobId);
    if (!result.ok) {
      res.status(404).json({ error: result.error || 'Rollback failed.' });
      return;
    }
    res.json(result);
  });

  router.get('/jobs/:id', (req: AuthenticatedRequest, res: Response) => {
    const jobId = sanitizeString(req.params.id, '', 80);
    const job = engine.registry.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Installation job "${jobId}" not found.` });
      return;
    }
    if (!isAllowedTarget(job.targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Installation job belongs to another operator.' });
      return;
    }
    res.json({ job });
  });

  router.get('/jobs', (req: AuthenticatedRequest, res: Response) => {
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : undefined;
    if (targetId && !isAllowedTarget(targetId, req.authUser?.uid)) {
      res.status(403).json({ error: 'Target belongs to another operator.' });
      return;
    }
    const visibleTargetIds = new Set(
      engine.targetRegistry.listTargets(req.authUser?.uid).map((t) => t.id)
    );
    const jobs = engine.registry
      .listJobs(targetId)
      .filter((job) => visibleTargetIds.has(job.targetId));
    res.json({ jobs });
  });

  return router;
}
