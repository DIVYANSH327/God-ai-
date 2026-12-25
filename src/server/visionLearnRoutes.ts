import express, { type Request, type Response, type Router } from 'express';
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { visionlearnMediaSources } from '../db/schema.ts';
import {
  createOperationRateLimiter,
  type AuthMiddleware,
  type AuthenticatedRequest,
  type OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';

const SOURCE_TYPES = new Set([
  'documentary',
  'educational_video',
  'movie',
  'youtube',
  'lecture',
  'document',
]);

export interface VisionLearnRouterOptions {
  requireVerifiedUser: AuthMiddleware;
  consumeRateLimit?: OperationRateLimitConsumer;
  emergencyStopStore?: EmergencyStopPolicyStore;
}

const defaultRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

export function createVisionLearnRouter(options: VisionLearnRouterOptions): Router {
  const router = express.Router();
  const consume = options.consumeRateLimit ?? defaultRateLimitConsumer;
  const writeRateLimit = createOperationRateLimiter({
    operation: 'visionlearn_source_write',
    maxRequests: 20,
    windowMs: 60_000,
    consume,
  });
  const enforceEmergencyStop = createEmergencyStopGuard({
    store: options.emergencyStopStore ?? defaultEmergencyStopStore,
    actionLabel: 'VisionLearn source registration',
  });

  router.get('/sources', options.requireVerifiedUser, async (req: Request, res: Response) => {
    const uid = (req as AuthenticatedRequest).authUser?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    try {
      const rows = await db
        .select()
        .from(visionlearnMediaSources)
        .where(eq(visionlearnMediaSources.userId, uid))
        .orderBy(desc(visionlearnMediaSources.createdAt))
        .limit(100);
      res.json({ sources: rows });
    } catch {
      res.status(503).json({ error: 'VisionLearn source registry is temporarily unavailable.' });
    }
  });

  router.post(
    '/sources',
    options.requireVerifiedUser,
    writeRateLimit,
    enforceEmergencyStop,
    async (req: Request, res: Response) => {
      const uid = (req as AuthenticatedRequest).authUser?.uid;
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const body = req.body ?? {};
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const sourceType = typeof body.sourceType === 'string' ? body.sourceType : '';
      const licence = typeof body.licence === 'string' ? body.licence.trim() : '';
      const publisher = typeof body.publisher === 'string' ? body.publisher.trim() : null;
      const sourceUri = typeof body.sourceUri === 'string' ? body.sourceUri.trim() : null;
      const ragAllowed = body.ragAllowed === true;
      const trainingAllowed = body.trainingAllowed === true;

      if (title.length < 3 || title.length > 180) {
        res.status(400).json({ error: 'Source title must be between 3 and 180 characters.' });
        return;
      }
      if (!SOURCE_TYPES.has(sourceType)) {
        res.status(400).json({ error: 'Unsupported VisionLearn sourceType.' });
        return;
      }
      if (!licence || licence.length > 180) {
        res.status(400).json({ error: 'A licence or rights statement (max 180 characters) is required.' });
        return;
      }
      if (publisher && publisher.length > 180) {
        res.status(400).json({ error: 'Publisher must be 180 characters or fewer.' });
        return;
      }
      if (sourceUri) {
        if (sourceUri.length > 2048) {
          res.status(400).json({ error: 'Source URI must be 2,048 characters or fewer.' });
          return;
        }
        try {
          const parsed = new URL(sourceUri);
          if (parsed.protocol !== 'https:') throw new Error('https required');
        } catch {
          res.status(400).json({ error: 'Source URI must be a valid HTTPS URL.' });
          return;
        }
      }

      try {
        const [created] = await db
          .insert(visionlearnMediaSources)
          .values({
            id: randomUUID(),
            userId: uid,
            title,
            sourceType,
            sourceUri,
            publisher,
            licence,
            ragAllowed,
            trainingAllowed,
            status: 'registered',
          })
          .returning();
        res.status(201).json({
          source: created,
          ingestionStarted: false,
          notice: 'Source registered. Media processing and model training have not started.',
        });
      } catch {
        res.status(503).json({ error: 'Could not persist the VisionLearn source record.' });
      }
    }
  );

  return router;
}
