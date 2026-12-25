import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Response } from 'express';
import { eq } from 'drizzle-orm';

import { db } from '../db/index.ts';
import {
  godSecurityPolicies,
  kaggleAuditEvents,
  kaggleStagedRuns,
  sentinelAgents,
  sentinelIncidents,
  users,
} from '../db/schema.ts';
import {
  buildPostgresPoolConfig,
  resolvePostgresTlsConfig,
} from '../db/postgresConfig.ts';
import {
  SentinelTenantConflictError,
  createEnrollmentToken,
  createOrUpdateSentinelIncident,
  enrollAgentWithToken,
  upsertSentinelUser,
} from '../db/sentinelRepository.ts';
import {
  PostgresKaggleRepository,
  type KagglePersistenceStore,
} from '../db/kaggleRepository.ts';
import {
  PostgresEmergencyStopPolicyStore,
  buildUserPolicyScopeKey,
  createEmergencyStopGuard,
  type EmergencyStopPolicyStore,
} from '../db/securityPolicyRepository.ts';
import {
  PERMISSIONS_POLICY_HEADER,
  buildContentSecurityPolicy,
  createCorsMiddleware,
  createSecurityHeadersMiddleware,
  mountProductionSpaFallback,
  resolveAllowedCorsOrigins,
} from './httpSecurity.ts';
import { createEmergencyStopRouter } from './emergencyStopRoutes.ts';
import { createGodCoreChatRouter } from './chatRoutes.ts';
import { createSentinelRouter } from './sentinelRoutes.ts';
import { createDiscoveryRouter } from './discoveryRoutes.ts';
import { createVoiceRouter } from './voiceRoutes.ts';
import { createMultiAgentRouter } from './multiAgentRoutes.ts';
import { createGodxLlmRouter } from './godxLlmRoutes.ts';
import { createVisionBenchRouter } from './visionBenchRoutes.ts';
import { createKaggleRouter } from './kaggleRoutes.ts';
import type { AuthenticatedRequest, AuthMiddleware } from './authMiddleware.ts';
import type { IntelligenceProviderAdapter } from './providers.ts';
import { redactFirestorePath, sanitizeClientErrorMessage } from '../lib/piiRedaction.ts';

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

const dummyProvider: IntelligenceProviderAdapter = {
  id: 'gemini',
  name: 'Test Gemini Provider',
  environment: 'cloud',
  isAvailable: () => true,
  async *streamCompletion() {
    yield 'ok';
  },
};

// ============================================================================
// 1. Express 4 Production SPA Fallback Routing
// ============================================================================
test('Phase 2 [1]: Express 4 production SPA fallback serves index.html for routes while returning 404 for unknown API & assets', async () => {
  const tmpDist = await fs.mkdtemp(path.join(os.tmpdir(), 'godx-dist-'));
  try {
    await fs.mkdir(path.join(tmpDist, 'assets'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDist, 'index.html'),
      '<!doctype html><html><body><div id="root">GOD-X SPA</div></body></html>',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmpDist, 'assets', 'bundle.js'),
      'console.log("godx-asset");',
      'utf8'
    );

    const app = express();
    app.get('/api/ping', (_req, res) => {
      res.json({ ok: true });
    });
    mountProductionSpaFallback(app, tmpDist);

    await withServer(app, async (baseUrl) => {
      // Valid API route still works
      const apiOk = await fetch(`${baseUrl}/api/ping`);
      assert.equal(apiOk.status, 200);
      assert.deepEqual(await apiOk.json(), { ok: true });

      // Unknown GET & POST API routes return JSON 404 (never index.html)
      const apiMissingGet = await fetch(`${baseUrl}/api/nonexistent/route`);
      assert.equal(apiMissingGet.status, 404);
      assert.match(apiMissingGet.headers.get('content-type') || '', /application\/json/);
      const apiMissingGetBody = (await apiMissingGet.json()) as { error: string };
      assert.match(apiMissingGetBody.error, /not found/i);

      const apiMissingPost = await fetch(`${baseUrl}/api/nonexistent/route`, { method: 'POST' });
      assert.equal(apiMissingPost.status, 404);
      assert.match(apiMissingPost.headers.get('content-type') || '', /application\/json/);

      // Static JS asset served directly
      const assetOk = await fetch(`${baseUrl}/assets/bundle.js`);
      assert.equal(assetOk.status, 200);
      assert.match(await assetOk.text(), /godx-asset/);

      // Missing static asset returns 404 text/plain (not HTML)
      const assetMissing = await fetch(`${baseUrl}/assets/missing.js`);
      assert.equal(assetMissing.status, 404);
      assert.doesNotMatch(await assetMissing.text(), /GOD-X SPA/);

      // SPA routes (root and deep nested client paths) return index.html
      for (const spaPath of ['/', '/chat', '/sentinel/agents/srv-123', '/visionbench']) {
        const res = await fetch(`${baseUrl}${spaPath}`);
        assert.equal(res.status, 200, `Expected 200 for SPA path ${spaPath}`);
        const html = await res.text();
        assert.match(html, /GOD-X SPA/);
      }
    });
  } finally {
    await fs.rm(tmpDist, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Concurrent Sentinel Enrollment Token Redemption (Live PostgreSQL)
// ============================================================================
test('Phase 2 [2]: Sentinel enrollment token redemption is strictly atomic under concurrent requests', async () => {
  const testUid = `p2-race-${crypto.randomUUID().slice(0, 10)}`;
  await upsertSentinelUser(testUid, `${testUid}@example.test`);

  try {
    const { plainToken } = await createEnrollmentToken({
      userId: testUid,
      actor: testUid,
      label: 'Race Condition Test Host',
      region: 'us-central1',
      osType: 'linux',
      ttlHours: 1,
    });

    // Fire 6 concurrent enrollment attempts with the exact same single-use token
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        enrollAgentWithToken({
          enrollmentToken: plainToken,
          hostname: `race-host-${i}`,
          ipAddress: `10.10.0.${10 + i}`,
          osType: 'linux',
          osVersion: 'Ubuntu 24.04',
          agentVersion: '0.1.0',
          region: 'us-central1',
        })
      )
    );

    const successes = results.filter((r): r is NonNullable<typeof r> => r !== null);
    const rejections = results.filter((r) => r === null);

    assert.equal(successes.length, 1, 'Exactly one concurrent enrollment must succeed');
    assert.equal(rejections.length, 5, 'All five remaining concurrent attempts must fail');

    // Verify PostgreSQL only persisted a single agent row for this user
    const persistedAgents = await db
      .select()
      .from(sentinelAgents)
      .where(eq(sentinelAgents.userId, testUid));

    assert.equal(persistedAgents.length, 1);
    assert.equal(persistedAgents[0].id, successes[0].agent.id);
  } finally {
    await db.delete(users).where(eq(users.uid, testUid));
  }
});

// ============================================================================
// 3. Cross-Tenant Sentinel Incident Ownership & Conflict Rejection (Live PostgreSQL + HTTP)
// ============================================================================
test('Phase 2 [3]: Cross-tenant Sentinel incident modification and HTTP investigation are rejected with 403', async () => {
  const tenantA = `p2-tenantA-${crypto.randomUUID().slice(0, 8)}`;
  const tenantB = `p2-tenantB-${crypto.randomUUID().slice(0, 8)}`;
  await upsertSentinelUser(tenantA, `${tenantA}@example.test`);
  await upsertSentinelUser(tenantB, `${tenantB}@example.test`);

  try {
    const createdByA = await createOrUpdateSentinelIncident(tenantA, 'operator-a', {
      title: 'Tenant A Confidential Incident',
      severity: 'high',
      status: 'open',
      region: 'us-central1',
      correlationType: 'unusual_auth',
      affectedAgentIds: ['srv-a1'],
      evidenceEventIds: ['evt-a1'],
      mitreTechniques: [
        {
          techniqueId: 'T1110',
          tactic: 'Credential Access',
          name: 'Brute Force',
          confidence: 0.9,
          evidenceSummary: 'Repeated authentication failures on test host.',
        },
      ],
      hypotheses: [],
      timeline: [],
      investigationReport: 'Tenant A private report',
      confidenceScore: 85,
    });

    // Repository-level cross-tenant overwrite attempt must throw SentinelTenantConflictError (403)
    await assert.rejects(
      async () => {
        await createOrUpdateSentinelIncident(tenantB, 'attacker-b', {
          id: createdByA.id,
          title: 'Hijacked by Tenant B',
          severity: 'low',
          status: 'resolved',
          region: 'us-central1',
          correlationType: 'unusual_auth',
          affectedAgentIds: [],
          evidenceEventIds: [],
          mitreTechniques: [],
          hypotheses: [],
          timeline: [],
          investigationReport: 'Overwritten',
          confidenceScore: 1,
        });
      },
      (err: unknown) =>
        err instanceof SentinelTenantConflictError && err.statusCode === 403
    );

    // Confirm Tenant A's record was NOT modified
    const [persisted] = await db
      .select()
      .from(sentinelIncidents)
      .where(eq(sentinelIncidents.id, createdByA.id))
      .limit(1);
    assert.ok(persisted);
    assert.equal(persisted.userId, tenantA);
    assert.equal(persisted.title, 'Tenant A Confidential Incident');

    // HTTP-level cross-tenant /api/sentinel/investigate attempt as Tenant B must return 403
    const app = express();
    app.use(express.json());
    app.use(
      '/api/sentinel',
      createSentinelRouter(makeFakeAuth({ uid: tenantB, email: `${tenantB}@example.test` }))
    );

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sentinel/investigate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incidentId: createdByA.id,
          title: 'Cross-tenant hijack attempt',
        }),
      });
      assert.equal(res.status, 403);
      const payload = (await res.json()) as { error: string };
      assert.match(payload.error, /not owned|tenant|access denied/i);
    });
  } finally {
    await db.delete(users).where(eq(users.uid, tenantA));
    await db.delete(users).where(eq(users.uid, tenantB));
  }
});

// ============================================================================
// 4. Server-Backed Emergency Stop Enforcement (Live PostgreSQL + Direct API Calls)
// ============================================================================
test('Phase 2 [4]: Server-backed Emergency Stop blocks direct API calls even when client sends emergencyStop=false', async () => {
  const testUid = `p2-estop-${crypto.randomUUID().slice(0, 10)}`;
  const policyKey = buildUserPolicyScopeKey(testUid);
  const store = new PostgresEmergencyStopPolicyStore();
  const nonAdminAuth = makeFakeAuth({ uid: testUid, email: `${testUid}@example.test`, isAdmin: false });

  const adminAuth = makeFakeAuth({
    uid: 'p2-admin',
    email: 'admin@example.test',
    isAdmin: true,
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/system/emergency-stop',
    createEmergencyStopRouter({ requireVerifiedUser: nonAdminAuth, store })
  );
  app.use(
    '/api/system/emergency-stop-admin',
    createEmergencyStopRouter({ requireVerifiedUser: adminAuth, store })
  );
  app.use(
    '/api/god-core',
    createGodCoreChatRouter({
      requireVerifiedUser: nonAdminAuth,
      provider: dummyProvider,
      emergencyStopStore: store,
    })
  );
  app.use('/api/sentinel', createSentinelRouter(nonAdminAuth, { emergencyStopStore: store }));
  app.use('/api/discovery', createDiscoveryRouter(nonAdminAuth, { emergencyStopStore: store }));
  app.use('/api/voice', createVoiceRouter(nonAdminAuth, { emergencyStopStore: store }));
  app.use('/api/agents', createMultiAgentRouter(nonAdminAuth, { emergencyStopStore: store }));
  app.use(
    '/api/godx-llm',
    createGodxLlmRouter({
      requireVerifiedUser: nonAdminAuth,
      emergencyStopStore: store,
      isGeminiConfigured: () => false,
    })
  );
  app.use(
    '/api/visionbench',
    createVisionBenchRouter({
      requireVerifiedUser: nonAdminAuth,
      emergencyStopStore: store,
    })
  );

  try {
    await withServer(app, async (baseUrl) => {
      // Non-admin cannot modify global Emergency Stop policy
      const globalAttempt = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engaged: true, scope: 'global' }),
      });
      assert.equal(globalAttempt.status, 403);

      // Engage user-scoped Emergency Stop in PostgreSQL
      const engageRes = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engaged: true, scope: 'user', reason: 'Phase 2 verification drill' }),
      });
      assert.equal(engageRes.status, 200);
      const engageJson = (await engageRes.json()) as { ok: boolean; policy: { engaged: boolean; scope: string } };
      assert.equal(engageJson.policy.engaged, true);
      assert.equal(engageJson.policy.scope, 'user');

      // Verify GET reflects authoritative persisted state
      const getRes = await fetch(`${baseUrl}/api/system/emergency-stop`);
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as { policy: { engaged: boolean } };
      assert.equal(getJson.policy.engaged, true);

      // Direct API requests attempting to spoof emergencyStop: false MUST ALL return 423 Locked
      const protectedCalls: Array<{ path: string; body: Record<string, unknown> }> = [
        { path: '/api/god-core/chat', body: { message: 'Hello', emergencyStop: false } },
        { path: '/api/sentinel/correlate', body: { emergencyStop: false } },
        { path: '/api/discovery/public', body: { target: 'example.com', emergencyStop: false } },
        { path: '/api/voice/converse', body: { transcript: 'Status', emergencyStop: false } },
        {
          path: '/api/agents/missions/execute',
          body: { missionId: 'm1', objective: 'Check', emergencyStop: false },
        },
        {
          path: '/api/godx-llm/evaluate/run',
          body: { subsetLimit: 1, emergencyStop: false },
        },
        {
          path: '/api/visionbench/evaluate',
          body: { tasks: [], emergencyStop: false },
        },
      ];

      for (const call of protectedCalls) {
        const res = await fetch(`${baseUrl}${call.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(call.body),
        });
        assert.equal(
          res.status,
          423,
          `Expected 423 Locked on ${call.path} when Emergency Stop is engaged, got ${res.status}`
        );
        const json = (await res.json()) as { emergencyStop?: boolean; error?: string };
        assert.equal(json.emergencyStop, true);
      }

      // Phase 5 strengthened control: non-admin MUST NOT be allowed to reset Emergency Stop
      const nonAdminReleaseRes = await fetch(`${baseUrl}/api/system/emergency-stop`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engaged: false, scope: 'user' }),
      });
      assert.equal(nonAdminReleaseRes.status, 403);

      // Verified administrator resets the user's Emergency Stop and operational routes resume
      const adminReleaseRes = await fetch(`${baseUrl}/api/system/emergency-stop-admin`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engaged: false,
          scope: 'user',
          targetUserId: testUid,
          reason: 'Admin verified post-drill release',
        }),
      });
      assert.equal(adminReleaseRes.status, 200);

      const postRelease = await fetch(`${baseUrl}/api/god-core/classify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Summarize SOC status' }),
      });
      assert.equal(postRelease.status, 200);
    });

    // Fail-closed test: if PostgreSQL policy lookup throws, guard MUST return 503 (never allow through)
    const failingStore: EmergencyStopPolicyStore = {
      async getEffectiveState() {
        throw new Error('simulated database outage');
      },
      async setPolicy() {
        throw new Error('simulated database outage');
      },
    };
    const failClosedApp = express();
    failClosedApp.post(
      '/api/test-protected',
      nonAdminAuth,
      createEmergencyStopGuard({ store: failingStore, actionLabel: 'test op' }),
      (_req, res) => res.json({ ok: true })
    );
    await withServer(failClosedApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/test-protected`, { method: 'POST' });
      assert.equal(res.status, 503);
    });
  } finally {
    await db.delete(godSecurityPolicies).where(eq(godSecurityPolicies.scopeKey, policyKey));
  }
});

// ============================================================================
// 5. Security Headers (CSP, Permissions-Policy) & Explicit CORS Allowlist
// ============================================================================
test('Phase 2 [5]: CSP, Permissions-Policy, and explicit CORS allowlist enforce strict origin & capability rules', async () => {
  // CSP checks
  const prodCsp = buildContentSecurityPolicy({ isProduction: true });
  assert.doesNotMatch(prodCsp, /'unsafe-eval'/);
  assert.doesNotMatch(prodCsp, /\s\*(;|$)/, 'CSP must not contain standalone wildcard *');
  assert.match(prodCsp, /object-src 'none'/);
  assert.match(prodCsp, /https:\/\/\*\.googleapis\.com/);
  assert.match(prodCsp, /https:\/\/fonts\.googleapis\.com/);
  assert.match(prodCsp, /media-src 'self' blob: data:/);
  assert.match(prodCsp, /frame-ancestors 'self' https:\/\/aistudio\.google\.com/);
  assert.match(prodCsp, /upgrade-insecure-requests/);

  // Permissions-Policy check
  assert.match(PERMISSIONS_POLICY_HEADER, /camera=\(self\)/);
  assert.match(PERMISSIONS_POLICY_HEADER, /microphone=\(self\)/);
  assert.match(PERMISSIONS_POLICY_HEADER, /geolocation=\(\)/);

  // Wildcard rejection in CORS allowlist resolution
  const resolved = resolveAllowedCorsOrigins({
    NODE_ENV: 'production',
    GOD_CORS_ALLOWED_ORIGINS: '*, https://*.evil.com, https://godx.example.com',
  });
  assert.equal(resolved.has('*'), false);
  assert.equal(resolved.size, 1);
  assert.equal(resolved.has('https://godx.example.com'), true);

  // Express integration test for CORS + Security headers
  const app = express();
  app.use(createSecurityHeadersMiddleware({ isProduction: true }));
  app.use(
    createCorsMiddleware({
      allowedOrigins: ['https://allowed.godx.example'],
    })
  );
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  await withServer(app, async (baseUrl) => {
    // Allowed cross-origin preflight
    const allowedPreflight = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://allowed.godx.example' },
    });
    assert.equal(allowedPreflight.status, 204);
    assert.equal(
      allowedPreflight.headers.get('access-control-allow-origin'),
      'https://allowed.godx.example'
    );
    assert.equal(allowedPreflight.headers.get('access-control-allow-credentials'), 'true');
    assert.match(allowedPreflight.headers.get('vary') || '', /Origin/i);

    // Allowed cross-origin GET + security headers check
    const allowedGet = await fetch(`${baseUrl}/api/health`, {
      headers: {
        Origin: 'https://allowed.godx.example',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(allowedGet.status, 200);
    assert.equal(
      allowedGet.headers.get('access-control-allow-origin'),
      'https://allowed.godx.example'
    );
    assert.equal(allowedGet.headers.get('permissions-policy'), PERMISSIONS_POLICY_HEADER);
    assert.equal(allowedGet.headers.get('x-content-type-options'), 'nosniff');
    assert.match(allowedGet.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.match(allowedGet.headers.get('strict-transport-security') || '', /max-age=63072000/);

    // Disallowed origin MUST be rejected with 403 and NO ACAO header
    const blockedGet = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://attacker.example.net' },
    });
    assert.equal(blockedGet.status, 403);
    assert.equal(blockedGet.headers.get('access-control-allow-origin'), null);

    const blockedOptions = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example.net' },
    });
    assert.equal(blockedOptions.status, 403);
    assert.equal(blockedOptions.headers.get('access-control-allow-origin'), null);
  });
});

// ============================================================================
// 6. Configurable Production PostgreSQL TLS (Fail-Closed Validation)
// ============================================================================
test('Phase 2 [6]: PostgreSQL TLS config enforces fail-closed rules in production and supports custom CA / mTLS', () => {
  // Production defaults to verify-full with rejectUnauthorized=true over TCP
  const prodDefault = resolvePostgresTlsConfig({
    NODE_ENV: 'production',
    SQL_HOST: '10.0.0.12',
  });
  assert.equal(prodDefault.mode, 'verify-full');
  assert.notEqual(prodDefault.ssl, false);
  if (prodDefault.ssl !== false) {
    assert.equal(prodDefault.ssl.rejectUnauthorized, true);
    assert.equal(prodDefault.ssl.minVersion, 'TLSv1.2');
  }

  // Production rejects SQL_SSL_MODE=disable over TCP
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: '10.0.0.12',
        SQL_SSL_MODE: 'disable',
      }),
    /SQL_SSL_MODE=disable is forbidden over TCP/i
  );

  // Production permits Cloud SQL Auth Proxy Unix socket ONLY with explicit opt-in
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: '/cloudsql/my-proj:us-central1:my-inst',
        SQL_SSL_MODE: 'disable',
      }),
    /forbidden/i
  );
  const unixOk = resolvePostgresTlsConfig({
    NODE_ENV: 'production',
    SQL_HOST: '/cloudsql/my-proj:us-central1:my-inst',
    SQL_ALLOW_UNIX_SOCKET_NO_TLS: 'true',
  });
  assert.equal(unixOk.mode, 'disable');
  assert.equal(unixOk.ssl, false);
  assert.equal(unixOk.unixSocketTransport, true);

  // Managed Cloud Run recognizes /app/cloudsql/ proxy Unix socket without requiring extra flag
  const managedProxyOk = resolvePostgresTlsConfig({
    NODE_ENV: 'production',
    K_SERVICE: 'copnative',
    SQL_HOST: '/app/cloudsql/my-proj:asia-southeast1:my-inst',
  });
  assert.equal(managedProxyOk.mode, 'disable');
  assert.equal(managedProxyOk.ssl, false);
  assert.equal(managedProxyOk.unixSocketTransport, true);

  // TCP hosts STILL fail closed even inside managed Cloud Run
  const managedTcpDefault = resolvePostgresTlsConfig({
    NODE_ENV: 'production',
    K_SERVICE: 'copnative',
    SQL_HOST: '10.0.0.12',
  });
  assert.equal(managedTcpDefault.mode, 'verify-full');
  assert.notEqual(managedTcpDefault.ssl, false);
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        K_SERVICE: 'copnative',
        SQL_HOST: '10.0.0.12',
        SQL_SSL_MODE: 'disable',
      }),
    /SQL_SSL_MODE=disable is forbidden over TCP/i
  );

  // Production rejects SQL_SSL_REJECT_UNAUTHORIZED=false
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: 'db.internal',
        SQL_SSL_MODE: 'require',
        SQL_SSL_REJECT_UNAUTHORIZED: 'false',
      }),
    /SQL_SSL_REJECT_UNAUTHORIZED=false is forbidden/i
  );

  // verify-ca requires CA PEM
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: 'db.internal',
        SQL_SSL_MODE: 'verify-ca',
      }),
    /requires a trusted CA certificate/i
  );

  // Invalid PEM rejected
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: 'db.internal',
        SQL_SSL_MODE: 'verify-full',
        SQL_SSL_CA: 'not-a-pem-string',
      }),
    /valid PEM block/i
  );

  // Unpaired mTLS cert without key rejected
  const fakeCert = '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----';
  const fakeKey = '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----';
  assert.throws(
    () =>
      resolvePostgresTlsConfig({
        NODE_ENV: 'production',
        SQL_HOST: 'db.internal',
        SQL_SSL_MODE: 'verify-full',
        SQL_SSL_CA: fakeCert,
        SQL_SSL_CERT: fakeCert,
      }),
    /both client certificate.*and private key/i
  );

  // Valid full mTLS + custom CA + servername builds cleanly
  const poolCfg = buildPostgresPoolConfig({
    NODE_ENV: 'production',
    SQL_HOST: '10.20.30.40',
    SQL_PORT: '5432',
    SQL_DB_NAME: 'godx',
    SQL_USER: 'app',
    SQL_PASSWORD: 'secret',
    SQL_SSL_MODE: 'verify-full',
    SQL_SSL_CA: fakeCert,
    SQL_SSL_CERT: fakeCert,
    SQL_SSL_KEY: fakeKey,
    SQL_SSL_SERVERNAME: 'db.godx.internal',
  });
  assert.equal(poolCfg.port, 5432);
  assert.ok(poolCfg.ssl && typeof poolCfg.ssl === 'object');
  if (poolCfg.ssl && typeof poolCfg.ssl === 'object') {
    assert.equal(poolCfg.ssl.rejectUnauthorized, true);
    assert.equal(poolCfg.ssl.servername, 'db.godx.internal');
    assert.equal(poolCfg.ssl.ca, fakeCert);
    assert.equal(poolCfg.ssl.cert, fakeCert);
    assert.equal(poolCfg.ssl.key, fakeKey);
  }
});

// ============================================================================
// 7. Kaggle Staged Runs & Deduplication Persisted in PostgreSQL Across Restarts
// ============================================================================
test('Phase 2 [7]: Kaggle staged runs and deduplication survive simulated restarts and fail closed on DB error', async () => {
  const prevToken = process.env.GOD_INGEST_TOKEN;
  const prevStrictReplay = process.env.GOD_INGEST_STRICT_REPLAY;
  const testIngestToken = `p2-kaggle-tok-${crypto.randomUUID()}`;
  const runId = `p2-krun-${crypto.randomUUID().slice(0, 12)}`;
  const tenantScope = `p2-scope-${crypto.randomUUID().slice(0, 8)}`;

  process.env.GOD_INGEST_TOKEN = testIngestToken;
  process.env.GOD_INGEST_STRICT_REPLAY = 'false';

  const adminAuth = makeFakeAuth({ uid: 'p2-admin', email: 'admin@example.test', isAdmin: true });
  const runPayload = {
    runId,
    experimentName: 'Phase 2 Durable Persistence Test',
    notebookSlug: 'godx/phase2-persistence-check',
    modelName: 'qwen2.5-3b-defensive',
    framework: 'PyTorch',
    status: 'completed',
    datasetProvenance: {
      datasetRef: 'godx/defensive-v0.2',
      version: '1.0.0',
      license: 'Apache-2.0',
    },
    metrics: { accuracy: 0.94, f1: 0.92 },
    resultSummary: 'Verified durable PostgreSQL staging across restarts.',
    runTimestamp: new Date().toISOString(),
  };

  try {
    // --- Server Instance 1: ingest run & verify immediate duplicate rejection ---
    const app1 = express();
    app1.use('/api/kaggle', createKaggleRouter(adminAuth, { store: new PostgresKaggleRepository() }));

    await withServer(app1, async (baseUrl) => {
      const ingestRes = await fetch(`${baseUrl}/api/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GOD-Ingest-Token': testIngestToken,
          'X-GOD-Tenant-Scope': tenantScope,
        },
        body: JSON.stringify(runPayload),
      });
      assert.equal(ingestRes.status, 202);

      const dupRes = await fetch(`${baseUrl}/api/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GOD-Ingest-Token': testIngestToken,
          'X-GOD-Tenant-Scope': tenantScope,
        },
        body: JSON.stringify(runPayload),
      });
      assert.equal(dupRes.status, 409);
    });

    // --- Server Instance 2 (simulated restart with brand-new router & repo instance) ---
    const app2 = express();
    app2.use('/api/kaggle', createKaggleRouter(adminAuth, { store: new PostgresKaggleRepository() }));

    await withServer(app2, async (baseUrl) => {
      // Staged run survives restart
      const stagedRes = await fetch(
        `${baseUrl}/api/kaggle/staged?tenantScope=${encodeURIComponent(tenantScope)}`
      );
      assert.equal(stagedRes.status, 200);
      const stagedBody = (await stagedRes.json()) as {
        stagedRuns: Array<{ runId: string }>;
        persistenceBackend: string;
      };
      assert.equal(stagedBody.persistenceBackend, 'postgresql');
      assert.equal(stagedBody.stagedRuns.length, 1);
      assert.equal(stagedBody.stagedRuns[0].runId, runId);

      // Deduplication survives restart
      const dupAfterRestart = await fetch(`${baseUrl}/api/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GOD-Ingest-Token': testIngestToken,
          'X-GOD-Tenant-Scope': tenantScope,
        },
        body: JSON.stringify(runPayload),
      });
      assert.equal(dupAfterRestart.status, 409);

      // Acknowledge staged run
      const ackRes = await fetch(
        `${baseUrl}/api/kaggle/staged/${encodeURIComponent(runId)}/ack`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantScope }),
        }
      );
      assert.equal(ackRes.status, 200);
    });

    // --- Server Instance 3 (second restart after ack: no longer staged, STILL deduplicated!) ---
    const app3 = express();
    app3.use('/api/kaggle', createKaggleRouter(adminAuth, { store: new PostgresKaggleRepository() }));

    await withServer(app3, async (baseUrl) => {
      const stagedAfterAck = await fetch(
        `${baseUrl}/api/kaggle/staged?tenantScope=${encodeURIComponent(tenantScope)}`
      );
      assert.equal(stagedAfterAck.status, 200);
      const body = (await stagedAfterAck.json()) as {
        stagedRuns: unknown[];
        persistenceBackend: string;
      };
      assert.equal(body.persistenceBackend, 'postgresql');
      assert.equal(body.stagedRuns.length, 0);

      // Replay of acknowledged runId MUST still be rejected with 409 (permanent deduplication)
      const replayAfterAck = await fetch(`${baseUrl}/api/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GOD-Ingest-Token': testIngestToken,
          'X-GOD-Tenant-Scope': tenantScope,
        },
        body: JSON.stringify(runPayload),
      });
      assert.equal(replayAfterAck.status, 409);
    });

    // --- Fail-closed verification: storage error returns 503 (never falls back to volatile memory) ---
    const brokenStore: KagglePersistenceStore = {
      async stageRunAtomic() {
        throw new Error('simulated postgres failure');
      },
      async listStagedRuns() {
        throw new Error('simulated postgres failure');
      },
      async countStagedRuns() {
        throw new Error('simulated postgres failure');
      },
      async acknowledgeStagedRun() {
        throw new Error('simulated postgres failure');
      },
      async recordAudit() {
        throw new Error('simulated postgres failure');
      },
      async listAuditTrail() {
        throw new Error('simulated postgres failure');
      },
    };
    const appBroken = express();
    appBroken.use('/api/kaggle', createKaggleRouter(adminAuth, { store: brokenStore }));
    await withServer(appBroken, async (baseUrl) => {
      const postRes = await fetch(`${baseUrl}/api/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GOD-Ingest-Token': testIngestToken,
        },
        body: JSON.stringify({ ...runPayload, runId: `${runId}-failclosed` }),
      });
      assert.equal(postRes.status, 503);

      const getRes = await fetch(`${baseUrl}/api/kaggle/staged`);
      assert.equal(getRes.status, 503);
    });
  } finally {
    if (prevToken === undefined) delete process.env.GOD_INGEST_TOKEN;
    else process.env.GOD_INGEST_TOKEN = prevToken;
    if (prevStrictReplay === undefined) delete process.env.GOD_INGEST_STRICT_REPLAY;
    else process.env.GOD_INGEST_STRICT_REPLAY = prevStrictReplay;

    await db.delete(kaggleStagedRuns).where(eq(kaggleStagedRuns.runId, runId));
    await db.delete(kaggleAuditEvents).where(eq(kaggleAuditEvents.tenantScope, tenantScope));
  }
});

// ============================================================================
// 8. Client-Side PII Redaction Helpers
// ============================================================================
test('Phase 2 [8]: Client-side PII redaction scrubs emails, UIDs, user paths, and bearer tokens', () => {
  assert.equal(
    redactFirestorePath('users/firebaseUidABC123/chats/chat-42'),
    'users/[redacted-uid]/chats/chat-42'
  );
  assert.equal(redactFirestorePath(null), null);

  const rawError =
    'Permission denied for operator.secret@company.io on users/uid99887766/config with {"userId":"uid99887766","email":"operator.secret@company.io"} and Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig';
  const cleaned = sanitizeClientErrorMessage(new Error(rawError));

  assert.doesNotMatch(cleaned, /operator\.secret@company\.io/);
  assert.doesNotMatch(cleaned, /uid99887766/);
  assert.doesNotMatch(cleaned, /eyJhbGciOiJSUzI1NiJ9/);
  assert.match(cleaned, /\[redacted-email\]/);
  assert.match(cleaned, /users\/\[redacted-uid\]\/config/);
  assert.match(cleaned, /Bearer \[redacted-token\]/);
});
