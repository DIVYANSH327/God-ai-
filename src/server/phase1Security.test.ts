import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import {
  createAuthMiddlewares,
  evaluateVerifiedAdminClaims,
  type VerifiedTokenPayload,
} from './authMiddleware.ts';
import { createKaggleRouter } from './kaggleRoutes.ts';
import {
  canonicalizeJson,
  initializeQuantumShield,
  resetQuantumShieldForTesting,
} from './quantumShieldCrypto.ts';
import { createQuantumShieldRouter } from './quantumShieldRoutes.ts';

function runServerSubprocess(envOverrides: Record<string, string | undefined>): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }

    const child = spawn(process.execPath, ['server.ts'], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(
          `Server did not exit fail-closed within timeout.\nstdout:\n${stdout}\nstderr:\n${stderr}`
        )
      );
    }, 8000);

    child.on('exit', (exitCode, signal) => {
      clearTimeout(timeout);
      resolve({ exitCode, signal, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

const STANDALONE_ENV_RESET: Record<string, undefined> = {
  K_SERVICE: undefined,
  K_REVISION: undefined,
  CLOUD_RUN_JOB: undefined,
  GOOGLE_CLOUD_WORKSTATIONS: undefined,
  GOD_REQUIRE_CLOUD_KMS: undefined,
};

describe('Phase 1 Remediation — V-02 Production KMS Fail-Closed Startup', () => {
  it('exits non-zero before binding HTTP port when NODE_ENV=production and GOD_KMS_KEY_RESOURCE is missing', async () => {
    const port = 3981;
    const result = await runServerSubprocess({
      ...STANDALONE_ENV_RESET,
      NODE_ENV: 'production',
      PORT: String(port),
      GOD_KMS_KEY_RESOURCE: '',
    });

    assert.notEqual(result.exitCode, 0, 'production server must exit with non-zero status');
    assert.match(result.stderr, /GOD_KMS_KEY_RESOURCE/i);
    assert.doesNotMatch(result.stdout, /server listening on/i);

    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/system/info`));
  });

  it('exits non-zero before binding HTTP port when NODE_ENV=production and GOD_KMS_KEY_RESOURCE is invalid', async () => {
    const port = 3982;
    const result = await runServerSubprocess({
      ...STANDALONE_ENV_RESET,
      NODE_ENV: 'production',
      PORT: String(port),
      GOD_KMS_KEY_RESOURCE: 'invalid-kms-resource-string',
    });

    assert.notEqual(result.exitCode, 0, 'production server must reject malformed KMS resource');
    assert.match(result.stderr, /Invalid GOD_KMS_KEY_RESOURCE/i);
    assert.doesNotMatch(result.stdout, /server listening on/i);

    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/system/info`));
  });

  it('cannot be bypassed in production via legacy GOD_SHIELD_ALLOW_LOCAL_DEV_KEK env flag', async () => {
    const port = 3983;
    const result = await runServerSubprocess({
      ...STANDALONE_ENV_RESET,
      NODE_ENV: 'production',
      PORT: String(port),
      GOD_KMS_KEY_RESOURCE: '',
      GOD_SHIELD_ALLOW_LOCAL_DEV_KEK: 'true',
    });

    assert.notEqual(result.exitCode, 0, 'production fail-closed must not allow env bypass');
    assert.match(result.stderr, /GOD_KMS_KEY_RESOURCE/i);
    assert.doesNotMatch(result.stdout, /server listening on/i);
  });

  it('exits non-zero in managed Cloud Run when GOD_REQUIRE_CLOUD_KMS=true and GOD_KMS_KEY_RESOURCE is missing', async () => {
    const port = 3984;
    const result = await runServerSubprocess({
      NODE_ENV: 'production',
      PORT: String(port),
      K_SERVICE: 'copnative',
      K_REVISION: 'copnative-test-001',
      GOD_KMS_KEY_RESOURCE: '',
      GOD_REQUIRE_CLOUD_KMS: 'true',
    });

    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /GOD_KMS_KEY_RESOURCE/i);
    assert.doesNotMatch(result.stdout, /server listening on/i);
  });

  it('exits non-zero in managed Cloud Run when GOD_KMS_KEY_RESOURCE is invalid', async () => {
    const port = 3985;
    const result = await runServerSubprocess({
      NODE_ENV: 'production',
      PORT: String(port),
      K_SERVICE: 'copnative',
      K_REVISION: 'copnative-test-002',
      GOD_KMS_KEY_RESOURCE: 'invalid-kms-resource-string',
    });

    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /Invalid GOD_KMS_KEY_RESOURCE/i);
    assert.doesNotMatch(result.stdout, /server listening on/i);
  });

  it('boots cleanly in managed Cloud Run without GOD_KMS_KEY_RESOURCE when durable Postgres socket is available and reports cloudKmsConfigured=false', async (t) => {
    if (!process.env.SQL_HOST?.startsWith('/app/cloudsql/')) {
      t.skip('No /app/cloudsql/ Cloud SQL proxy socket in this environment');
      return;
    }

    const port = 3986;
    const child = spawn(process.execPath, ['server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        K_SERVICE: 'copnative',
        K_REVISION: 'copnative-test-003',
        GOD_KMS_KEY_RESOURCE: '',
        GOD_REQUIRE_CLOUD_KMS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for server to bind.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        }, 12_000);

        child.stdout.on('data', () => {
          if (stdout.includes(`:${port}`)) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.on('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`Server exited prematurely with code ${code}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        });
      });

      assert.match(stderr, /GOD_KMS_KEY_RESOURCE is not configured/i);

      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { ok: boolean; status: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.status, 'ready');

      const qsHealthRes = await fetch(`http://127.0.0.1:${port}/api/quantum-shield/health`);
      assert.equal(qsHealthRes.status, 200);
      const qsHealthBody = (await qsHealthRes.json()) as {
        cloudKmsConfigured: boolean;
        durableSharedStateEnabled: boolean;
      };
      assert.equal(qsHealthBody.cloudKmsConfigured, false);
      assert.equal(qsHealthBody.durableSharedStateEnabled, true);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.on('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  });
});

describe('Phase 1 Remediation — V-03 Server-Side Verified Admin Authorization', () => {
  it('evaluates verified admin claims strictly with deny-by-default semantics', () => {
    // Deny by default for regular verified user
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'user-1', email: 'regular@example.com', email_verified: true },
        {}
      ),
      { isAdmin: false }
    );

    // Unverified email is denied even with admin claim or allowlist match
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'user-2', email: 'admin@example.com', email_verified: false, admin: true },
        { GOD_ADMIN_EMAILS: 'admin@example.com', GOD_ADMIN_UIDS: 'user-2' }
      ),
      { isAdmin: false }
    );

    // Verified Firebase custom claims grant admin
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'admin-1', email: 'sec@example.com', email_verified: true, admin: true },
        {}
      ),
      { isAdmin: true, adminSource: 'firebase_custom_claim' }
    );
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'admin-2', email: 'sec2@example.com', email_verified: true, role: 'security_admin' },
        {}
      ),
      { isAdmin: true, adminSource: 'firebase_custom_claim' }
    );
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'admin-3', email: 'sec3@example.com', email_verified: true, roles: ['viewer', 'admin'] },
        {}
      ),
      { isAdmin: true, adminSource: 'firebase_custom_claim' }
    );

    // Server-side allowlist grants admin for verified email/UID
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'ops-1', email: 'OPS@Example.com', email_verified: true },
        { GOD_ADMIN_EMAILS: 'ops@example.com,other@example.com' }
      ),
      { isAdmin: true, adminSource: 'server_env_allowlist' }
    );
    assert.deepEqual(
      evaluateVerifiedAdminClaims(
        { uid: 'ops-uid-99', email: 'anyone@example.com', email_verified: true },
        { GOD_ADMIN_UIDS: 'ops-uid-99' }
      ),
      { isAdmin: true, adminSource: 'server_env_allowlist' }
    );
  });

  it('enforces 401/403/200 across all protected Quantum Shield and Kaggle endpoints and ignores client role spoofing', async () => {
    resetQuantumShieldForTesting();
    initializeQuantumShield({ nodeEnv: 'development' });

    const tokenDirectory: Record<string, VerifiedTokenPayload> = {
      'token-unverified': {
        uid: 'uid-unverified',
        email: 'unverified@example.com',
        email_verified: false,
        admin: true,
      },
      'token-normal-user': {
        uid: 'uid-normal-1',
        email: 'normal.user@example.com',
        email_verified: true,
      },
      'token-claim-admin': {
        uid: 'uid-claim-admin',
        email: 'claim.admin@example.com',
        email_verified: true,
        admin: true,
      },
      'token-env-admin': {
        uid: 'uid-env-admin',
        email: 'env.admin@example.com',
        email_verified: true,
      },
    };

    const { requireVerifiedFirebaseUser, requireVerifiedAdmin } = createAuthMiddlewares({
      verifyIdToken: async (token: string) => {
        const payload = tokenDirectory[token];
        if (!payload) {
          throw new Error('Invalid Firebase token');
        }
        return payload;
      },
      env: {
        GOD_ADMIN_EMAILS: 'env.admin@example.com',
      },
    });

    const app = express();
    const prevIngestToken = process.env.GOD_INGEST_TOKEN;
    process.env.GOD_INGEST_TOKEN = 'phase1-test-kaggle-secret';

    app.use('/api/integrations/kaggle', createKaggleRouter(requireVerifiedAdmin));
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
      const base = `http://127.0.0.1:${port}`;

      // Stage one valid Kaggle webhook run so /staged and /staged/:runId/ack have a live target
      const runId = `phase1-run-${crypto.randomUUID().slice(0, 8)}`;
      const kaggleBody = {
        runId,
        experimentName: 'Phase 1 RBAC Verification Run',
        notebookSlug: 'god-x/rbac-test',
        modelName: 'gemini-test',
        framework: 'pytorch',
        status: 'completed',
        datasetProvenance: {
          datasetRef: 'god-x/audit-benchmark-v1',
          version: '1.0',
          sourceUrl: 'https://www.kaggle.com/datasets/god-x/audit-benchmark-v1',
        },
        metrics: { accuracy: 0.99 },
        resultSummary: 'Verified Kaggle run staged for Phase 1 RBAC audit testing.',
      };
      const tsSec = String(Math.floor(Date.now() / 1000));
      const reqId = `req-${crypto.randomUUID()}`;
      const rawBody = JSON.stringify(kaggleBody);
      const sig = `sha384=${crypto
        .createHmac('sha384', process.env.GOD_INGEST_TOKEN)
        .update(`${tsSec}.${reqId}.${rawBody}`)
        .digest('hex')}`;

      const stageResp = await fetch(`${base}/api/integrations/kaggle/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.GOD_INGEST_TOKEN}`,
          'X-GOD-Timestamp': tsSec,
          'X-GOD-Request-Id': reqId,
          'X-GOD-Signature': sig,
        },
        body: rawBody,
      });
      assert.equal(stageResp.status, 202, 'staging a Kaggle run must succeed');

      const protectedChecks: Array<{
        name: string;
        method: 'GET' | 'POST';
        path: string;
        body?: Record<string, unknown>;
      }> = [
        {
          name: 'key rotation',
          method: 'POST',
          path: '/api/quantum-shield/keys/rotate',
          body: { reason: 'RBAC test rotation' },
        },
        {
          name: 'key revocation',
          method: 'POST',
          path: '/api/quantum-shield/keys/revoke',
          body: { version: 1, reason: 'RBAC test revoke' },
        },
        {
          name: 'agent revocation',
          method: 'POST',
          path: '/api/quantum-shield/agents/revoke',
          body: { agentId: 'security_agent', reason: 'RBAC test revoke' },
        },
        {
          name: 'agent reissuance',
          method: 'POST',
          path: '/api/quantum-shield/agents/reissue',
          body: { agentId: 'security_agent' },
        },
        {
          name: 'Kaggle staged queue read',
          method: 'GET',
          path: '/api/integrations/kaggle/staged',
        },
        {
          name: 'Kaggle staged queue ack',
          method: 'POST',
          path: `/api/integrations/kaggle/staged/${encodeURIComponent(runId)}/ack`,
          body: {},
        },
      ];

      for (const check of protectedChecks) {
        // 1. Unauthenticated -> 401
        const unauthRes = await fetch(`${base}${check.path}`, {
          method: check.method,
          headers: check.body ? { 'Content-Type': 'application/json' } : undefined,
          body: check.body ? JSON.stringify(check.body) : undefined,
        });
        assert.equal(
          unauthRes.status,
          401,
          `${check.name} must reject unauthenticated callers with 401`
        );

        // 2. Invalid token -> 401
        const invalidRes = await fetch(`${base}${check.path}`, {
          method: check.method,
          headers: {
            Authorization: 'Bearer invalid-forged-jwt',
            ...(check.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: check.body ? JSON.stringify(check.body) : undefined,
        });
        assert.equal(invalidRes.status, 401, `${check.name} must reject invalid tokens with 401`);

        // 3. Unverified email even with admin claim -> 403
        const unverifiedRes = await fetch(`${base}${check.path}`, {
          method: check.method,
          headers: {
            Authorization: 'Bearer token-unverified',
            ...(check.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: check.body ? JSON.stringify(check.body) : undefined,
        });
        assert.equal(
          unverifiedRes.status,
          403,
          `${check.name} must reject unverified emails with 403`
        );

        // 4. Normal user -> 403
        const normalRes = await fetch(`${base}${check.path}`, {
          method: check.method,
          headers: {
            Authorization: 'Bearer token-normal-user',
            ...(check.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: check.body ? JSON.stringify(check.body) : undefined,
        });
        assert.equal(normalRes.status, 403, `${check.name} must reject normal users with 403`);

        // 5. Normal user spoofing frontend role headers/body/query -> MUST STILL BE 403
        const spoofedBody = check.body
          ? { ...check.body, role: 'admin', isAdmin: true, admin: true }
          : undefined;
        const spoofRes = await fetch(`${base}${check.path}?role=admin&isAdmin=true`, {
          method: check.method,
          headers: {
            Authorization: 'Bearer token-normal-user',
            'X-Role': 'admin',
            'X-User-Role': 'security_admin',
            'X-Admin': 'true',
            ...(spoofedBody ? { 'Content-Type': 'application/json' } : {}),
          },
          body: spoofedBody ? JSON.stringify(spoofedBody) : undefined,
        });
        assert.equal(
          spoofRes.status,
          403,
          `${check.name} must ignore client-supplied role values and return 403`
        );
      }

      // 6. Verified administrator via Firebase custom claim -> 200 on all protected endpoints
      const rotateOk = await fetch(`${base}/api/quantum-shield/keys/rotate`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-claim-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Authorized claim-admin rotation' }),
      });
      assert.equal(rotateOk.status, 200, 'verified claim admin must be allowed to rotate keys');

      const revokeKeyOk = await fetch(`${base}/api/quantum-shield/keys/revoke`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-env-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ version: 1, reason: 'Authorized env-admin revoke' }),
      });
      assert.equal(revokeKeyOk.status, 200, 'verified allowlist admin must be allowed to revoke keys');

      const revokeAgentOk = await fetch(`${base}/api/quantum-shield/agents/revoke`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-claim-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agentId: 'security_agent', reason: 'Admin drill' }),
      });
      assert.equal(revokeAgentOk.status, 200, 'verified admin must be allowed to revoke agent');

      const reissueAgentOk = await fetch(`${base}/api/quantum-shield/agents/reissue`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-env-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agentId: 'security_agent' }),
      });
      assert.equal(reissueAgentOk.status, 200, 'verified admin must be allowed to reissue agent');

      const stagedReadOk = await fetch(`${base}/api/integrations/kaggle/staged`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token-claim-admin' },
      });
      assert.equal(stagedReadOk.status, 200, 'verified admin must be allowed to read Kaggle staged queue');
      const stagedPayload = (await stagedReadOk.json()) as { stagedRuns: Array<{ runId: string }> };
      assert.ok(stagedPayload.stagedRuns.some((r) => r.runId === runId));

      const stagedAckOk = await fetch(
        `${base}/api/integrations/kaggle/staged/${encodeURIComponent(runId)}/ack`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer token-env-admin' },
        }
      );
      assert.equal(stagedAckOk.status, 200, 'verified admin must be allowed to ack Kaggle staged run');

      // 7. Non-admin verified user can still run non-destructive Quantum Shield verification proofs
      const envelopeVerifyOk = await fetch(`${base}/api/quantum-shield/crypto/envelope-verify`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-normal-user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sampleText: 'Normal user verification check' }),
      });
      assert.equal(
        envelopeVerifyOk.status,
        200,
        'normal verified user must retain access to non-admin crypto verification endpoints'
      );
    } finally {
      server.close();
      if (prevIngestToken === undefined) {
        delete process.env.GOD_INGEST_TOKEN;
      } else {
        process.env.GOD_INGEST_TOKEN = prevIngestToken;
      }
      resetQuantumShieldForTesting();
    }
  });
});
