import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { Pool, type PoolClient, type QueryResult } from 'pg';
import { QuantumShieldEngine } from '../quantumShieldCrypto.ts';
import { DevelopmentSecurityStateRepository } from './developmentSecurityStateRepository.ts';
import {
  FirestoreSecurityStateRepository,
  type FirestoreClientLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreTransactionLike,
} from './firestoreSecurityStateRepository.ts';
import {
  PostgresSecurityStateRepository,
  type PgQueryable,
} from './postgresSecurityStateRepository.ts';
import { createSecurityStateStore } from './securityStateRepository.ts';

const HAS_LIVE_POSTGRES = Boolean(
  process.env.DATABASE_URL?.trim() ||
    (process.env.SQL_HOST?.trim() && process.env.SQL_DB_NAME?.trim() && process.env.SQL_USER?.trim())
);

function createLivePgPool(): Pool {
  if (process.env.DATABASE_URL?.trim()) {
    return new Pool({ connectionString: process.env.DATABASE_URL.trim(), max: 6 });
  }
  return new Pool({
    host: process.env.SQL_HOST,
    database: process.env.SQL_DB_NAME,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    port: Number(process.env.SQL_PORT) || 5432,
    max: 6,
  });
}

async function clearQuantumShieldTables(pool: Pool): Promise<void> {
  const tables = [
    'qs_key_versions',
    'qs_key_revocations',
    'qs_key_rotation_events',
    'qs_agent_identities',
    'qs_agent_key_history',
    'qs_replay_nonces',
    'qs_rate_limits',
    'qs_audit_events',
  ];
  for (const table of tables) {
    await pool.query(`DELETE FROM ${table}`);
  }
}

function createTransactionalMockFirestore(options?: {
  failWithError?: Error;
}): FirestoreClientLike {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const makeSnap = (data: Record<string, unknown> | undefined): FirestoreDocSnapshotLike => ({
    exists: data !== undefined,
    data: () => (data ? structuredClone(data) : undefined),
  });

  const makeRef = (colName: string, docId: string): FirestoreDocRefLike => ({
    get: async () => {
      if (options?.failWithError) throw options.failWithError;
      return makeSnap(getCol(colName).get(docId));
    },
    set: async (data: Record<string, unknown>, setOpts?: { merge?: boolean }) => {
      if (options?.failWithError) throw options.failWithError;
      const col = getCol(colName);
      if (setOpts?.merge && col.has(docId)) {
        col.set(docId, { ...col.get(docId)!, ...structuredClone(data) });
      } else {
        col.set(docId, structuredClone(data));
      }
    },
    update: async (data: Record<string, unknown>) => {
      if (options?.failWithError) throw options.failWithError;
      const col = getCol(colName);
      col.set(docId, { ...(col.get(docId) || {}), ...structuredClone(data) });
    },
    delete: async () => {
      if (options?.failWithError) throw options.failWithError;
      getCol(colName).delete(docId);
    },
  });

  // Simple serialized promise chain to guarantee atomic transaction semantics in mock
  let txQueue = Promise.resolve();

  return {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      get: async () => {
        if (options?.failWithError) throw options.failWithError;
        const docs = Array.from(getCol(colName).entries()).map(([id, data]) => ({
          id,
          data: () => structuredClone(data),
        }));
        return { docs };
      },
    }),
    runTransaction: async <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> => {
      if (options?.failWithError) throw options.failWithError;
      const run = txQueue.then(async () => {
        const pendingWrites: Array<() => Promise<unknown>> = [];
        const tx: FirestoreTransactionLike = {
          get: (ref: FirestoreDocRefLike) => ref.get(),
          set: (
            ref: FirestoreDocRefLike,
            data: Record<string, unknown>,
            opts?: { merge?: boolean }
          ) => {
            pendingWrites.push(() => ref.set(data, opts));
          },
          update: (ref: FirestoreDocRefLike, data: Record<string, unknown>) => {
            pendingWrites.push(() => ref.update(data));
          },
          delete: (ref: FirestoreDocRefLike) => {
            pendingWrites.push(() => ref.delete());
          },
        };
        const result = await fn(tx);
        for (const write of pendingWrites) {
          await write();
        }
        return result;
      });
      txQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

function runServerProcess(envOverrides: Record<string, string | undefined>): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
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
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 10_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ============================================================================
// 1. Production Fail-Closed Guards (V-04)
// ============================================================================

test('V-04 Production Fail-Closed: DevelopmentSecurityStateRepository throws in NODE_ENV=production', () => {
  assert.throws(
    () => new DevelopmentSecurityStateRepository({ nodeEnv: 'production' }),
    /forbidden in production/i
  );
});

test('V-04 Production Fail-Closed: createSecurityStateStore refuses silent memory fallback in production', () => {
  assert.throws(
    () => createSecurityStateStore({ nodeEnv: 'production', env: {} }),
    /No durable shared security state store is configured for production/i
  );
  assert.throws(
    () =>
      createSecurityStateStore({
        nodeEnv: 'production',
        env: { GOD_SECURITY_STATE_BACKEND: 'development_memory' },
      }),
    /Refusing to start in production with development_memory/i
  );
});

test('V-04 Production Startup Subprocess: exits non-zero if GOD_SECURITY_STATE_BACKEND=development_memory', async () => {
  const validKms =
    'projects/god-x-prod/locations/asia-southeast1/keyRings/god-ring/cryptoKeys/god-envelope-key';
  const res = await runServerProcess({
    NODE_ENV: 'production',
    PORT: '39991',
    GOD_KMS_KEY_RESOURCE: validKms,
    GOD_SECURITY_STATE_BACKEND: 'development_memory',
  });
  assert.notEqual(res.code, 0, 'Production server must fail closed when memory backend is requested');
  assert.match(res.stderr, /development_memory|durable shared security state store/i);
});

test('V-04 Production Startup Subprocess: exits non-zero if durable store env is completely absent', async () => {
  const validKms =
    'projects/god-x-prod/locations/asia-southeast1/keyRings/god-ring/cryptoKeys/god-envelope-key';
  const res = await runServerProcess({
    NODE_ENV: 'production',
    PORT: '39992',
    GOD_KMS_KEY_RESOURCE: validKms,
    GOD_SECURITY_STATE_BACKEND: undefined,
    DATABASE_URL: undefined,
    SQL_HOST: undefined,
    SQL_DB_NAME: undefined,
    SQL_USER: undefined,
    SQL_PASSWORD: undefined,
    FIRESTORE_EMULATOR_HOST: undefined,
  });
  assert.notEqual(res.code, 0, 'Production server must fail closed when no durable store is configured');
  assert.match(res.stderr, /durable shared security state store/i);
});

// ============================================================================
// 2. Real Live PostgreSQL Integration Tests (Provisioned Cloud SQL)
// ============================================================================

test(
  'V-04 Live PostgreSQL Integration: key version persistence, concurrent rotation, restart recovery, and multi-instance revocation',
  { skip: !HAS_LIVE_POSTGRES },
  async () => {
    const pool = createLivePgPool();
    const sharedMasterSeed = crypto.randomBytes(32).toString('hex');

    try {
      await clearQuantumShieldTables(pool);

      const storeA = new PostgresSecurityStateRepository({ pool });
      const storeB = new PostgresSecurityStateRepository({ pool });

      const health = await storeA.healthCheck();
      assert.equal(health.ok, true);

      // Instance A initializes and encrypts under v1
      const instanceA = new QuantumShieldEngine({
        nodeEnv: 'development',
        masterSeedHex: sharedMasterSeed,
        stateStore: storeA,
      });
      await instanceA.hydrateFromStore({ verifyKms: false });

      const envV1 = await instanceA.encryptEnvelope({
        plaintext: 'classified-record-v1',
        domain: 'audit-persistence',
        aadContext: 'tenant:pg-test',
      });
      assert.equal(envV1.keyVersion, 1);

      // Instance B starts independently against same PostgreSQL database
      const instanceB = new QuantumShieldEngine({
        nodeEnv: 'development',
        masterSeedHex: sharedMasterSeed,
        stateStore: storeB,
      });
      await instanceB.hydrateFromStore({ verifyKms: false });

      // Concurrent key rotations across Instance A and Instance B must serialize cleanly via advisory lock
      const [rot1, rot2, rot3] = await Promise.all([
        instanceA.rotateDataKeyAsync('admin-a@god-x.dev', 'Concurrent rotation 1'),
        instanceB.rotateDataKeyAsync('admin-b@god-x.dev', 'Concurrent rotation 2'),
        instanceA.rotateDataKeyAsync('admin-a@god-x.dev', 'Concurrent rotation 3'),
      ]);

      const rotatedVersions = [rot1.version, rot2.version, rot3.version].sort((a, b) => a - b);
      assert.deepEqual(rotatedVersions, [2, 3, 4], 'Concurrent rotations must assign unique sequential versions');

      // Simulate full process restart: brand new Instance C reading PostgreSQL
      const storeC = new PostgresSecurityStateRepository({ pool });
      const instanceC = new QuantumShieldEngine({
        nodeEnv: 'development',
        masterSeedHex: sharedMasterSeed,
        stateStore: storeC,
      });
      await instanceC.hydrateFromStore({ verifyKms: false });

      const snapC = await instanceC.getStatusSnapshotAsync();
      assert.equal(snapC.cryptography.keyManagement.activeKeyVersion, 4);
      assert.equal(snapC.keyVersions.length, 4);
      assert.equal(snapC.recovery.durableStateBackend, 'postgres');
      assert.equal(snapC.recovery.durableSharedStateEnabled, true);

      // Historical envelope v1 is still decryptable on Instance C prior to revocation
      const decryptedV1 = await instanceC.decryptEnvelope({
        envelope: envV1,
        aadContext: 'tenant:pg-test',
      });
      assert.equal(decryptedV1, 'classified-record-v1');

      // Instance B revokes v1 -> Instance A must immediately reject v1 decryption!
      const revResult = await instanceB.revokeKeyVersionAsync({
        version: 1,
        actor: 'sec-admin@god-x.dev',
        reason: 'Cross-instance revocation persistence test',
        isVerifiedAdmin: true,
      });
      assert.equal(revResult.revokedVersion.status, 'revoked');
      assert.equal(revResult.revocationRecord.versionId, 1);

      await assert.rejects(
        () =>
          instanceA.decryptEnvelope({
            envelope: envV1,
            aadContext: 'tenant:pg-test',
          }),
        /revoked/i,
        'Instance A must immediately honor revocation recorded by Instance B'
      );

      // Restart Instance D -> revocation of v1 MUST still persist
      const instanceD = new QuantumShieldEngine({
        nodeEnv: 'development',
        masterSeedHex: sharedMasterSeed,
        stateStore: new PostgresSecurityStateRepository({ pool }),
      });
      await instanceD.hydrateFromStore({ verifyKms: false });
      const persistedV1 = await storeA.keyVersions.getByVersion(1);
      assert.equal(persistedV1?.status, 'revoked');
      await assert.rejects(
        () =>
          instanceD.decryptEnvelope({
            envelope: envV1,
            aadContext: 'tenant:pg-test',
          }),
        /revoked/i
      );
    } finally {
      await clearQuantumShieldTables(pool);
      await pool.end();
    }
  }
);

test(
  'V-04 Live PostgreSQL Integration: agent key history, cross-instance verify/revoke, replay protection, and shared rate limits',
  { skip: !HAS_LIVE_POSTGRES },
  async () => {
    const pool = createLivePgPool();

    try {
      await clearQuantumShieldTables(pool);

      const storeA = new PostgresSecurityStateRepository({ pool });
      const storeB = new PostgresSecurityStateRepository({ pool });

      const instanceA = new QuantumShieldEngine({ nodeEnv: 'development', stateStore: storeA });
      await instanceA.hydrateFromStore({ verifyKms: false });

      const instanceB = new QuantumShieldEngine({ nodeEnv: 'development', stateStore: storeB });
      await instanceB.hydrateFromStore({ verifyKms: false });

      // 1. Verify NO private signing keys exist in PostgreSQL agent tables
      const rawAgents = await pool.query('SELECT * FROM qs_agent_identities');
      const rawHistory = await pool.query('SELECT * FROM qs_agent_key_history');
      const serialized = JSON.stringify({ agents: rawAgents.rows, history: rawHistory.rows });
      assert.equal(serialized.includes('secretKey'), false);
      assert.equal(serialized.includes('privateKey'), false);
      assert.ok(rawHistory.rows.length >= 2, 'Agent public key history must be persisted across instances');

      // 2. Instance A signs message -> Instance B verifies it using durable agentKeyHistory
      const msgFromA = await instanceA.signAgentMessageAsync({
        agentId: 'security_agent',
        audience: 'god_commander',
        payload: { incidentId: 'INC-2026-PG-01', severity: 'high' },
        ttlSeconds: 300,
      });

      const verifyOnB = await instanceB.verifyAgentMessageAsync(msgFromA, {
        enforceReplayProtection: true,
      });
      assert.equal(verifyOnB.valid, true, 'Instance B must verify message signed on Instance A');

      // 3. Replaying same message on Instance A must be blocked via shared durable replay store
      const replayOnA = await instanceA.verifyAgentMessageAsync(msgFromA, {
        enforceReplayProtection: true,
      });
      assert.equal(replayOnA.valid, false);
      assert.match(replayOnA.reason || '', /replay/i);

      // 4. Concurrent duplicate Kaggle API replay claims across Instance A & B -> exactly 1 accepted
      const reqId = `kaggle-concurrent-${crypto.randomUUID().slice(0, 12)}`;
      const nowIso = new Date().toISOString();
      const claims = await Promise.all([
        instanceA.validateApiReplayAndTimestampAsync({
          requestId: reqId,
          timestampHeader: nowIso,
          requireHeaders: true,
        }),
        instanceB.validateApiReplayAndTimestampAsync({
          requestId: reqId,
          timestampHeader: nowIso,
          requireHeaders: true,
        }),
        instanceA.validateApiReplayAndTimestampAsync({
          requestId: reqId,
          timestampHeader: nowIso,
          requireHeaders: true,
        }),
      ]);
      const acceptedCount = claims.filter((c) => c.ok).length;
      const rejectedCount = claims.filter((c) => !c.ok && c.statusCode === 409).length;
      assert.equal(acceptedCount, 1, 'Exactly one concurrent claim for a nonce must succeed');
      assert.equal(rejectedCount, 2, 'All competing duplicate nonce claims must return 409');

      // 5. Instance B revokes security_agent -> Instance A immediately blocks signing AND verifying
      await instanceB.revokeAgentIdentityAsync(
        'security_agent',
        'sec-admin@god-x.dev',
        'Compromised worker node drill'
      );

      const postRevokeVerify = await instanceA.verifyAgentMessageAsync(msgFromA, {
        enforceReplayProtection: false,
      });
      assert.equal(postRevokeVerify.valid, false);
      assert.match(postRevokeVerify.reason || '', /revoked/i);

      await assert.rejects(
        () =>
          instanceA.signAgentMessageAsync({
            agentId: 'security_agent',
            audience: 'god_commander',
            payload: { attempt: 'after-revoke' },
          }),
        /revoked/i
      );

      // 6. Process restart (Instance C) preserves security_agent revocation
      const instanceC = new QuantumShieldEngine({
        nodeEnv: 'development',
        stateStore: new PostgresSecurityStateRepository({ pool }),
      });
      await instanceC.hydrateFromStore({ verifyKms: false });
      const snapC = await instanceC.getStatusSnapshotAsync();
      const secAgent = snapC.agentIdentities.find((a) => a.agentId === 'security_agent');
      assert.equal(secAgent?.status, 'revoked', 'Agent revocation must survive process restart');

      // 7. Shared rate limit across Instance A and Instance B
      const fixedNow = Date.now();
      const principal = `uid-shared-${crypto.randomUUID().slice(0, 8)}`;
      const r1 = await storeA.rateLimits.consume({
        principalId: principal,
        operation: 'god_api_uid',
        maxRequests: 3,
        windowMs: 60_000,
        nowMs: fixedNow,
      });
      const r2 = await storeB.rateLimits.consume({
        principalId: principal,
        operation: 'god_api_uid',
        maxRequests: 3,
        windowMs: 60_000,
        nowMs: fixedNow + 100,
      });
      const r3 = await storeA.rateLimits.consume({
        principalId: principal,
        operation: 'god_api_uid',
        maxRequests: 3,
        windowMs: 60_000,
        nowMs: fixedNow + 200,
      });
      const r4 = await storeB.rateLimits.consume({
        principalId: principal,
        operation: 'god_api_uid',
        maxRequests: 3,
        windowMs: 60_000,
        nowMs: fixedNow + 300,
      });

      assert.equal(r1.allowed, true);
      assert.equal(r2.allowed, true);
      assert.equal(r3.allowed, true);
      assert.equal(r4.allowed, false, '4th request across two instances must be rate-limited');
      assert.equal(r4.remaining, 0);
      assert.ok(r4.retryAfterSec >= 1);
    } finally {
      await clearQuantumShieldTables(pool);
      await pool.end();
    }
  }
);

test('V-04 PostgreSQL Storage Transaction Failure Handling: rolls back cleanly on mid-transaction error', async () => {
  const executedSql: string[] = [];
  const faultyPool: PgQueryable = {
    query: async () => ({ rows: [], rowCount: 0 } as unknown as QueryResult),
    connect: async () =>
      ({
        query: async (text: string) => {
          executedSql.push(text.trim().split(/\s+/)[0]);
          if (text.includes('INSERT INTO qs_key_versions')) {
            throw new Error('simulated disk full mid-transaction');
          }
          return { rows: [{ max_ver: 1 }], rowCount: 1 } as unknown as QueryResult;
        },
        release: () => {},
      }) as unknown as PoolClient,
  };

  const repo = new PostgresSecurityStateRepository({ pool: faultyPool });
  await assert.rejects(
    () =>
      repo.keyVersions.rotateAtomically({
        actor: 'admin@god-x.dev',
        reason: 'Tx failure drill',
        kmsMode: 'google_cloud_kms',
        kmsResourceRef: 'projects/p/locations/l/keyRings/r/cryptoKeys/k',
        kmsCryptoKeyVersionName: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/2',
        kmsVersionState: 'ENABLED',
        buildNextMetadata: (v) => ({
          keyId: `god-qs-kv${v}`,
          fingerprintSha384: 'abc',
        }),
      }),
    /simulated disk full/i
  );

  assert.ok(executedSql.includes('BEGIN'), 'Transaction must issue BEGIN');
  assert.ok(executedSql.includes('ROLLBACK'), 'Failed transaction must issue ROLLBACK');
  assert.equal(executedSql.includes('COMMIT'), false, 'Failed transaction must never COMMIT');
});

// ============================================================================
// 3. Firestore Adapter Tests (Transactional Mock — NOT live GCP Firestore)
// ============================================================================

test('V-04 Firestore Adapter (Transactional Mock): key rotation, revocation, replay nonces, and shared rate limits', async () => {
  const mockDb = createTransactionalMockFirestore();
  const repoA = new FirestoreSecurityStateRepository(mockDb);
  const repoB = new FirestoreSecurityStateRepository(mockDb);

  assert.equal((await repoA.healthCheck()).ok, true);

  // Concurrent rotation across repoA & repoB
  const [rot1, rot2] = await Promise.all([
    repoA.keyVersions.rotateAtomically({
      actor: 'admin-a',
      reason: 'FS rotation 1',
      kmsMode: 'google_cloud_kms',
      kmsResourceRef: 'projects/p/locations/l/keyRings/r/cryptoKeys/k',
      kmsCryptoKeyVersionName: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
      kmsVersionState: 'ENABLED',
      buildNextMetadata: (v) => ({ keyId: `god-qs-kv${v}`, fingerprintSha384: `fp-${v}` }),
    }),
    repoB.keyVersions.rotateAtomically({
      actor: 'admin-b',
      reason: 'FS rotation 2',
      kmsMode: 'google_cloud_kms',
      kmsResourceRef: 'projects/p/locations/l/keyRings/r/cryptoKeys/k',
      kmsCryptoKeyVersionName: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/2',
      kmsVersionState: 'ENABLED',
      buildNextMetadata: (v) => ({ keyId: `god-qs-kv${v}`, fingerprintSha384: `fp-${v}` }),
    }),
  ]);
  assert.deepEqual([rot1.newVersion.version, rot2.newVersion.version].sort(), [1, 2]);

  // Revocation persisted and visible across repoB
  await repoA.keyVersions.markRevoked({
    version: 1,
    revokedAt: new Date().toISOString(),
    reason: 'FS revoke test',
    kmsVersionState: 'DISABLED',
  });
  await repoA.keyRevocations.recordRevocation({
    id: 'krev-fs-1',
    keyId: 'god-qs-kv1',
    versionId: 1,
    reason: 'FS revoke test',
    revokedAt: new Date().toISOString(),
    authorizedAdmin: 'admin-a',
    auditEventId: 'aud-1',
    kmsActionTaken: 'application_revocation_only',
  });
  assert.equal(await repoB.keyRevocations.isVersionRevoked(1), true);

  // Atomic replay nonce across repoA & repoB
  const nonceClaims = await Promise.all([
    repoA.replayProtection.claimNonce({
      replayKey: 'kaggle:fs-nonce-1',
      scope: 'kaggle_api',
      nonce: 'fs-nonce-1',
      observedTimestampIso: new Date().toISOString(),
      expiresAtMs: Date.now() + 60_000,
    }),
    repoB.replayProtection.claimNonce({
      replayKey: 'kaggle:fs-nonce-1',
      scope: 'kaggle_api',
      nonce: 'fs-nonce-1',
      observedTimestampIso: new Date().toISOString(),
      expiresAtMs: Date.now() + 60_000,
    }),
  ]);
  assert.equal(nonceClaims.filter((c) => c.accepted).length, 1);
  assert.equal(nonceClaims.filter((c) => c.replayDetected).length, 1);

  // Shared rate limit across repoA & repoB
  const now = Date.now();
  const c1 = await repoA.rateLimits.consume({
    principalId: 'user-fs',
    operation: 'god_api_uid',
    maxRequests: 2,
    windowMs: 60_000,
    nowMs: now,
  });
  const c2 = await repoB.rateLimits.consume({
    principalId: 'user-fs',
    operation: 'god_api_uid',
    maxRequests: 2,
    windowMs: 60_000,
    nowMs: now + 50,
  });
  const c3 = await repoA.rateLimits.consume({
    principalId: 'user-fs',
    operation: 'god_api_uid',
    maxRequests: 2,
    windowMs: 60_000,
    nowMs: now + 100,
  });
  assert.equal(c1.allowed, true);
  assert.equal(c2.allowed, true);
  assert.equal(c3.allowed, false);
});

test('V-04 Firestore Adapter Failure Mode: surfaces PERMISSION_DENIED / UNAVAILABLE without falling back to memory', async () => {
  const deniedDb = createTransactionalMockFirestore({
    failWithError: new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'),
  });
  const repo = new FirestoreSecurityStateRepository(deniedDb);

  const health = await repo.healthCheck();
  assert.equal(health.ok, false);
  assert.match(health.detail, /PERMISSION_DENIED/i);

  await assert.rejects(
    () =>
      repo.replayProtection.claimNonce({
        replayKey: 'kaggle:denied',
        scope: 'kaggle_api',
        nonce: 'denied',
        observedTimestampIso: new Date().toISOString(),
        expiresAtMs: Date.now() + 60_000,
      }),
    /PERMISSION_DENIED/i
  );
});
