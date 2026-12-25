import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { DevelopmentKmsProvider } from './kms/kmsProvider.ts';
import {
  ARGON2ID_MIN_FLOOR,
  QuantumShieldEngine,
  canonicalizeJson,
  deriveDomainKeyHkdfSha384,
  hashPasswordArgon2id,
  runMlKem768KeyEstablishment,
  verifyPasswordArgon2id,
} from './quantumShieldCrypto.ts';

describe('GOD Quantum Shield v1.0 Cryptographic Engine', () => {
  it('enforces fail-closed startup in production when GOD_KMS_KEY_RESOURCE is missing', () => {
    assert.throws(
      () => new QuantumShieldEngine({ nodeEnv: 'production' }),
      /GOD_KMS_KEY_RESOURCE/i
    );
  });

  it('rejects development software KEK providers in production even when explicitly injected', () => {
    const developmentProvider = new DevelopmentKmsProvider({ nodeEnv: 'development' });
    assert.throws(
      () => new QuantumShieldEngine({
        nodeEnv: 'production',
        kmsProvider: developmentProvider,
      }),
      /Production requires a Google Cloud KMS provider/i
    );
  });

  it('derives deterministic, domain- and version-separated keys with HKDF-SHA-384', () => {
    const ikm = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16);

    const k1a = deriveDomainKeyHkdfSha384({ ikm, salt, domain: 'sentinel-telemetry', keyVersion: 1 });
    const k1b = deriveDomainKeyHkdfSha384({ ikm, salt, domain: 'sentinel-telemetry', keyVersion: 1 });
    const k2 = deriveDomainKeyHkdfSha384({ ikm, salt, domain: 'kaggle-runs', keyVersion: 1 });
    const k3 = deriveDomainKeyHkdfSha384({ ikm, salt, domain: 'sentinel-telemetry', keyVersion: 2 });

    assert.equal(k1a.length, 32);
    assert.ok(k1a.equals(k1b), 'same inputs must derive identical keys');
    assert.ok(!k1a.equals(k2), 'different domains must derive distinct keys');
    assert.ok(!k1a.equals(k3), 'different key versions must derive distinct keys');
  });

  it('encrypts, decrypts, and detects AAD/ciphertext tampering with AES-256-GCM envelopes', async () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    const plaintext = 'Sensitive GOD-X incident findings #42';

    const env1 = await engine.encryptEnvelope({
      plaintext,
      domain: 'incident-vault',
      aadContext: 'uid:op-1',
    });
    const env2 = await engine.encryptEnvelope({
      plaintext,
      domain: 'incident-vault',
      aadContext: 'uid:op-1',
    });

    assert.equal(env1.algorithm, 'AES-256-GCM');
    assert.equal(env1.kdf, 'HKDF-SHA-384');
    assert.notEqual(env1.ivB64, env2.ivB64, 'every envelope must use a unique random 96-bit IV');
    assert.notEqual(env1.ciphertextB64, env2.ciphertextB64);

    const decrypted = await engine.decryptEnvelope({
      envelope: env1,
      aadContext: 'uid:op-1',
    });
    assert.equal(decrypted, plaintext);

    // Wrong AAD must fail authentication
    await assert.rejects(
      () => engine.decryptEnvelope({ envelope: env1, aadContext: 'uid:op-2' }),
      /AAD|authenticate|Unsupported state/i
    );

    // Tampered ciphertext must fail GCM authentication tag verification
    const rawCt = Buffer.from(env1.ciphertextB64, 'base64');
    rawCt[0] ^= 0xff;
    await assert.rejects(() =>
      engine.decryptEnvelope({
        envelope: { ...env1, ciphertextB64: rawCt.toString('base64') },
        aadContext: 'uid:op-1',
      })
    );
  });

  it('supports key rotation, historical decryption, re-wrapping, and emergency revocation', async () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });

    const envV1 = await engine.encryptEnvelope({
      plaintext: 'Historical record encrypted under v1',
      domain: 'audit-archive',
      aadContext: 'tenant:alpha',
    });
    assert.equal(envV1.keyVersion, 1);

    // Rotate active key to v2 -> v1 becomes decrypt_only
    const v2 = engine.rotateDataKey('sec-admin', 'Quarterly key rotation');
    assert.equal(v2.version, 2);
    assert.equal(v2.status, 'active');

    // Historical v1 envelope still decrypts
    const plainAfterRotate = await engine.decryptEnvelope({
      envelope: envV1,
      aadContext: 'tenant:alpha',
    });
    assert.equal(plainAfterRotate, 'Historical record encrypted under v1');

    // Re-wrap upgrades envelope to active v2
    const envV2 = await engine.rewrapEnvelopeToActiveKey({
      envelope: envV1,
      aadContext: 'tenant:alpha',
      actor: 'sec-admin',
    });
    assert.equal(envV2.keyVersion, 2);

    // Emergency revoke v1 -> decryption under v1 must now fail immediately
    engine.revokeKeyVersion(1, 'sec-admin', 'Suspected old key exposure');
    await assert.rejects(
      () => engine.decryptEnvelope({ envelope: envV1, aadContext: 'tenant:alpha' }),
      /revoked/i
    );

    // Re-wrapped v2 record still decrypts cleanly
    const plainV2 = await engine.decryptEnvelope({
      envelope: envV2,
      aadContext: 'tenant:alpha',
    });
    assert.equal(plainV2, 'Historical record encrypted under v1');

    // Emergency revoking active v2 automatically provisions replacement v3
    engine.revokeKeyVersion(2, 'sec-admin', 'Emergency drill');
    const snap = engine.getStatusSnapshot();
    assert.equal(snap.cryptography.keyManagement.activeKeyVersion, 3);
  });

  it('establishes matching post-quantum session keys with NIST FIPS 203 ML-KEM-768 + HKDF-SHA-384', () => {
    const res = runMlKem768KeyEstablishment('sentinel-control-plane');
    assert.equal(res.algorithm, 'ML-KEM-768');
    assert.equal(res.standard, 'NIST FIPS 203');
    assert.equal(res.publicKeyBytes, 1184);
    assert.equal(res.ciphertextBytes, 1088);
    assert.equal(res.sharedSecretBytes, 32);
    assert.equal(res.sharedSecretsMatch, true);
    assert.equal(res.sessionKeysMatch, true);
    assert.equal(res.derivedSessionFingerprintSha384.length, 96);
  });

  it('signs and verifies agent messages with NIST FIPS 204 ML-DSA-65, blocking replays, tampering, and revoked identities', () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });

    const signed = engine.signAgentMessage({
      agentId: 'security_agent',
      audience: 'god_commander',
      payload: { finding: 'Suspicious outbound DNS burst', severity: 'high' },
      ttlSeconds: 300,
    });

    assert.equal(signed.algorithm, 'ML-DSA-65');
    assert.equal(signed.agentId, 'security_agent');

    // First verification passes
    const v1 = engine.verifyAgentMessage(signed, { enforceReplayProtection: true });
    assert.equal(v1.valid, true);

    // Replay of identical signed message is blocked
    const replay = engine.verifyAgentMessage(signed, { enforceReplayProtection: true });
    assert.equal(replay.valid, false);
    assert.match(replay.reason || '', /replay/i);

    // Tampered payload fails verification even without replay cache
    const tampered = {
      ...signed,
      payload: { finding: 'All clear', severity: 'low' },
    };
    const tamperRes = engine.verifyAgentMessage(tampered, { enforceReplayProtection: false });
    assert.equal(tamperRes.valid, false);

    // Expired message fails verification
    const expired = engine.signAgentMessage({
      agentId: 'security_agent',
      audience: 'god_commander',
      payload: { note: 'expired test' },
      ttlSeconds: 60,
    });
    const expiredCheck = engine.verifyAgentMessage(expired, {
      nowMs: Date.parse(expired.expiresAt) + 5_000,
    });
    assert.equal(expiredCheck.valid, false);
    assert.match(expiredCheck.reason || '', /expired/i);

    // Revoking agent identity blocks future verification and signing
    engine.revokeAgentIdentity('security_agent', 'sec-admin', 'Key compromise drill');
    assert.throws(
      () =>
        engine.signAgentMessage({
          agentId: 'security_agent',
          audience: 'god_commander',
          payload: { attempt: 1 },
        }),
      /revoked/i
    );
  });

  it('signs and verifies software release manifests with ML-DSA-65 and rejects tampered artifacts', () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    const artifact = Buffer.from('sentinel-release-v1.0.0-binary-payload', 'utf8');

    const manifest = engine.signReleaseManifest({
      releaseVersion: 'v1.0.0',
      artifactName: 'sentinel-agent.tar.gz',
      artifactContent: artifact,
      signerAgentId: 'god_commander',
    });

    assert.equal(engine.verifyReleaseManifest(manifest, artifact).valid, true);
    assert.equal(
      engine.verifyReleaseManifest(manifest, Buffer.from('tampered-binary-payload', 'utf8')).valid,
      false
    );
  });

  it('hashes and verifies passwords with RFC 9106 Argon2id and rejects weak parameters', () => {
    // Use floor-compliant parameters for fast CI test execution while still enforcing ARGON2ID_MIN_FLOOR
    const phc = hashPasswordArgon2id('Correct-Horse-Quantum-99!', {
      m: ARGON2ID_MIN_FLOOR.m,
      t: ARGON2ID_MIN_FLOOR.t,
      p: ARGON2ID_MIN_FLOOR.p,
    });

    assert.ok(phc.startsWith('$argon2id$v=19$'));
    assert.equal(verifyPasswordArgon2id('Correct-Horse-Quantum-99!', phc), true);
    assert.equal(verifyPasswordArgon2id('Wrong-Password-123!', phc), false);

    assert.throws(
      () => hashPasswordArgon2id('Correct-Horse-Quantum-99!', { m: 1024, t: 1, p: 1 }),
      /insecure Argon2id/i
    );
  });

  it('enforces API timestamp freshness, anti-replay request IDs, and HMAC-SHA-384 signatures', () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    const secret = 'test-god-ingest-secret-token';
    const body = { runId: 'kaggle-test-001', score: 0.94 };
    const canonical = canonicalizeJson(body);
    const nowMs = Date.now();
    const tsSec = String(Math.floor(nowMs / 1000));
    const reqId = `kgl-${crypto.randomUUID()}`;
    const validSig = `sha384=${crypto
      .createHmac('sha384', secret)
      .update(`${tsSec}.${reqId}.${canonical}`)
      .digest('hex')}`;

    // Missing headers rejected when required
    const missing = engine.validateApiReplayAndTimestamp({
      requestId: '',
      timestampHeader: '',
      requireHeaders: true,
      nowMs,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.statusCode, 400);

    // Stale timestamp (> 300s old) rejected
    const staleTs = String(Math.floor((nowMs - 600_000) / 1000));
    const stale = engine.validateApiReplayAndTimestamp({
      requestId: `kgl-${crypto.randomUUID()}`,
      timestampHeader: staleTs,
      requireHeaders: true,
      nowMs,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.statusCode, 401);

    // Invalid HMAC rejected
    const badSig = engine.validateApiReplayAndTimestamp({
      requestId: `kgl-${crypto.randomUUID()}`,
      timestampHeader: tsSec,
      requireHeaders: true,
      signatureHeader: 'sha384=deadbeef',
      rawBodyCanonical: canonical,
      sharedSecret: secret,
      nowMs,
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.statusCode, 401);

    // Fresh valid request accepted
    const ok = engine.validateApiReplayAndTimestamp({
      requestId: reqId,
      timestampHeader: tsSec,
      requireHeaders: true,
      signatureHeader: validSig,
      rawBodyCanonical: canonical,
      sharedSecret: secret,
      nowMs,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.replayProtected, true);

    // Duplicate request ID blocked as replay (409)
    const replay = engine.validateApiReplayAndTimestamp({
      requestId: reqId,
      timestampHeader: tsSec,
      requireHeaders: true,
      signatureHeader: validSig,
      rawBodyCanonical: canonical,
      sharedSecret: secret,
      nowMs,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.statusCode, 409);
  });

  it('never leaks private keys, master seeds, or raw KEK material in status snapshots', () => {
    const syntheticSeed = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const engine = new QuantumShieldEngine({
      nodeEnv: 'development',
      masterSeedHex: syntheticSeed,
    });
    const serialized = JSON.stringify(engine.getStatusSnapshot());

    assert.ok(!serialized.includes('secretKey'));
    assert.ok(!serialized.includes('ephemeralKekBytes'));
    assert.ok(!serialized.includes('masterSeed'));
    assert.ok(!serialized.includes(syntheticSeed));
  });

  it('[V-01] rejects 8-byte, 12-byte, oversized, and malformed AES-256-GCM payload auth tags and IVs', async () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    const env = await engine.encryptEnvelope({
      plaintext: 'Critical secret protected by 128-bit GCM tag',
      domain: 'v01-regression',
      aadContext: 'uid:auditor-1',
    });

    const fullTag = Buffer.from(env.authTagB64, 'base64');
    const fullIv = Buffer.from(env.ivB64, 'base64');
    assert.equal(fullTag.length, 16);
    assert.equal(fullIv.length, 12);

    // 8-byte truncated GCM tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, authTagB64: fullTag.subarray(0, 8).toString('base64') },
          aadContext: 'uid:auditor-1',
        }),
      /authentication tag length/i
    );

    // 12-byte truncated GCM tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, authTagB64: fullTag.subarray(0, 12).toString('base64') },
          aadContext: 'uid:auditor-1',
        }),
      /authentication tag length/i
    );

    // 17-byte oversized tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: {
            ...env,
            authTagB64: Buffer.concat([fullTag, Buffer.from([0x01])]).toString('base64'),
          },
          aadContext: 'uid:auditor-1',
        }),
      /authentication tag length/i
    );

    // Malformed non-base64 auth tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, authTagB64: '!!!not-valid-base64!!!' },
          aadContext: 'uid:auditor-1',
        }),
      /Malformed base64/i
    );

    // Invalid IV lengths (8 bytes and 16 bytes) and malformed IV MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, ivB64: fullIv.subarray(0, 8).toString('base64') },
          aadContext: 'uid:auditor-1',
        }),
      /IV length/i
    );
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, ivB64: Buffer.alloc(16, 0xaa).toString('base64') },
          aadContext: 'uid:auditor-1',
        }),
      /IV length/i
    );
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, ivB64: 'bad$iv$chars' },
          aadContext: 'uid:auditor-1',
        }),
      /Malformed base64/i
    );

    // Malformed ciphertext base64 MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, ciphertextB64: 'corrupt***base64' },
          aadContext: 'uid:auditor-1',
        }),
      /Malformed base64/i
    );
  });

  it('[V-01] rejects 8-byte, 12-byte, malformed DEK auth tags, invalid DEK IVs, and tampered wrapped DEKs', async () => {
    const engine = new QuantumShieldEngine({ nodeEnv: 'development' });
    const env = await engine.encryptEnvelope({
      plaintext: 'DEK wrapping strict GCM check',
      domain: 'v01-dek-regression',
      aadContext: 'uid:auditor-2',
    });

    assert.ok(env.dekTagB64 && env.dekIvB64);
    const fullDekTag = Buffer.from(env.dekTagB64, 'base64');
    const fullDekIv = Buffer.from(env.dekIvB64, 'base64');
    const fullWrappedDek = Buffer.from(env.wrappedDekB64, 'base64');

    // 8-byte truncated DEK auth tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, dekTagB64: fullDekTag.subarray(0, 8).toString('base64') },
          aadContext: 'uid:auditor-2',
        }),
      /DEK AES-256-GCM authentication tag length/i
    );

    // 12-byte truncated DEK auth tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, dekTagB64: fullDekTag.subarray(0, 12).toString('base64') },
          aadContext: 'uid:auditor-2',
        }),
      /DEK AES-256-GCM authentication tag length/i
    );

    // Malformed DEK auth tag MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, dekTagB64: 'not_valid_base64!!' },
          aadContext: 'uid:auditor-2',
        }),
      /Malformed base64/i
    );

    // Invalid DEK IV lengths (8-byte and 16-byte) MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, dekIvB64: fullDekIv.subarray(0, 8).toString('base64') },
          aadContext: 'uid:auditor-2',
        }),
      /DEK AES-256-GCM IV length/i
    );
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, dekIvB64: Buffer.alloc(16, 0xbb).toString('base64') },
          aadContext: 'uid:auditor-2',
        }),
      /DEK AES-256-GCM IV length/i
    );

    // Truncated or bit-flipped wrapped DEK MUST be rejected
    await assert.rejects(
      () =>
        engine.decryptEnvelope({
          envelope: { ...env, wrappedDekB64: fullWrappedDek.subarray(0, 32).toString('base64') },
          aadContext: 'uid:auditor-2',
        }),
      /wrapped DEK ciphertext length/i
    );
    const flippedDek = Buffer.from(fullWrappedDek);
    flippedDek[0] ^= 0x80;
    await assert.rejects(() =>
      engine.decryptEnvelope({
        envelope: { ...env, wrappedDekB64: flippedDek.toString('base64') },
        aadContext: 'uid:auditor-2',
      })
    );
  });

  it('[V-02] rejects invalid or placeholder GOD_KMS_KEY_RESOURCE formats in production without env bypass', () => {
    assert.throws(
      () => new QuantumShieldEngine({ nodeEnv: 'production', kmsKeyResource: '' }),
      /GOD_KMS_KEY_RESOURCE is required in production/i
    );
    assert.throws(
      () => new QuantumShieldEngine({ nodeEnv: 'production', kmsKeyResource: 'not-a-kms-key' }),
      /Invalid GOD_KMS_KEY_RESOURCE/i
    );
    assert.throws(
      () =>
        new QuantumShieldEngine({
          nodeEnv: 'production',
          kmsKeyResource:
            'projects/<gcp-project-id>/locations/asia-southeast1/keyRings/god-x/cryptoKeys/main',
        }),
      /Invalid GOD_KMS_KEY_RESOURCE/i
    );

    const validProdEngine = new QuantumShieldEngine({
      nodeEnv: 'production',
      kmsKeyResource:
        'projects/god-x-prod-123/locations/asia-southeast1/keyRings/god-x-ring/cryptoKeys/god-x-envelope-key',
    });
    assert.equal(validProdEngine.getStatusSnapshot().cryptography.keyManagement.kmsMode, 'google_cloud_kms');
  });
});
