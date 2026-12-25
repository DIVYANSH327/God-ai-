import { freefallDiagnostics } from './freefallDiagnostics.ts';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  DEFAULT_EXECUTION_BUDGET,
  FUTURE_EXTERNAL_CONNECTORS,
  MILESTONE_1_CORE_AGENT_IDS,
  NATIVE_SPECIALIST_AGENTS,
} from '../shared/multiAgentLogic.ts';
import {
  MULTI_AGENT_ENGINE_VERSION,
  type ExternalConnectorId,
  type SpecialistAgentSpec,
} from '../shared/multiAgentTypes.ts';
import {
  controlMissionExecution,
  getActiveMissionsForUser,
  runGodCommanderMission,
} from './multiAgentOrchestrator.ts';
import {
  createOperationRateLimiter,
  type OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { getQuantumShield } from './quantumShieldCrypto.ts';
import { isGeminiConfigured, redactSensitiveTokens } from './geminiClient.ts';
import {
  createEmergencyStopGuard,
  defaultEmergencyStopStore,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';

export interface MultiAgentAuthenticatedRequest extends Request {
  authUser?: {
    uid: string;
    email?: string;
  };
}

export interface MultiAgentRouterOptions {
  emergencyStopStore?: EmergencyStopPolicyStore;
  consumeRateLimit?: OperationRateLimitConsumer;
}

const defaultMultiAgentRateLimitConsumer: OperationRateLimitConsumer = (params) =>
  getQuantumShield().getStateStore().rateLimits.consume(params);

export function createMultiAgentRouter(
  requireVerifiedFirebaseUser: (
    req: MultiAgentAuthenticatedRequest,
    res: Response,
    next: NextFunction
  ) => Promise<void>,
  options?: MultiAgentRouterOptions
): express.Router {
  const router = express.Router();
  const consumeRateLimit = options?.consumeRateLimit ?? defaultMultiAgentRateLimitConsumer;
  const enforceEmergencyStop = createEmergencyStopGuard({
    store: options?.emergencyStopStore ?? defaultEmergencyStopStore,
    actionLabel: 'multi-agent mission execution',
  });
  const missionExecuteRateLimit = createOperationRateLimiter({
    operation: 'multi_agent_execute',
    maxRequests: 10,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });
  const missionControlRateLimit = createOperationRateLimiter({
    operation: 'multi_agent_control',
    maxRequests: 30,
    windowMs: 60_000,
    consume: consumeRateLimit,
  });

  // Read-only non-sensitive registry & architecture metadata
  router.get('/registry', (_req: Request, res: Response) => {
    const geminiConfigured = isGeminiConfigured();
    res.json({
      version: MULTI_AGENT_ENGINE_VERSION,
      geminiConfigured,
      milestone1CoreAgents: MILESTONE_1_CORE_AGENT_IDS,
      nativeSpecialists: NATIVE_SPECIALIST_AGENTS,
      defaultBudget: DEFAULT_EXECUTION_BUDGET,
      externalConnectors: FUTURE_EXTERNAL_CONNECTORS.map((c) => ({
        ...c,
        liveStatus: 'NOT_CONNECTED',
      })),
    });
  });

  router.post('/freefall/diagnostics', requireVerifiedFirebaseUser, enforceEmergencyStop,
    missionExecuteRateLimit, freefallDiagnostics);

  // Live active/recent mission runs owned by signed-in user
  router.get(
    '/missions/active',
    requireVerifiedFirebaseUser,
    (req: MultiAgentAuthenticatedRequest, res: Response) => {
      const uid = req.authUser!.uid;
      res.json({
        ok: true,
        missions: getActiveMissionsForUser(uid),
      });
    }
  );

  // Execute a real GOD Commander multi-agent mission
  router.post(
    '/missions/execute',
    requireVerifiedFirebaseUser,
    enforceEmergencyStop,
    missionExecuteRateLimit,
    async (req: MultiAgentAuthenticatedRequest, res: Response) => {
      const uid = req.authUser!.uid;
      const body = req.body || {};

      try {
        const mission = await runGodCommanderMission({
          userId: uid,
          missionId: typeof body.missionId === 'string' ? body.missionId : undefined,
          correlationId: typeof body.correlationId === 'string' ? body.correlationId : undefined,
          objective: typeof body.objective === 'string' ? body.objective : '',
          targetScope: typeof body.targetScope === 'string' ? body.targetScope : '',
          authorizedScopeConfirmed: Boolean(body.authorizedScopeConfirmed),
          suppliedArtifact:
            typeof body.suppliedArtifact === 'string' ? body.suppliedArtifact : '',
          suppliedArtifactKind:
            body.suppliedArtifactKind === 'logs' ||
            body.suppliedArtifactKind === 'code' ||
            body.suppliedArtifactKind === 'telemetry' ||
            body.suppliedArtifactKind === 'notes'
              ? body.suppliedArtifactKind
              : undefined,
          preferredAgentIds: Array.isArray(body.preferredAgentIds)
            ? body.preferredAgentIds.filter((x: unknown): x is string => typeof x === 'string')
            : undefined,
          enabledAgentIds: Array.isArray(body.enabledAgentIds)
            ? body.enabledAgentIds.filter((x: unknown): x is string => typeof x === 'string')
            : undefined,
          customAgentSpecs: Array.isArray(body.customAgentSpecs)
            ? (body.customAgentSpecs as SpecialistAgentSpec[]).slice(0, 8)
            : undefined,
          conversationContext: Array.isArray(body.conversationContext)
            ? body.conversationContext.slice(-6)
            : undefined,
          budgetOverrides:
            body.budgetOverrides && typeof body.budgetOverrides === 'object'
              ? body.budgetOverrides
              : undefined,
          emergencyStop: false,
        });

        res.json({
          ok: true,
          mission,
        });
      } catch (err) {
        const msg = redactSensitiveTokens(
          err instanceof Error ? err.message : 'Mission execution failed.'
        ).slice(0, 320);
        const status =
          msg.includes('Emergency Stop')
            ? 423
            : msg.includes('prohibited') ||
                msg.includes('blocked') ||
                msg.includes('authorization') ||
                msg.includes('must be between') ||
                msg.includes('At least one')
              ? 400
              : 502;
        res.status(status).json({ error: msg });
      }
    }
  );

  // Pause, resume, or cancel an active mission
  router.post(
    '/missions/:missionId/control',
    requireVerifiedFirebaseUser,
    missionControlRateLimit,
    (req: MultiAgentAuthenticatedRequest, res: Response) => {
      const uid = req.authUser!.uid;
      const missionId = String(req.params.missionId || '').trim();
      const action = req.body?.action;
      if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
        res.status(400).json({ error: 'Action must be "pause", "resume", or "cancel".' });
        return;
      }

      const result = controlMissionExecution({
        userId: uid,
        missionId,
        action,
      });

      if (!result.ok) {
        res.status(404).json({ error: result.message, status: result.status });
        return;
      }

      res.json(result);
    }
  );

  // Future external connectors health probe — honest NOT_CONNECTED reporting until genuinely deployed
  router.post(
    '/connectors/:connectorId/health',
    requireVerifiedFirebaseUser,
    (req: MultiAgentAuthenticatedRequest, res: Response) => {
      const connectorId = String(req.params.connectorId || '').trim() as ExternalConnectorId;
      const spec = FUTURE_EXTERNAL_CONNECTORS.find((c) => c.id === connectorId);
      if (!spec) {
        res.status(404).json({ error: `Unknown external connector "${connectorId}".` });
        return;
      }

      const checkedAt = new Date().toISOString();
      res.json({
        ok: true,
        connectorId: spec.id,
        status: 'NOT_CONNECTED',
        checkedAt,
        summary: `${spec.name} is NOT CONNECTED. External infrastructure is intentionally excluded from v0.8 until authenticated endpoint provisioning and mutual-TLS/token verification are completed.`,
      });
    }
  );

  return router;
}
