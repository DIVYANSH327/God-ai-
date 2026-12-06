import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { GOD_CORE_VERSION } from '../shared/godCoreLogic.ts';
import {
  KAGGLE_COLLECTION_NAME,
  KAGGLE_PAYLOAD_LIMIT_BYTES,
  validateKaggleRunPayload,
  type KaggleExperimentRun,
} from '../shared/kaggleValidation.ts';
import {
  REPLAY_MAX_SKEW_SECONDS,
  canonicalizeJson,
  getQuantumShield,
} from './quantumShieldCrypto.ts';
import type { AuthMiddleware, AuthenticatedRequest } from './authMiddleware.ts';

export type KaggleAuthenticatedRequest = AuthenticatedRequest;

export interface KaggleAuditEntry {
  id: string;
  timestamp: string;
  event: string;
  runId?: string;
  statusCode: number;
  callerIp: string;
  detail: string;
}

// Shared durable window rate limiter for Kaggle ingestion (30 requests / minute per IP)
const KAGGLE_RATE_WINDOW_MS = 60_000;
const KAGGLE_RATE_MAX_REQUESTS = 30;

// Server-side duplicate runId registry & staged queue (Starter Tier mode: zero firebase-admin/firestore writes)
const seenRunIds = new Set<string>();
const stagedRuns = new Map<string, KaggleExperimentRun>();
const kaggleAuditTrail: KaggleAuditEntry[] = [];

function recordKaggleAudit(entry: Omit<KaggleAuditEntry, 'id' | 'timestamp'>): void {
  kaggleAuditTrail.unshift({
    id: `kaud-${crypto.randomUUID().slice(0, 10)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (kaggleAuditTrail.length > 100) {
    kaggleAuditTrail.length = 100;
  }
}

async function checkKaggleRateLimit(
  principalId: string
): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number }> {
  const result = await getQuantumShield().getStateStore().rateLimits.consume({
    principalId,
    operation: 'kaggle_ingest',
    maxRequests: KAGGLE_RATE_MAX_REQUESTS,
    windowMs: KAGGLE_RATE_WINDOW_MS,
  });
  return {
    allowed: result.allowed,
    remaining: result.remaining,
    retryAfterSec: result.retryAfterSec,
  };
}

function timingSafeCompareToken(provided: string, expected: string): boolean {
  const providedHash = crypto.createHash('sha256').update(provided).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function getFirebaseConfigurationState() {
  const projectId = firebaseConfig.projectId || '';
  const firestoreDatabaseId = firebaseConfig.firestoreDatabaseId || '';
  const firebaseConfigured = Boolean(
    projectId &&
      projectId !== 'remixed-project-id' &&
      firestoreDatabaseId &&
      firestoreDatabaseId !== 'remixed-firestore-database-id'
  );
  return {
    firebaseConfigured,
    projectId: firebaseConfigured ? projectId : null,
    firestoreDatabaseId: firebaseConfigured ? firestoreDatabaseId : null,
  };
}

export function createKaggleRouter(
  requireVerifiedAdmin: AuthMiddleware
): express.Router {
  const router = express.Router();

  // Enforce strict 256 KB JSON payload limit specifically on Kaggle integration routes
  router.use(express.json({ limit: KAGGLE_PAYLOAD_LIMIT_BYTES }));

  // Clean JSON error handling for 413 Payload Too Large and malformed JSON syntax
  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    const e = err as { status?: number; type?: string; message?: string } | null;
    if (e && (e.type === 'entity.too.large' || e.status === 413)) {
      recordKaggleAudit({
        event: 'PAYLOAD_TOO_LARGE',
        statusCode: 413,
        callerIp: req.ip || 'unknown',
        detail: 'Rejected Kaggle run exceeding 256 KB limit.',
      });
      res.status(413).json({
        error: `Payload exceeds strict 256 KB (${KAGGLE_PAYLOAD_LIMIT_BYTES} bytes) limit.`,
      });
      return;
    }
    if (e && (e.type === 'entity.parse.failed' || e.status === 400)) {
      recordKaggleAudit({
        event: 'INVALID_JSON',
        statusCode: 400,
        callerIp: req.ip || 'unknown',
        detail: 'Rejected malformed JSON payload.',
      });
      res.status(400).json({ error: 'Malformed JSON body.' });
      return;
    }
    next(err);
  });

  // GET /api/integrations/kaggle/health — never reveals secrets
  router.get('/health', (_req: Request, res: Response) => {
    const ingestTokenConfigured = Boolean(process.env.GOD_INGEST_TOKEN?.trim());
    const fb = getFirebaseConfigurationState();
    const geminiConfigured = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    );

    const configurationIssues: string[] = [];
    if (!ingestTokenConfigured) {
      configurationIssues.push(
        'Server environment variable GOD_INGEST_TOKEN is not set. Configure it in Cloud Run Secret Manager or Settings > Secrets before enabling Kaggle webhook ingestion.'
      );
    }
    if (!fb.firebaseConfigured) {
      configurationIssues.push(
        'Firebase project configuration (firebase-applet-config.json) is missing or incomplete.'
      );
    }

    res.json({
      status: configurationIssues.length === 0 ? 'ready_starter_tier_bridge' : 'configuration_required',
      application: 'AI GOD (GOD-X)',
      version: GOD_CORE_VERSION,
      timestamp: new Date().toISOString(),
      integration: {
        collection: KAGGLE_COLLECTION_NAME,
        ingestTokenConfigured,
        firebaseConfigured: fb.firebaseConfigured,
        firebaseProjectId: fb.projectId,
        firestoreDatabaseId: fb.firestoreDatabaseId,
        geminiConfigured,
        payloadLimitBytes: KAGGLE_PAYLOAD_LIMIT_BYTES,
        rateLimitPerMinute: KAGGLE_RATE_MAX_REQUESTS,
        firestoreAccessMode: 'client_sdk_starter_tier',
        serverSideFirestoreWriteSupported: false,
        starterTierLimitationNote:
          'This app uses a Google AI Studio-managed Starter Tier Firebase project. Direct server-side Firestore writes via Firebase Admin SDK require upgrading the project in-place to a user-owned Google Cloud project; authenticated client-side Firestore writes to kaggle_runs work immediately.',
        stagedRunsPendingClientSync: stagedRuns.size,
        replayProtectionEnabled: true,
        strictReplayHeadersRequired: process.env.GOD_INGEST_STRICT_REPLAY !== 'false',
        maxTimestampSkewSeconds: REPLAY_MAX_SKEW_SECONDS,
        hmacSignatureSupported: 'HMAC-SHA-384 (X-GOD-Signature)',
      },
      configurationIssues,
    });
  });

  // POST /api/integrations/kaggle/runs — authenticated via server-side GOD_INGEST_TOKEN
  router.post('/runs', async (req: Request, res: Response) => {
    const callerIp = req.ip || 'unknown';
    const expectedToken = process.env.GOD_INGEST_TOKEN?.trim() || '';
    const fb = getFirebaseConfigurationState();

    if (!expectedToken) {
      recordKaggleAudit({
        event: 'MISSING_INGEST_TOKEN_CONFIG',
        statusCode: 503,
        callerIp,
        detail: 'Blocked Kaggle ingest because GOD_INGEST_TOKEN is not configured on the server.',
      });
      res.status(503).json({
        error:
          'Server configuration incomplete: GOD_INGEST_TOKEN environment variable is not configured. Set GOD_INGEST_TOKEN in server secrets before pushing Kaggle runs.',
      });
      return;
    }

    if (!fb.firebaseConfigured) {
      recordKaggleAudit({
        event: 'MISSING_FIREBASE_CONFIG',
        statusCode: 503,
        callerIp,
        detail: 'Blocked Kaggle ingest because Firebase project configuration is missing.',
      });
      res.status(503).json({
        error: 'Server configuration incomplete: Firebase project configuration is missing.',
      });
      return;
    }

    let rate: { allowed: boolean; remaining: number; retryAfterSec: number };
    try {
      rate = await checkKaggleRateLimit(`kaggle:${callerIp}`);
    } catch {
      res.status(503).json({
        error: 'Rate-limiting security state store is temporarily unavailable. Request rejected fail-closed.',
      });
      return;
    }
    res.setHeader('X-RateLimit-Limit', String(KAGGLE_RATE_MAX_REQUESTS));
    res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      recordKaggleAudit({
        event: 'RATE_LIMITED',
        statusCode: 429,
        callerIp,
        detail: `Rate limit exceeded (${KAGGLE_RATE_MAX_REQUESTS} req/min).`,
      });
      res.status(429).json({
        error: `Rate limit exceeded (${KAGGLE_RATE_MAX_REQUESTS} requests/minute). Retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    const authHeader = String(req.headers.authorization || '').trim();
    const altHeader = String(req.headers['x-god-ingest-token'] || '').trim();
    const providedToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : altHeader;

    const shield = getQuantumShield();
    if (!providedToken || !timingSafeCompareToken(providedToken, expectedToken)) {
      recordKaggleAudit({
        event: 'AUTH_REJECTED',
        statusCode: 401,
        callerIp,
        detail: 'Rejected unauthorized Kaggle ingest request (missing or invalid GOD_INGEST_TOKEN).',
      });
      shield.recordAudit({
        eventType: 'KAGGLE_AUTH_FAILED',
        severity: 'warning',
        actor: `ip:${callerIp}`,
        target: '/api/integrations/kaggle/runs',
        detail: 'Rejected unauthorized Kaggle ingestion token.',
        verified: false,
      });
      res.status(401).json({
        error: 'Unauthorized: provide a valid GOD_INGEST_TOKEN via Authorization: Bearer <token> or X-GOD-Ingest-Token.',
      });
      return;
    }

    // Quantum Shield v1.0: Durable timestamp skew, Request ID replay protection, and optional HMAC-SHA-384 verification
    const strictReplay = process.env.GOD_INGEST_STRICT_REPLAY !== 'false';
    let replayCheck: { ok: boolean; statusCode?: number; error?: string; replayProtected: boolean };
    try {
      replayCheck = await shield.validateApiReplayAndTimestampAsync({
        requestId: String(req.headers['x-god-request-id'] || ''),
        timestampHeader: String(req.headers['x-god-timestamp'] || ''),
        requireHeaders: strictReplay,
        signatureHeader: String(req.headers['x-god-signature'] || '') || undefined,
        rawBodyCanonical: canonicalizeJson(req.body ?? {}),
        sharedSecret: expectedToken,
      });
    } catch {
      res.status(503).json({
        error: 'Replay-protection security state store is temporarily unavailable. Request rejected fail-closed.',
      });
      return;
    }
    if (!replayCheck.ok) {
      const code = replayCheck.statusCode || 400;
      recordKaggleAudit({
        event: code === 409 ? 'REPLAY_ATTACK_BLOCKED' : 'REPLAY_HEADER_REJECTED',
        statusCode: code,
        callerIp,
        detail: replayCheck.error || 'Rejected by Quantum Shield replay/timestamp guard.',
      });
      res.status(code).json({
        error: replayCheck.error || 'Replay protection check failed.',
      });
      return;
    }

    const validation = validateKaggleRunPayload(req.body);
    if (!validation.valid || !validation.normalized) {
      recordKaggleAudit({
        event: 'VALIDATION_FAILED',
        statusCode: 400,
        callerIp,
        detail: validation.error || 'Invalid Kaggle experiment payload.',
      });
      res.status(400).json({ error: validation.error || 'Invalid payload.' });
      return;
    }

    const { runId } = validation.normalized;
    if (seenRunIds.has(runId)) {
      recordKaggleAudit({
        event: 'DUPLICATE_RUN_REJECTED',
        runId,
        statusCode: 409,
        callerIp,
        detail: `Rejected duplicate Kaggle runId "${runId}".`,
      });
      res.status(409).json({
        error: `Duplicate runId "${runId}" rejected. Each Kaggle experiment run must use a unique runId.`,
      });
      return;
    }

    const record: KaggleExperimentRun = {
      ...validation.normalized,
      ownerUid: '',
      ingestedAt: new Date().toISOString(),
      sourceChannel: 'kaggle_webhook_staged',
    };

    seenRunIds.add(runId);
    stagedRuns.set(runId, record);

    recordKaggleAudit({
      event: 'RUN_ACCEPTED_STAGED',
      runId,
      statusCode: 202,
      callerIp,
      detail: `Accepted & verified Kaggle run "${runId}" (${record.experimentName}); replay-protected & staged for Firestore sync.`,
    });
    shield.recordAudit({
      eventType: 'KAGGLE_AUTH_SUCCESS',
      severity: 'info',
      actor: `ip:${callerIp}`,
      target: runId,
      detail: `Authenticated & replay-verified Kaggle run "${runId}" (${record.experimentName}).`,
      verified: true,
    });

    res.status(202).json({
      ok: true,
      runId,
      collection: KAGGLE_COLLECTION_NAME,
      replayProtected: replayCheck.replayProtected,
      storageMode: 'starter_tier_staged_awaiting_client_sync',
      firestoreServerWriteAvailable: false,
      notice:
        'Payload authenticated, validated, deduplicated, and staged. Because this Firebase project is on the Google AI Studio Starter Tier, direct server-side Firestore Admin SDK writes are unavailable; open Kaggle Research Lab while signed in to commit staged runs to Firestore kaggle_runs, or upgrade your Firebase project in-place to a user-owned Google Cloud project.',
      run: record,
    });
  });

  // Admin-only dashboard endpoint to view staged webhook runs & server audit trail
  router.get(
    '/staged',
    requireVerifiedAdmin,
    (_req: KaggleAuthenticatedRequest, res: Response) => {
      res.json({
        stagedRuns: Array.from(stagedRuns.values()),
        auditTrail: kaggleAuditTrail.slice(0, 30),
      });
    }
  );

  // Admin-only endpoint to mark a staged webhook run as committed to Firestore
  router.post(
    '/staged/:runId/ack',
    requireVerifiedAdmin,
    (req: KaggleAuthenticatedRequest, res: Response) => {
      const runId = String(req.params.runId || '').trim();
      if (!stagedRuns.has(runId)) {
        res.status(404).json({ error: 'Staged run not found.' });
        return;
      }
      stagedRuns.delete(runId);
      recordKaggleAudit({
        event: 'RUN_SYNCED_TO_FIRESTORE',
        runId,
        statusCode: 200,
        callerIp: req.ip || 'unknown',
        detail: `Verified admin ${req.authUser?.email || req.authUser?.uid} synced "${runId}" into Firestore kaggle_runs.`,
      });
      res.json({ ok: true, runId });
    }
  );

  return router;
}
