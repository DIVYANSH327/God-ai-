import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type {
  AuthMiddleware,
  AuthenticatedRequest,
  OperationRateLimitConsumer,
} from './authMiddleware.ts';
import { createDigitalCoreRouter } from './digitalCore/digitalCoreRoutes.ts';
import { createMultiAgentRouter } from './multiAgentRoutes.ts';
import { createVoiceRouter } from './voiceRoutes.ts';
import { createInstallerRouter } from './installer/installerRoutes.ts';
import { InstallerEngine } from './installer/InstallerEngine.ts';
import { createServerIntelligenceRouters } from './repair/repairRoutes.ts';
import { RemediationExecutor } from './repair/RemediationExecutor.ts';
import { ServerTargetRegistry } from './serverAdapters/targetRegistry.ts';
import { createQuantumShieldRouter } from './quantumShieldRoutes.ts';
import type { EmergencyStopPolicyStore } from '../db/securityPolicyRepository.ts';

function createAllowAllEmergencyStopStore(): EmergencyStopPolicyStore {
  return {
    getEffectiveState: async (uid: string) => ({
      blocked: false,
      activeScope: null,
      scope: 'user',
      userId: uid,
      reason: '',
      actor: '',
      updatedAt: null,
      revision: 0,
      userState: { active: false, reason: '', actor: '', updatedAt: null, revision: 0 },
      globalState: { active: false, reason: '', actor: '', updatedAt: null, revision: 0 },
      safeShutdownNote: 'test store',
    }),
    setUserState: async () => {
      throw new Error('not used');
    },
    setGlobalState: async () => {
      throw new Error('not used');
    },
    resetUserState: async () => {
      throw new Error('not used');
    },
  } as unknown as EmergencyStopPolicyStore;
}

const mockRoleAuth: AuthMiddleware = async (req: AuthenticatedRequest, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  const isAdmin = token === 'admin-uid';
  req.authUser = {
    uid: token,
    email: `${token}@example.com`,
    emailVerified: true,
    isAdmin,
  };
  next();
};

const mockRequireAdmin: AuthMiddleware = async (req: AuthenticatedRequest, res, next) => {
  await mockRoleAuth(req, res, () => {
    if (!req.authUser?.isAdmin) {
      res.status(403).json({ error: 'Admin role required.' });
      return;
    }
    next();
  });
};

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Step 2 Hardening: shared/unowned targets require admin on mutating installer, repair, and policy routes', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godx-step2-shared-'));
  try {
    const registry = new ServerTargetRegistry();
    registry.registerTarget({
      id: 'shared-lab-host',
      name: 'Shared Lab Host',
      platform: 'linux',
      connectionType: 'local',
      authorized: true,
      allowedPaths: [workDir],
      // intentionally no ownerUid -> shared/unowned target
    });

    const installerEngine = new InstallerEngine(registry);
    const executor = new RemediationExecutor(registry);
    const allowRateLimit: OperationRateLimitConsumer = () => ({
      allowed: true,
      remaining: 99,
      retryAfterSec: 0,
      limit: 100,
    });

    const { serverIntelligenceRouter, repairRouter, automationRouter } =
      createServerIntelligenceRouters({
        requireVerifiedUser: mockRoleAuth,
        targetRegistry: registry,
        remediationExecutor: executor,
        consumeRateLimit: allowRateLimit,
      });

    const app = express();
    app.use(express.json());
    app.use('/api/server-intelligence', serverIntelligenceRouter);
    app.use(
      '/api/installer',
      createInstallerRouter({
        requireVerifiedUser: mockRoleAuth,
        engine: installerEngine,
        consumeRateLimit: allowRateLimit,
      })
    );
    app.use('/api/repair', repairRouter);
    app.use('/api/automation', automationRouter);

    await withServer(app, async (baseUrl) => {
      // Non-admin can run read-only detect/diagnose on shared target
      const nonAdminDetect = await fetch(`${baseUrl}/api/installer/detect`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host' }),
      });
      assert.equal(nonAdminDetect.status, 200);

      const nonAdminDiag = await fetch(`${baseUrl}/api/repair/diagnose`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', enableAiEnrichment: false }),
      });
      assert.equal(nonAdminDiag.status, 200);
      const diagBody = (await nonAdminDiag.json()) as { plan: { id: string } };
      assert.ok(diagBody.plan.id);

      // Non-admin MUST receive 403 on mutating installer / repair / policy routes for shared target
      const nonAdminPlan = await fetch(`${baseUrl}/api/installer/plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', application: 'god-x' }),
      });
      assert.equal(nonAdminPlan.status, 403);

      const nonAdminRepairPlan = await fetch(`${baseUrl}/api/repair/plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', application: 'god-x' }),
      });
      assert.equal(nonAdminRepairPlan.status, 403);

      const nonAdminApprove = await fetch(`${baseUrl}/api/repair/approve`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: diagBody.plan.id }),
      });
      assert.equal(nonAdminApprove.status, 403);

      const nonAdminExec = await fetch(`${baseUrl}/api/repair/execute`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: diagBody.plan.id }),
      });
      assert.equal(nonAdminExec.status, 403);

      const nonAdminPolicy = await fetch(`${baseUrl}/api/automation/policies`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', mode: 'diagnose-only' }),
      });
      assert.equal(nonAdminPolicy.status, 403);

      // Admin CAN mutate shared/unowned targets
      const adminPlan = await fetch(`${baseUrl}/api/installer/plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-uid', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', application: 'god-x' }),
      });
      assert.equal(adminPlan.status, 200);
      const adminPlanBody = (await adminPlan.json()) as { plan: { id: string } };

      const nonAdminInstallerExec = await fetch(`${baseUrl}/api/installer/execute`, {
        method: 'POST',
        headers: { Authorization: 'Bearer regular-user', 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: adminPlanBody.plan.id, approved: true }),
      });
      assert.equal(nonAdminInstallerExec.status, 403);

      const adminPolicy = await fetch(`${baseUrl}/api/automation/policies`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin-uid', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: 'shared-lab-host', mode: 'diagnose-only' }),
      });
      assert.equal(adminPolicy.status, 200);
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Step 2 Hardening: operation-specific rate limits enforce 429 + Retry-After and fail-closed 503', async () => {
  const estopStore = createAllowAllEmergencyStopStore();
  const consumedRateLimitPrincipals: Array<{ principalId: string; operation: string }> = [];
  const denyLimiter = async (params: { principalId: string; operation: string }) => {
    consumedRateLimitPrincipals.push({ principalId: params.principalId, operation: params.operation });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: 42,
      limit: 10,
    };
  };
  const failingLimiter = async () => {
    throw new Error('rate limit store offline');
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/digital-core',
    createDigitalCoreRouter({
      requireVerifiedUser: mockRoleAuth,
      requireVerifiedAdmin: mockRequireAdmin,
      emergencyStopStore: estopStore,
      rateLimitConsume: denyLimiter,
    })
  );
  app.use(
    '/api/agents',
    createMultiAgentRouter(mockRoleAuth, {
      emergencyStopStore: estopStore,
      consumeRateLimit: denyLimiter,
    })
  );
  app.use(
    '/api/voice',
    createVoiceRouter(mockRoleAuth, {
      emergencyStopStore: estopStore,
      consumeRateLimit: denyLimiter,
    })
  );
  app.use(
    '/api/voice-failclosed',
    createVoiceRouter(mockRoleAuth, {
      emergencyStopStore: estopStore,
      consumeRateLimit: failingLimiter,
    })
  );
  app.use(
    '/api/quantum-shield',
    createQuantumShieldRouter(mockRoleAuth, mockRequireAdmin)
  );

  await withServer(app, async (baseUrl) => {
    // 1. Device heartbeat rate limit returns 429 + Retry-After
    const hb = await fetch(`${baseUrl}/api/digital-core/devices/dev-001/heartbeat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fake-device-cred' },
    });
    assert.equal(hb.status, 429);
    assert.equal(hb.headers.get('retry-after'), '42');
    assert.equal(hb.headers.get('x-ratelimit-remaining'), '0');
    assert.deepEqual(consumedRateLimitPrincipals[0], {
      principalId: 'ip:127.0.0.1',
      operation: 'digital_core_device_heartbeat_ip',
    });

    // 2. Multi-agent mission execute returns 429
    const agentRes = await fetch(`${baseUrl}/api/agents/missions/execute`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ objective: 'Analyze logs' }),
    });
    assert.equal(agentRes.status, 429);
    assert.equal(agentRes.headers.get('retry-after'), '42');

    // 3. Voice endpoints return 429
    for (const route of ['/api/voice/converse', '/api/voice/transcribe', '/api/voice/speak']) {
      const r = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer user-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(r.status, 429, `Expected 429 for ${route}`);
      assert.equal(r.headers.get('retry-after'), '42');
    }

    // 4. Fail-closed 503 when rate limiter backend throws
    const fc = await fetch(`${baseUrl}/api/voice-failclosed/converse`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(fc.status, 503);

    // 5. Quantum Shield health does not require auth and exposes no secrets
    const health = await fetch(`${baseUrl}/api/quantum-shield/health`);
    assert.equal(health.status, 200);
    const healthText = await health.text();
    assert.ok(!healthText.includes('GOD_KMS_KEY_RESOURCE'));
  });
});

test('Freefall diagnostics require authentication, stop clearance and quota before returning audited metrics', async () => {
  const app = express();
  app.use(express.json());
  const store = createAllowAllEmergencyStopStore();
  let blocked = false;
  let allowed = true;
  const read = store.getEffectiveState;
  store.getEffectiveState = async uid => ({ ...(await read(uid)), engaged: blocked });
  app.use('/api/agents', createMultiAgentRouter(mockRoleAuth, {
    emergencyStopStore: store,
    consumeRateLimit: async () => ({ allowed, remaining: 0, limit: 10, retryAfterSec: 12 }),
  }));
  const clocks = { observation: 50, transport: 80, inference: 120, dispatch: 20,
    app_response: null, feedback: null, line: 50, total: 320 };
  const samples = [clocks, { ...clocks, inference: 240, total: 440, feedback: 500 }];
  await withServer(app, async url => {
    const submit = (body: unknown, auth = true) => fetch(url + '/api/agents/freefall/diagnostics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer trace-owner' } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal((await submit({ samples }, false)).status, 401);
    blocked = true;
    assert.equal((await submit({ samples })).status, 423);
    blocked = false;
    allowed = false;
    assert.equal((await submit({ samples })).status, 429);
    allowed = true;
    assert.equal((await submit({ samples, command: 'private' })).status, 400);
    const response = await submit({ samples });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const report = await response.json();
    assert.match(report.auditId, /^dcaud-/);
    assert.equal(report.slowest, 'inference');
    assert.deepEqual(report.metrics[2], { clock: 'inference', observed: 2, p50: 120, p95: 240 });
    assert.deepEqual(report.metrics[5], { clock: 'app_response', observed: 0, p50: null, p95: null });
  });
});
