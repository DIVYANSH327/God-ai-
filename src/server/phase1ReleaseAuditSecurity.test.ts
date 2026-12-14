import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import { like } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { kaggleAuditEvents, kaggleStagedRuns } from '../db/schema.ts';
import {
  createAuthMiddlewares,
  type OperationRateLimitConsumer,
  type VerifiedTokenPayload,
} from './authMiddleware.ts';
import { createGodxLlmRouter } from './godxLlmRoutes.ts';
import { createKaggleRouter } from './kaggleRoutes.ts';
import {
  AGENT_CREDENTIAL_TTL_SECONDS,
  QuantumShieldEngine,
  canonicalizeJson,
  initializeQuantumShield,
  resetQuantumShieldForTesting,
} from './quantumShieldCrypto.ts';
import { createQuantumShieldRouter } from './quantumShieldRoutes.ts';
import { createVisionBenchRouter } from './visionBenchRoutes.ts';

function createTestAuthPair() {
  const tokenDirectory: Record<string, VerifiedTokenPayload> = {
    'token-normal-user': {
      uid: 'uid-normal-audit-1',
      email: 'normal.operator@example.com',
      email_verified: true,
    },
    'token-admin-user': {
      uid: 'uid-admin-audit-1',
      email: 'security.admin@example.com',
      email_verified: true,
      admin: true,
    },
  };

  return createAuthMiddlewares({
    verifyIdToken: async (token: string) => {
      const payload = tokenDirectory[token];
      if (!payload) {
        throw new Error('Invalid Firebase token');
      }
      return payload;
    },
  });
}

function createInMemoryRateLimiter(overrideMax?: number): OperationRateLimitConsumer {
  const counts = new Map<string, number>();
  return ({ principalId, operation, maxRequests }) => {
    const effectiveMax = overrideMax ?? maxRequests;
    const key = `${principalId}:${operation}`;
    const nextCount = (counts.get(key) ?? 0) + 1;
    counts.set(key, nextCount);
    const allowed = nextCount <= effectiveMax;
    return {
      allowed,
      remaining: Math.max(0, effectiveMax - nextCount),
      retryAfterSec: allowed ? 0 : 60,
      limit: effectiveMax,
    };
  };
}

describe('Phase 1 Release Audit — VisionBench Pro Auth & Rate Limiting', () => {
  it('blocks unauthenticated callers with 401 on all compute, PNG, export, and evaluation endpoints, and enforces per-operation rate limits', async () => {
    const { requireVerifiedFirebaseUser } = createTestAuthPair();
    const app = express();
    app.use(
      '/api/visionbench',
      createVisionBenchRouter({
        requireVerifiedUser: requireVerifiedFirebaseUser,
        consumeRateLimit: createInMemoryRateLimiter(2),
      })
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/api/visionbench`;

      // Public read-only status remains accessible
      const statusRes = await fetch(`${base}/status`);
      assert.equal(statusRes.status, 200);

      // All compute / rendering / evaluation / export endpoints must reject unauthenticated callers
      const unauthChecks: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
        { method: 'POST', path: '/generate', body: { baseSeed: 20261206, sceneCount: 2 } },
        { method: 'GET', path: '/scenes/vb-scene-001/image.png?sceneIndex=1&seed=20261206' },
        {
          method: 'POST',
          path: '/evaluate',
          body: { baseSeed: 20261206, sceneCount: 2, adapterId: 'offline-test-harness' },
        },
        {
          method: 'POST',
          path: '/demo',
          body: { baseSeed: 20261206, sceneCount: 2, adapterId: 'offline-test-harness' },
        },
        { method: 'POST', path: '/export', body: { baseSeed: 20261206, sceneCount: 2, format: 'json' } },
      ];

      for (const check of unauthChecks) {
        const res = await fetch(`${base}${check.path}`, {
          method: check.method,
          headers: check.body ? { 'Content-Type': 'application/json' } : undefined,
          body: check.body ? JSON.stringify(check.body) : undefined,
        });
        assert.equal(res.status, 401, `${check.method} ${check.path} must require verified user auth`);
      }

      // Authenticated user succeeds up to the operation rate limit (2), then receives 429
      const authHeaders = {
        Authorization: 'Bearer token-normal-user',
        'Content-Type': 'application/json',
      };
      const gen1 = await fetch(`${base}/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ baseSeed: 20261206, sceneCount: 2 }),
      });
      assert.equal(gen1.status, 200);
      assert.equal(gen1.headers.get('x-ratelimit-limit'), '2');

      const export1 = await fetch(`${base}/export`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ baseSeed: 20261206, sceneCount: 2, format: 'jsonl' }),
      });
      assert.equal(export1.status, 200);

      // 3rd compute request exceeds limit=2 -> 429
      const genLimited = await fetch(`${base}/generate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ baseSeed: 20261206, sceneCount: 2 }),
      });
      assert.equal(genLimited.status, 429);
      assert.ok(genLimited.headers.get('retry-after'));

      // Authenticated PNG render succeeds and returns real PNG signature
      const pngRes = await fetch(`${base}/scenes/vb-scene-001/image.png?sceneIndex=1&seed=20261206`, {
        headers: { Authorization: 'Bearer token-normal-user' },
      });
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get('content-type'), 'image/png');
      const pngBytes = Buffer.from(await pngRes.arrayBuffer());
      assert.deepEqual(Array.from(pngBytes.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

      // Authenticated evaluation succeeds up to evaluate limit=2, then 429
      const eval1 = await fetch(`${base}/evaluate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          baseSeed: 20261206,
          sceneCount: 2,
          adapterId: 'offline-test-harness',
          maxQuestions: 4,
        }),
      });
      assert.equal(eval1.status, 200);

      const demo1 = await fetch(`${base}/demo`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          baseSeed: 20261206,
          sceneCount: 2,
          adapterId: 'offline-test-harness',
        }),
      });
      assert.equal(demo1.status, 200);

      const evalLimited = await fetch(`${base}/evaluate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          baseSeed: 20261206,
          sceneCount: 2,
          adapterId: 'offline-test-harness',
          maxQuestions: 2,
        }),
      });
      assert.equal(evalLimited.status, 429);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Phase 1 Release Audit — GOD-X LLM Compute & Search Endpoint Protection', () => {
  it('requires verified auth and enforces rate limiting on dataset, training artifact, and knowledge search endpoints', async () => {
    const { requireVerifiedFirebaseUser } = createTestAuthPair();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/godx-llm',
      createGodxLlmRouter({
        requireVerifiedUser: requireVerifiedFirebaseUser,
        isGeminiConfigured: () => false,
        consumeRateLimit: createInMemoryRateLimiter(2),
      })
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/api/godx-llm`;

      const unauthEndpoints: Array<{ path: string; body: unknown }> = [
        { path: '/dataset/audit', body: { seed: 202601 } },
        { path: '/dataset/validate', body: { format: 'jsonl', content: '' } },
        { path: '/dataset/process', body: { records: [] } },
        { path: '/training/build-artifacts', body: { config: {} } },
        { path: '/knowledge/search', body: { query: 'OWASP' } },
      ];

      for (const ep of unauthEndpoints) {
        const res = await fetch(`${base}${ep.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ep.body),
        });
        assert.equal(res.status, 401, `POST ${ep.path} must reject unauthenticated callers with 401`);
      }

      const authHeaders = {
        Authorization: 'Bearer token-normal-user',
        'Content-Type': 'application/json',
      };

      // Authenticated dataset compute succeeds twice, then 3rd call hits 429
      const auditRes = await fetch(`${base}/dataset/audit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ seed: 202601 }),
      });
      assert.equal(auditRes.status, 200);

      const artifactsRes = await fetch(`${base}/training/build-artifacts`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ config: { baseModelId: 'qwen2.5-3b-instruct' } }),
      });
      assert.equal(artifactsRes.status, 200);

      const rateLimitedDatasetRes = await fetch(`${base}/dataset/validate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ format: 'jsonl', content: '' }),
      });
      assert.equal(rateLimitedDatasetRes.status, 429);

      // Authenticated knowledge search succeeds twice, then hits 429
      const search1 = await fetch(`${base}/knowledge/search`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ query: 'OWASP' }),
      });
      assert.equal(search1.status, 200);

      const search2 = await fetch(`${base}/knowledge/search`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ query: 'MITRE' }),
      });
      assert.equal(search2.status, 200);

      const searchLimited = await fetch(`${base}/knowledge/search`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ query: 'CVE' }),
      });
      assert.equal(searchLimited.status, 429);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Phase 1 Release Audit — Quantum Shield Public Health vs Admin Telemetry', () => {
  it('exposes minimal non-sensitive public health on /health and requires verified admin for /status and detailed snapshots', async () => {
    resetQuantumShieldForTesting();
    const shield = initializeQuantumShield({
      nodeEnv: 'development',
      kmsKeyResource:
        'projects/secret-prod-proj/locations/us-central1/keyRings/ring-1/cryptoKeys/key-1',
    });
    // Record sensitive operator audit activity before checking public /health
    shield.recordAudit({
      eventType: 'KEY_ROTATED',
      severity: 'info',
      actor: 'security.admin@example.com',
      target: 'key-v2',
      detail: 'Pre-audit rotation with operator email',
      verified: true,
    });

    const { requireVerifiedFirebaseUser, requireVerifiedAdmin } = createTestAuthPair();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/quantum-shield',
      createQuantumShieldRouter(requireVerifiedFirebaseUser, requireVerifiedAdmin)
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/api/quantum-shield`;

      // 1. Public /health must expose ONLY minimal liveness and primitive metadata
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      const healthText = JSON.stringify(healthBody);

      assert.equal(healthBody.status, 'operational');
      assert.equal(healthBody.detailedTelemetryRequiresAdmin, true);
      assert.equal('auditLog' in healthBody, false);
      assert.equal('failedAlerts' in healthBody, false);
      assert.equal('rotationHistory' in healthBody, false);
      assert.equal('agentIdentities' in healthBody, false);
      assert.equal('keyVersions' in healthBody, false);
      assert.equal('kmsResourceRef' in healthBody, false);
      assert.equal(healthText.includes('security.admin@example.com'), false);
      assert.equal(healthText.includes('secret-prod-proj'), false);

      // 2. /status requires verified admin (401 unauth, 403 normal user, 200 admin)
      const statusUnauth = await fetch(`${base}/status`);
      assert.equal(statusUnauth.status, 401);

      const statusNormal = await fetch(`${base}/status`, {
        headers: { Authorization: 'Bearer token-normal-user', 'X-Role': 'admin' },
      });
      assert.equal(statusNormal.status, 403);

      const statusAdmin = await fetch(`${base}/status`, {
        headers: { Authorization: 'Bearer token-admin-user' },
      });
      assert.equal(statusAdmin.status, 200);
      const adminSnapshot = (await statusAdmin.json()) as {
        auditLog: unknown[];
        agentIdentities: unknown[];
        cryptography: { keyManagement: { kmsResourceRef: string | null } };
      };
      assert.ok(Array.isArray(adminSnapshot.auditLog));
      assert.ok(Array.isArray(adminSnapshot.agentIdentities));
      assert.equal(
        adminSnapshot.cryptography.keyManagement.kmsResourceRef,
        'projects/secret-prod-proj/locations/us-central1/keyRings/ring-1/cryptoKeys/key-1'
      );

      // 3. Re-initialize in local dev mode (no live GCP KMS call) with operator audit telemetry,
      //    and verify /crypto/envelope-verify omits snapshot for non-admin users while including it for admins
      resetQuantumShieldForTesting();
      const devShield = initializeQuantumShield({ nodeEnv: 'development' });
      devShield.recordAudit({
        eventType: 'KEY_ROTATED',
        severity: 'info',
        actor: 'security.admin@example.com',
        target: 'key-v2',
        detail: 'Local dev rotation with operator email',
        verified: true,
      });

      const normalProofRes = await fetch(`${base}/crypto/envelope-verify`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-normal-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sampleText: 'Non-admin proof test' }),
      });
      assert.equal(normalProofRes.status, 200);
      const normalProofBody = (await normalProofRes.json()) as Record<string, unknown>;
      assert.equal(normalProofBody.ok, true);
      assert.equal('snapshot' in normalProofBody, false);
      assert.equal(JSON.stringify(normalProofBody).includes('security.admin@example.com'), false);

      const adminProofRes = await fetch(`${base}/crypto/envelope-verify`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-admin-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sampleText: 'Admin proof test' }),
      });
      assert.equal(adminProofRes.status, 200);
      const adminProofBody = (await adminProofRes.json()) as {
        ok: boolean;
        snapshot?: { auditLog: unknown[] };
      };
      assert.equal(adminProofBody.ok, true);
      assert.ok(adminProofBody.snapshot && Array.isArray(adminProofBody.snapshot.auditLog));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      resetQuantumShieldForTesting();
    }
  });
});

describe('Phase 1 Release Audit — Kaggle Webhook Raw-Body HMAC & Replay Security', () => {
  it('requires X-GOD-Signature over exact raw bytes, rejects missing/invalid/canonical-mismatched/replayed signatures, and accepts valid raw-byte signatures', async () => {
    resetQuantumShieldForTesting();
    initializeQuantumShield({ nodeEnv: 'development' });

    const { requireVerifiedAdmin } = createTestAuthPair();
    const prevIngestToken = process.env.GOD_INGEST_TOKEN;
    const prevStrictReplay = process.env.GOD_INGEST_STRICT_REPLAY;
    process.env.GOD_INGEST_TOKEN = 'phase1-audit-kaggle-secret-token';
    delete process.env.GOD_INGEST_STRICT_REPLAY; // default strict = true

    const app = express();
    app.use('/api/integrations/kaggle', createKaggleRouter(requireVerifiedAdmin));

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const testNonce = crypto.randomUUID().slice(0, 8);
    const makePayload = (suffix: string) => ({
      runId: `kgl-audit-${testNonce}-${suffix}`,
      experimentName: 'Raw Body HMAC Verification',
      notebookSlug: 'god-x/raw-hmac-test',
      modelName: 'xgboost-2.1',
      framework: 'xgboost',
      status: 'completed',
      datasetProvenance: {
        datasetRef: 'god-x/audit-ds',
        version: 'v1',
        sourceUrl: 'https://www.kaggle.com/datasets/god-x/audit-ds',
      },
      metrics: { f1: 0.95 },
      resultSummary: 'Verified raw-byte webhook payload.',
    });

    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/api/integrations/kaggle/runs`;
      const secret = process.env.GOD_INGEST_TOKEN!;
      const tsSec = String(Math.floor(Date.now() / 1000));

      // 1. Missing X-GOD-Signature under strict mode MUST be rejected with 401
      const missingSigRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': `req-missing-${crypto.randomUUID()}`,
        },
        body: JSON.stringify(makePayload('missing-sig')),
      });
      assert.equal(missingSigRes.status, 401);

      // 2. Invalid X-GOD-Signature MUST be rejected with 401
      const invalidSigRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': `req-invalid-${crypto.randomUUID()}`,
          'X-GOD-Signature': `sha384=${'0'.repeat(96)}`,
        },
        body: JSON.stringify(makePayload('invalid-sig')),
      });
      assert.equal(invalidSigRes.status, 401);

      // 3. Signature computed over canonical JSON instead of exact raw wire bytes MUST fail (401)
      const canonicalMismatchObj = makePayload('raw-mismatch');
      const prettyRawWireBody = JSON.stringify(canonicalMismatchObj, null, 2);
      const reqIdMismatch = `req-mismatch-${crypto.randomUUID()}`;
      const canonicalOnlySig = `sha384=${crypto
        .createHmac('sha384', secret)
        .update(`${tsSec}.${reqIdMismatch}.${canonicalizeJson(canonicalMismatchObj)}`)
        .digest('hex')}`;
      const mismatchRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': reqIdMismatch,
          'X-GOD-Signature': canonicalOnlySig,
        },
        body: prettyRawWireBody,
      });
      assert.equal(
        mismatchRes.status,
        401,
        'HMAC must verify original raw request bytes, not re-serialized parsed JSON'
      );

      // 4. Valid HMAC over exact raw bytes (including pretty whitespace!) MUST succeed (202)
      const validObj = makePayload('valid-raw');
      const validRawWireBody = JSON.stringify(validObj, null, 2);
      const reqIdValid = `req-valid-${crypto.randomUUID()}`;
      const validRawSig = `sha384=${crypto
        .createHmac('sha384', secret)
        .update(`${tsSec}.${reqIdValid}.`, 'utf8')
        .update(Buffer.from(validRawWireBody, 'utf8'))
        .digest('hex')}`;

      const validRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': reqIdValid,
          'X-GOD-Signature': validRawSig,
        },
        body: validRawWireBody,
      });
      assert.equal(validRes.status, 202);

      // 5. Replaying the exact signed request MUST be rejected with 409
      const replayRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': reqIdValid,
          'X-GOD-Signature': validRawSig,
        },
        body: validRawWireBody,
      });
      assert.equal(replayRes.status, 409);

      // 6. Unprefixed raw hex HMAC (backward-compatible format) over exact raw bytes MUST succeed (202)
      const unprefixedObj = makePayload('valid-hex-only');
      const unprefixedRaw = JSON.stringify(unprefixedObj);
      const reqIdHex = `req-hex-${crypto.randomUUID()}`;
      const hexOnlySig = crypto
        .createHmac('sha384', secret)
        .update(`${tsSec}.${reqIdHex}.${unprefixedRaw}`, 'utf8')
        .digest('hex');

      const hexOkRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': reqIdHex,
          'X-GOD-Signature': hexOnlySig,
        },
        body: unprefixedRaw,
      });
      assert.equal(hexOkRes.status, 202);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevIngestToken === undefined) {
        delete process.env.GOD_INGEST_TOKEN;
      } else {
        process.env.GOD_INGEST_TOKEN = prevIngestToken;
      }
      if (prevStrictReplay === undefined) {
        delete process.env.GOD_INGEST_STRICT_REPLAY;
      } else {
        process.env.GOD_INGEST_STRICT_REPLAY = prevStrictReplay;
      }
      resetQuantumShieldForTesting();
      await db
        .delete(kaggleStagedRuns)
        .where(like(kaggleStagedRuns.runId, `kgl-audit-${testNonce}-%`));
      await db
        .delete(kaggleAuditEvents)
        .where(like(kaggleAuditEvents.runId, `kgl-audit-${testNonce}-%`));
    }
  });
});

describe('Phase 1 Release Audit — Quantum Shield Agent Identity Expiration Enforcement', () => {
  it('blocks signing and verifying agent messages and release manifests once the agent identity expires', async () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    await engine.hydrateFromStore({ verifyKms: false });

    const snap = engine.getStatusSnapshot();
    const secAgent = snap.agentIdentities.find((a) => a.agentId === 'security_agent');
    assert.ok(secAgent, 'security_agent identity must exist');
    const identityExpiresMs = Date.parse(secAgent.expiresAt);
    const afterIdentityExpiryMs = identityExpiresMs + 5_000;

    // 1. Sign a message just before identity expiry with a message TTL extending past identity expiry
    const signedBeforeExpiry = await engine.signAgentMessageAsync({
      agentId: 'security_agent',
      audience: 'god_commander',
      payload: { check: 'expiry-enforcement' },
      ttlSeconds: 3600,
      nowMs: identityExpiresMs - 10_000,
    });
    assert.ok(
      Date.parse(signedBeforeExpiry.expiresAt) > afterIdentityExpiryMs,
      'message TTL extends past identity expiry to specifically test identity expiry enforcement'
    );

    // 2. Verification MUST fail once nowMs passes identity.expiresAt (sync & async)
    const syncVerifyExpired = engine.verifyAgentMessage(signedBeforeExpiry, {
      enforceReplayProtection: false,
      nowMs: afterIdentityExpiryMs,
    });
    assert.equal(syncVerifyExpired.valid, false);
    assert.match(syncVerifyExpired.reason || '', /identity.*expired/i);

    const asyncVerifyExpired = await engine.verifyAgentMessageAsync(signedBeforeExpiry, {
      enforceReplayProtection: false,
      nowMs: afterIdentityExpiryMs,
    });
    assert.equal(asyncVerifyExpired.valid, false);
    assert.match(asyncVerifyExpired.reason || '', /expired/i);

    // 3. Signing MUST throw (no silent auto-rotation!) once identity is expired (sync & async)
    assert.throws(
      () =>
        engine.signAgentMessage({
          agentId: 'security_agent',
          audience: 'god_commander',
          payload: { attempt: 'expired-sync-sign' },
          nowMs: afterIdentityExpiryMs,
        }),
      /expired/i
    );

    await assert.rejects(
      () =>
        engine.signAgentMessageAsync({
          agentId: 'security_agent',
          audience: 'god_commander',
          payload: { attempt: 'expired-async-sign' },
          nowMs: afterIdentityExpiryMs,
        }),
      /expired/i
    );

    // 4. Release manifest signing & verification MUST enforce signer identity expiration
    const commander = snap.agentIdentities.find((a) => a.agentId === 'god_commander');
    assert.ok(commander);
    const commanderExpiryMs = Date.parse(commander.expiresAt);
    const afterCommanderExpiryMs = commanderExpiryMs + 10_000;
    const artifact = Buffer.from('god-x-v0.1.0-artifact', 'utf8');

    const manifest = engine.signReleaseManifest({
      releaseVersion: 'v0.1.0',
      artifactName: 'god-x.tar.gz',
      artifactContent: artifact,
      signerAgentId: 'god_commander',
      nowMs: commanderExpiryMs - 60_000,
    });
    assert.equal(
      engine.verifyReleaseManifest(manifest, artifact, { nowMs: commanderExpiryMs - 30_000 }).valid,
      true
    );

    // Verification fails once signer identity has expired
    const expiredManifestCheck = engine.verifyReleaseManifest(manifest, artifact, {
      nowMs: afterCommanderExpiryMs,
    });
    assert.equal(expiredManifestCheck.valid, false);
    assert.match(expiredManifestCheck.reason || '', /expired/i);

    // Signing fails once signer identity has expired
    assert.throws(
      () =>
        engine.signReleaseManifest({
          releaseVersion: 'v0.1.0',
          artifactName: 'god-x.tar.gz',
          artifactContent: artifact,
          signerAgentId: 'god_commander',
          nowMs: afterCommanderExpiryMs,
        }),
      /expired/i
    );

    // 5. Re-issuing the identity explicitly restores signing & verification with a fresh TTL
    const reissued = await engine.issueAgentIdentityAsync(
      secAgent.agentId,
      secAgent.agentName,
      secAgent.permissions,
      'security.admin@example.com',
      'Reissue after expiration'
    );
    assert.ok(Date.parse(reissued.expiresAt) >= Date.now() + (AGENT_CREDENTIAL_TTL_SECONDS - 60) * 1000);
    const freshMsg = await engine.signAgentMessageAsync({
      agentId: 'security_agent',
      audience: 'god_commander',
      payload: { check: 'post-reissue' },
    });
    const freshVerify = await engine.verifyAgentMessageAsync(freshMsg, {
      enforceReplayProtection: true,
    });
    assert.equal(freshVerify.valid, true);
  });
});
