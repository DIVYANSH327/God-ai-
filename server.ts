import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApp, getApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import firebaseConfig from './firebase-applet-config.json' with { type: 'json' };
import {
  GOD_CORE_MODEL,
  GOD_CORE_VERSION,
  PROVIDER_DESCRIPTORS,
} from './src/shared/godCoreLogic.ts';
import { GIN_VERSION, SENSOR_NODE_SPECS } from './src/shared/ginAnalytics.ts';
import { GRI_VERSION } from './src/shared/griAnalytics.ts';
import { SENTINEL_VERSION } from './src/shared/sentinelTypes.ts';
import type { NetworkAssetRecord } from './src/shared/ginTypes.ts';
import {
  formatUpstreamGeminiError,
  geminiCloudProvider,
} from './src/server/providers.ts';
import { createGodCoreChatRouter } from './src/server/chatRoutes.ts';
import {
  analyzeTelemetryWithBrain,
  executeGroundedWebResearch,
  generateBrainResearchPlan,
  inspectPublicRobotsTxt,
} from './src/server/ginBrain.ts';
import {
  analyzePublicServerInfrastructure,
  analyzePublicWebsite,
  generateSourceComparisonReport,
  researchBackendArchitecture,
  searchPublicCveIntelligence,
} from './src/server/griConnectors.ts';
import { createSentinelRouter } from './src/server/sentinelRoutes.ts';
import { createKaggleRouter } from './src/server/kaggleRoutes.ts';
import { createDiscoveryRouter } from './src/server/discoveryRoutes.ts';
import { createVoiceRouter } from './src/server/voiceRoutes.ts';
import { createMultiAgentRouter } from './src/server/multiAgentRoutes.ts';
import { createQuantumShieldRouter } from './src/server/quantumShieldRoutes.ts';
import { createVisionBenchRouter } from './src/server/visionBenchRoutes.ts';
import { createGodxLlmRouter } from './src/server/godxLlmRoutes.ts';
import { createEmergencyStopRouter } from './src/server/emergencyStopRoutes.ts';
import { createDigitalCoreRouter } from './src/server/digitalCore/digitalCoreRoutes.ts';
import { createInstallerRouter } from './src/server/installer/installerRoutes.ts';
import { createServerIntelligenceRouters } from './src/server/repair/repairRoutes.ts';
import { recordDigitalCoreAudit } from './src/server/digitalCore/auditLedger.ts';
import { abortActiveMissionsForEmergencyStop } from './src/server/multiAgentOrchestrator.ts';
import {
  createCorsMiddleware,
  createSecurityHeadersMiddleware,
  mountProductionSpaFallback,
} from './src/server/httpSecurity.ts';
import {
  createAuthMiddlewares,
  createOperationRateLimiter,
  type AuthenticatedRequest,
} from './src/server/authMiddleware.ts';
import { redactSensitiveTokens, resolveGeminiModel } from './src/server/geminiClient.ts';
import {
  getQuantumShield,
  initializeQuantumShieldAsync,
} from './src/server/quantumShieldCrypto.ts';
import { ManagedSoftwareKekProvider } from './src/server/kms/kmsProvider.ts';
import { resolvePostgresTlsConfig } from './src/db/postgresConfig.ts';
import { createEmergencyStopGuard } from './src/db/securityPolicyRepository.ts';
import {
  isManagedContainerRuntime,
  registerGracefulShutdown,
  resolveBindConfig,
} from './src/server/localRuntime.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Per-UID shared durable rate limiter (Security & Governance — persisted via SecurityStateStore)
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 25;

async function checkUidRateLimit(
  uid: string
): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number; limit: number }> {
  const result = await getQuantumShield().getStateStore().rateLimits.consume({
    principalId: uid,
    operation: 'god_api_uid',
    maxRequests: RATE_LIMIT_MAX_REQUESTS,
    windowMs: RATE_LIMIT_WINDOW_MS,
  });
  return {
    allowed: result.allowed,
    remaining: result.remaining,
    retryAfterSec: result.retryAfterSec,
    limit: result.limit,
  };
}

function getFirebaseAdminAuth() {
  if (!firebaseConfig.projectId || firebaseConfig.projectId === 'remixed-project-id') {
    throw new Error('Firebase project configuration is missing.');
  }
  const adminApp = getApps().length
    ? getApp()
    : initializeAdminApp({ projectId: firebaseConfig.projectId });
  return getAdminAuth(adminApp);
}

const { requireVerifiedFirebaseUser, requireVerifiedAdmin } = createAuthMiddlewares({
  verifyIdToken: async (idToken: string) => {
    const adminAuth = getFirebaseAdminAuth();
    // verifyIdToken(idToken) verifies cryptographic JWT signature & projectId without requiring IAM
    return adminAuth.verifyIdToken(idToken);
  },
  checkRateLimit: (uid: string) => checkUidRateLimit(uid),
  onAdminDenied: ({ uid, email, path: reqPath, method }) => {
    try {
      getQuantumShield().recordAudit({
        eventType: 'ADMIN_ACCESS_DENIED',
        severity: 'warning',
        actor: email || uid,
        target: `${method} ${reqPath}`,
        detail: `Denied non-admin access attempt to privileged endpoint ${method} ${reqPath}.`,
        verified: false,
      });
    } catch {
      // Never mask the HTTP 403 response if audit logging fails
    }
    void recordDigitalCoreAudit({
      category: 'admin',
      eventType: 'ADMIN_ACCESS_DENIED',
      severity: 'warning',
      tenantId: uid,
      actor: email || uid,
      actorType: 'user',
      target: `${method} ${reqPath}`,
      outcome: 'deny',
      detail: `Denied non-admin access attempt to privileged endpoint ${method} ${reqPath}.`,
    }).catch(() => undefined);
  },
  onAuthFailure: ({ reason, path: reqPath, method, uid }) => {
    void recordDigitalCoreAudit({
      category: 'auth',
      eventType: 'AUTH_FAILURE',
      severity: 'warning',
      tenantId: uid ?? null,
      actor: uid ?? 'unauthenticated',
      actorType: uid ? 'user' : 'anonymous',
      target: `${method} ${reqPath}`,
      outcome: 'deny',
      detail: `Authentication rejected (${reason}) on ${method} ${reqPath}.`,
    }).catch(() => undefined);
  },
});

const enforceGinEmergencyStop = createEmergencyStopGuard({
  actionLabel: 'GIN research & telemetry analysis',
});
const enforceGriEmergencyStop = createEmergencyStopGuard({
  actionLabel: 'GRI infrastructure & security research',
});

const consumeServerRateLimit = (params: {
  principalId: string;
  operation: string;
  maxRequests: number;
  windowMs: number;
}) => getQuantumShield().getStateStore().rateLimits.consume(params);

const ginAiRateLimit = createOperationRateLimiter({
  operation: 'gin_research',
  maxRequests: 10,
  windowMs: 60_000,
  consume: consumeServerRateLimit,
});
const ginOutboundRateLimit = createOperationRateLimiter({
  operation: 'gin_robots_check',
  maxRequests: 15,
  windowMs: 60_000,
  consume: consumeServerRateLimit,
});
const griAiRateLimit = createOperationRateLimiter({
  operation: 'gri_ai_research',
  maxRequests: 10,
  windowMs: 60_000,
  consume: consumeServerRateLimit,
});
const griOutboundRateLimit = createOperationRateLimiter({
  operation: 'gri_outbound_inspect',
  maxRequests: 15,
  windowMs: 60_000,
  consume: consumeServerRateLimit,
});

async function startServer() {
  console.log(`[GOD-X] Booting server (node=${process.version}, platform=${process.platform}, env=${process.env.NODE_ENV || 'development'})...`);

  // Phase 2 Fail-Closed PostgreSQL TLS Check: validate TLS policy before booting if Postgres is configured
  if (process.env.SQL_HOST?.trim()) {
    resolvePostgresTlsConfig(process.env);
  }

  // V-02 & V-04 Startup Guard: eagerly initialize durable SecurityStateStore and Quantum Shield
  // before configuring routes or binding the HTTP socket.
  // - If GOD_KMS_KEY_RESOURCE is set (valid or invalid), validate and enforce Cloud KMS fail-closed.
  // - Outside managed Cloud Run runtimes (or when GOD_REQUIRE_CLOUD_KMS=true), missing
  //   GOD_KMS_KEY_RESOURCE fails closed in production before binding the HTTP socket.
  // - In managed Cloud Run runtimes without GOD_KMS_KEY_RESOURCE provisioned, fall back explicitly
  //   to an in-memory software KEK provider with a clear startup notice while keeping durable
  //   PostgreSQL/Firestore security state mandatory.
  const configuredKms = (process.env.GOD_KMS_KEY_RESOURCE ?? '').trim();
  const requireCloudKms = process.env.GOD_REQUIRE_CLOUD_KMS?.trim().toLowerCase() === 'true';
  const useManagedSoftwareKek =
    process.env.NODE_ENV === 'production' &&
    !configuredKms &&
    !requireCloudKms &&
    isManagedContainerRuntime(process.env);

  if (useManagedSoftwareKek) {
    console.warn(
      '[GOD-X SECURITY NOTICE] GOD_KMS_KEY_RESOURCE is not configured in this managed container runtime. ' +
        'Starting with in-memory software KEK envelope encryption backed by durable shared security state. ' +
        'Set GOD_KMS_KEY_RESOURCE (and optionally GOD_REQUIRE_CLOUD_KMS=true) to enforce Google Cloud KMS.'
    );
  }

  await initializeQuantumShieldAsync(
    useManagedSoftwareKek
      ? {
          kmsProvider: new ManagedSoftwareKekProvider(),
          allowManagedSoftwareKek: true,
        }
      : undefined
  );
  console.log('[GOD-X] Security state store & Quantum Shield initialized.');

  const app = express();
  const {
    host: BIND_HOST,
    port: PORT,
    isManagedContainer,
    isPublicExposure,
  } = resolveBindConfig(process.env);

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // GOD Quantum Shield + Phase 2: Defense-in-depth CSP, Permissions-Policy, HSTS, and explicit CORS allowlist
  app.use(createSecurityHeadersMiddleware());
  app.use(createCorsMiddleware());

  // Mount route groups with dedicated payload limits BEFORE global 512kb JSON middleware
  app.use('/api/integrations/kaggle', createKaggleRouter(requireVerifiedAdmin));
  app.use('/api/voice', createVoiceRouter(requireVerifiedFirebaseUser));
  app.use(
    '/api/visionbench',
    createVisionBenchRouter({ requireVerifiedUser: requireVerifiedFirebaseUser })
  );

  app.use(express.json({ limit: '512kb' }));

  app.use(
    '/api/system/emergency-stop',
    createEmergencyStopRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      onEmergencyStopEngaged: (info) => abortActiveMissionsForEmergencyStop(info),
    })
  );
  app.use(
    '/api/digital-core',
    createDigitalCoreRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      requireVerifiedAdmin,
    })
  );
  app.use('/api/sentinel', createSentinelRouter(requireVerifiedFirebaseUser));
  app.use('/api/discovery', createDiscoveryRouter(requireVerifiedFirebaseUser));
  app.use('/api/agents', createMultiAgentRouter(requireVerifiedFirebaseUser));
  app.use(
    '/api/quantum-shield',
    createQuantumShieldRouter(requireVerifiedFirebaseUser, requireVerifiedAdmin)
  );
  app.use(
    '/api/godx-llm',
    createGodxLlmRouter({ requireVerifiedUser: requireVerifiedFirebaseUser })
  );

  // Universal Server Installer, AI Repair & Self-Healing Automation APIs (authenticated & policy-enforced)
  const { serverIntelligenceRouter, repairRouter, automationRouter } =
    createServerIntelligenceRouters({
      requireVerifiedUser: requireVerifiedFirebaseUser,
    });
  app.use('/api/server-intelligence', serverIntelligenceRouter);
  app.use('/api/installer', createInstallerRouter({ requireVerifiedUser: requireVerifiedFirebaseUser }));
  app.use('/api/repair', repairRouter);
  app.use('/api/automation', automationRouter);

  // Read-only minimal non-sensitive health endpoint (zero secrets, emails, or KMS details)
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      status: 'ready',
      name: 'GOD-X',
      version: GOD_CORE_VERSION,
      uptimeSeconds: Math.floor(process.uptime()),
      bindHost: BIND_HOST,
      port: PORT,
      geminiConfigured: geminiCloudProvider.isAvailable(),
      modules: {
        godCore: true,
        godxLlm: true,
        knowledgeRetrieval: true,
        trainingLab: 'export-only',
        evaluationLab: true,
        cyberAgent: true,
        sentinel: true,
        quantumShield: true,
        visionBench: true,
        kaggleLab: true,
        digitalCore: true,
        serverIntelligence: true,
      },
    });
  });

  // Read-only non-sensitive runtime status endpoint
  app.get('/api/system/info', (_req: Request, res: Response) => {
    res.json({
      name: 'AI GOD — GRI v0.5 & SENTINEL v0.8',
      version: GOD_CORE_VERSION,
      ginVersion: GIN_VERSION,
      griVersion: GRI_VERSION,
      sentinelVersion: SENTINEL_VERSION,
      coreModel: resolveGeminiModel({ fallbackModel: GOD_CORE_MODEL }),
      geminiConfigured: geminiCloudProvider.isAvailable(),
      searchGroundingEnabled: geminiCloudProvider.isAvailable(),
      pairedLocalNodes: 0,
      rateLimitPerMinute: RATE_LIMIT_MAX_REQUESTS,
      providers: PROVIDER_DESCRIPTORS,
      sensorInterfaces: SENSOR_NODE_SPECS,
    });
  });

  // GIN v0.2: Grounded Public Web Research (Gemini Search Grounding)
  app.post(
    '/api/gin/research',
    requireVerifiedFirebaseUser,
    enforceGinEmergencyStop,
    ginAiRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
      if (!rawQuery || rawQuery.length > 400) {
        res.status(400).json({ error: 'Research query must be between 1 and 400 characters.' });
        return;
      }
      try {
        const report = await executeGroundedWebResearch(rawQuery);
        res.json({ report });
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // GIN v0.2: Respectful Public robots.txt & Crawl-Delay Compliance Inspector (SSRF-hardened)
  app.post(
    '/api/gin/robots-check',
    requireVerifiedFirebaseUser,
    enforceGinEmergencyStop,
    ginOutboundRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        res.status(400).json({ error: 'Provide a valid public HTTPS domain or URL.' });
        return;
      }
      try {
        const result = await inspectPublicRobotsTxt(rawUrl);
        res.json({ result });
      } catch (err) {
        const msg = redactSensitiveTokens(err instanceof Error ? err.message : 'robots.txt inspection failed.').slice(0, 260);
        const status = msg.includes('SSRF') || msg.includes('Invalid') ? 400 : 502;
        res.status(status).json({ error: msg });
      }
    }
  );

  // GIN v0.2: Authorized Telemetry & Behaviour Engine Analysis
  app.post(
    '/api/gin/telemetry/analyze',
    requireVerifiedFirebaseUser,
    enforceGinEmergencyStop,
    ginAiRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawAssets = Array.isArray(req.body?.assets) ? (req.body.assets as NetworkAssetRecord[]) : [];
      const recentQueries = Array.isArray(req.body?.recentQueries)
        ? req.body.recentQueries.filter((q: unknown): q is string => typeof q === 'string').slice(0, 5)
        : [];
      try {
        const insight = await analyzeTelemetryWithBrain(rawAssets.slice(0, 20), recentQueries);
        res.json({ insight });
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // GIN v0.2: GOD Central Brain Structured Research Planner
  app.post(
    '/api/gin/brain/plan',
    requireVerifiedFirebaseUser,
    enforceGinEmergencyStop,
    ginAiRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawObjective = typeof req.body?.objective === 'string' ? req.body.objective.trim() : '';
      if (!rawObjective || rawObjective.length > 400) {
        res.status(400).json({ error: 'Provide a research objective (1–400 characters).' });
        return;
      }
      try {
        const plan = await generateBrainResearchPlan(rawObjective);
        res.json({ plan });
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // GRI v0.5: Frontend & Public HTTP Header Intelligence Analyzer
  app.post(
    '/api/gri/analyze-website',
    requireVerifiedFirebaseUser,
    enforceGriEmergencyStop,
    griOutboundRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!rawUrl || rawUrl.length > 240) {
        res.status(400).json({ error: 'Provide a valid public HTTPS website URL (max 240 chars).' });
        return;
      }
      try {
        const result = await analyzePublicWebsite(rawUrl);
        res.json({ result });
      } catch (err) {
        const msg = redactSensitiveTokens(err instanceof Error ? err.message : 'Website inspection failed.').slice(0, 260);
        const status =
          msg.includes('Blocked') || msg.includes('Invalid') || msg.includes('Enter a valid')
            ? 400
            : 502;
        res.status(status).json({ error: msg });
      }
    }
  );

  // GRI v0.5: Backend Architecture & Public Documentation Research
  app.post(
    '/api/gri/backend-research',
    requireVerifiedFirebaseUser,
    enforceGriEmergencyStop,
    griAiRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawTopic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
      if (!rawTopic || rawTopic.length > 240) {
        res.status(400).json({ error: 'Provide a backend technology or public API topic (1–240 chars).' });
        return;
      }
      try {
        const result = await researchBackendArchitecture(rawTopic);
        res.json({ result });
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // GRI v0.5: Server Intelligence (Public DNS + Certificate Transparency)
  app.post(
    '/api/gri/analyze-server',
    requireVerifiedFirebaseUser,
    enforceGriEmergencyStop,
    griOutboundRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawHost = typeof req.body?.hostname === 'string' ? req.body.hostname.trim() : '';
      if (!rawHost || rawHost.length > 240) {
        res.status(400).json({ error: 'Provide a valid public hostname or domain.' });
        return;
      }
      try {
        const result = await analyzePublicServerInfrastructure(rawHost);
        res.json({ result });
      } catch (err) {
        const msg = redactSensitiveTokens(err instanceof Error ? err.message : 'Server inspection failed.').slice(0, 260);
        const status =
          msg.includes('Blocked') || msg.includes('Invalid') || msg.includes('Enter a valid')
            ? 400
            : 502;
        res.status(status).json({ error: msg });
      }
    }
  );

  // GRI v0.5: Security Research (Live CISA KEV + NVD CVE 2.0 + OWASP Mitigation Mapper)
  app.post(
    '/api/gri/cve-search',
    requireVerifiedFirebaseUser,
    enforceGriEmergencyStop,
    griOutboundRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
      if (!rawQuery || rawQuery.length > 160) {
        res.status(400).json({ error: 'Enter a CVE ID, vendor, or software keyword (1–160 chars).' });
        return;
      }
      try {
        const result = await searchPublicCveIntelligence(rawQuery);
        res.json(result);
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // GRI v0.5: Research Brain Source Comparison & Technical Report Generator
  app.post(
    '/api/gri/brain/compare-report',
    requireVerifiedFirebaseUser,
    enforceGriEmergencyStop,
    griAiRateLimit,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawTopic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
      const rawSnippets = Array.isArray(req.body?.sourceSnippets) ? req.body.sourceSnippets : [];
      if (!rawTopic || rawSnippets.length < 2) {
        res.status(400).json({ error: 'Provide a topic and at least 2 collected sources to compare.' });
        return;
      }
      try {
        const report = await generateSourceComparisonReport({
          topic: rawTopic,
          sourceSnippets: rawSnippets,
        });
        res.json({ report });
      } catch (err) {
        res.status(502).json({ error: formatUpstreamGeminiError(err) });
      }
    }
  );

  // Protected GOD Core classification and streaming chat router (SSE lifecycle hardened)
  app.use(
    '/api/god-core',
    createGodCoreChatRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      provider: geminiCloudProvider,
    })
  );

  let viteServer: { close: () => Promise<void> } | null = null;

  if (process.env.NODE_ENV !== 'production') {
    app.use('/api', (_req: Request, res: Response) => {
      res.status(404).json({ error: 'API endpoint not found.' });
    });
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    viteServer = vite;
    // Vite 8 middlewareMode still triggers transport.connect() to port 24678 from /@vite/client
    // even when hmr is false, causing a CSP/WebSocket error in browsers (especially Safari/iOS).
    // Serve Vite's real client exports (updateStyle, removeStyle, createHotContext, etc.) with
    // the dead HMR WebSocket connect call disabled so strict CSP stays intact.
    app.get('/@vite/client', async (_req: Request, res: Response, next) => {
      try {
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed?.code) {
          next();
          return;
        }
        const safeClientCode = transformed.code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* Vite HMR WebSocket disabled in middlewareMode */'
        );
        res.setHeader('Cache-Control', 'no-cache');
        res.type('application/javascript; charset=utf-8').send(safeClientCode);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    mountProductionSpaFallback(app, distPath);
  }

  const httpServer = app.listen(PORT, BIND_HOST, () => {
    console.log(
      `AI GOD (GOD-X) v${GOD_CORE_VERSION} server listening on http://${BIND_HOST}:${PORT}`
    );
    if (isPublicExposure && !isManagedContainer) {
      console.warn(
        `[GOD-X SECURITY NOTICE] Server is bound to ${BIND_HOST}:${PORT}. Use HOST=127.0.0.1 for loopback-only local operation.`
      );
    }
  });

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(
      `[GOD-X HTTP SERVER ERROR] Failed to bind http://${BIND_HOST}:${PORT} (${err.code || 'UNKNOWN'}):`,
      err.stack || err.message
    );
    process.exit(1);
  });

  registerGracefulShutdown(httpServer, {
    onShutdown: async () => {
      if (viteServer) {
        await viteServer.close();
      }
    },
  });
}

process.on('uncaughtException', (err) => {
  console.error('[GOD-X UNCAUGHT EXCEPTION]', err?.stack || String(err));
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
  console.error('[GOD-X UNHANDLED REJECTION]', detail);
  process.exit(1);
});

startServer().catch((err) => {
  console.error(
    '[GOD-X FATAL STARTUP ERROR] Refusing to start HTTP server:',
    err instanceof Error ? err.stack || err.message : String(err)
  );
  process.exit(1);
});
