import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { QuantumShieldEngine } from '../quantumShieldCrypto.ts';
import { DevelopmentSecurityStateRepository } from '../securityState/developmentSecurityStateRepository.ts';
import {
  GoogleCloudKmsProvider,
  type CloudKmsClientLike,
} from './googleCloudKmsProvider.ts';
import { DevelopmentKmsProvider } from './kmsProvider.ts';

const SAMPLE_KMS_KEY_RESOURCE =
  'projects/god-x-audit-test/locations/asia-southeast1/keyRings/god-ring/cryptoKeys/god-envelope-key';

interface MockKmsVersion {
  name: string;
  versionNumber: number;
  state: 'ENABLED' | 'DISABLED' | 'DESTROY_SCHEDULED' | 'DESTROYED';
  keyBytes: Buffer;
  createTime: { seconds: number };
  destroyTime?: { seconds: number };
}

/**
 * Faithful in-process mock of `@google-cloud/kms` KeyManagementServiceClient for
 * unit/integration verification of KMS adapter lifecycle, envelope wrapping, and error handling.
 * NOTE: This does NOT constitute live Google Cloud KMS verification.
 */
function createMockCloudKmsClient(options?: {
  failAllWith?: Error;
}): {
  client: CloudKmsClientLike;
  versions: Map<string, MockKmsVersion>;
  getPrimaryVersionId: () => string;
  calls: string[];
} {
  const versions = new Map<string, MockKmsVersion>();
  const calls: string[] = [];
  let nextVer = 1;
  let primaryVersionId = '1';

  const makeVersion = (verNum: number): MockKmsVersion => {
    const name = `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/${verNum}`;
    const v: MockKmsVersion = {
      name,
      versionNumber: verNum,
      state: 'ENABLED',
      keyBytes: crypto.randomBytes(32),
      createTime: { seconds: Math.floor(Date.now() / 1000) },
    };
    versions.set(name, v);
    return v;
  };

  makeVersion(nextVer++);

  const client: CloudKmsClientLike = {
    getCryptoKey: async ({ name }) => {
      calls.push(`getCryptoKey:${name}`);
      if (options?.failAllWith) throw options.failAllWith;
      const primary = versions.get(
        `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/${primaryVersionId}`
      );
      return [
        {
          name,
          purpose: 'ENCRYPT_DECRYPT',
          primary: primary
            ? {
                name: primary.name,
                state: primary.state,
                algorithm: 'GOOGLE_SYMMETRIC_ENCRYPTION',
                protectionLevel: 'SOFTWARE',
                createTime: primary.createTime,
              }
            : null,
        },
      ];
    },

    listCryptoKeyVersions: async ({ parent }) => {
      calls.push(`listCryptoKeyVersions:${parent}`);
      if (options?.failAllWith) throw options.failAllWith;
      return [
        Array.from(versions.values()).map((v) => ({
          name: v.name,
          state: v.state,
          algorithm: 'GOOGLE_SYMMETRIC_ENCRYPTION',
          protectionLevel: 'SOFTWARE',
          createTime: v.createTime,
          destroyTime: v.destroyTime ?? null,
        })),
      ];
    },

    createCryptoKeyVersion: async ({ parent }) => {
      calls.push(`createCryptoKeyVersion:${parent}`);
      if (options?.failAllWith) throw options.failAllWith;
      const created = makeVersion(nextVer++);
      return [
        {
          name: created.name,
          state: created.state,
          algorithm: 'GOOGLE_SYMMETRIC_ENCRYPTION',
          protectionLevel: 'SOFTWARE',
          createTime: created.createTime,
        },
      ];
    },

    updateCryptoKeyPrimaryVersion: async ({ name, cryptoKeyVersionId }) => {
      calls.push(`updateCryptoKeyPrimaryVersion:${name}:${cryptoKeyVersionId}`);
      if (options?.failAllWith) throw options.failAllWith;
      const target = versions.get(
        `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/${cryptoKeyVersionId}`
      );
      if (!target || target.state !== 'ENABLED') {
        throw new Error(`Cannot promote non-ENABLED KMS version ${cryptoKeyVersionId}`);
      }
      primaryVersionId = cryptoKeyVersionId;
      return [
        {
          name,
          purpose: 'ENCRYPT_DECRYPT',
          primary: { name: target.name, state: target.state },
        },
      ];
    },

    updateCryptoKeyVersion: async ({ cryptoKeyVersion }) => {
      calls.push(`updateCryptoKeyVersion:${cryptoKeyVersion.name}:${cryptoKeyVersion.state}`);
      if (options?.failAllWith) throw options.failAllWith;
      const found = versions.get(cryptoKeyVersion.name);
      if (!found) throw new Error(`5 NOT_FOUND: ${cryptoKeyVersion.name}`);
      found.state = cryptoKeyVersion.state as MockKmsVersion['state'];
      return [
        {
          name: found.name,
          state: found.state,
          algorithm: 'GOOGLE_SYMMETRIC_ENCRYPTION',
          protectionLevel: 'SOFTWARE',
          createTime: found.createTime,
        },
      ];
    },

    destroyCryptoKeyVersion: async ({ name }) => {
      calls.push(`destroyCryptoKeyVersion:${name}`);
      if (options?.failAllWith) throw options.failAllWith;
      const found = versions.get(name);
      if (!found) throw new Error(`5 NOT_FOUND: ${name}`);
      found.state = 'DESTROY_SCHEDULED';
      found.destroyTime = { seconds: Math.floor(Date.now() / 1000) + 86_400 };
      return [
        {
          name: found.name,
          state: found.state,
          algorithm: 'GOOGLE_SYMMETRIC_ENCRYPTION',
          protectionLevel: 'SOFTWARE',
          createTime: found.createTime,
          destroyTime: found.destroyTime,
        },
      ];
    },

    encrypt: async ({ name, plaintext, additionalAuthenticatedData }) => {
      calls.push(`encrypt:${name}`);
      if (options?.failAllWith) throw options.failAllWith;
      const primary = versions.get(
        `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/${primaryVersionId}`
      );
      if (!primary || primary.state !== 'ENABLED') {
        throw new Error('9 FAILED_PRECONDITION: Primary KMS version is not ENABLED.');
      }
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', primary.keyBytes, iv, {
        authTagLength: 16,
      });
      if (additionalAuthenticatedData) {
        cipher.setAAD(Buffer.from(additionalAuthenticatedData));
      }
      const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
      const tag = cipher.getAuthTag();
      // Encode version number header + iv + tag + ct inside mock KMS ciphertext blob
      const header = Buffer.alloc(4);
      header.writeUInt32BE(primary.versionNumber, 0);
      return [
        {
          ciphertext: Buffer.concat([header, iv, tag, ct]),
          name: primary.name,
        },
      ];
    },

    decrypt: async ({ name, ciphertext, additionalAuthenticatedData }) => {
      calls.push(`decrypt:${name}`);
      if (options?.failAllWith) throw options.failAllWith;
      const blob = Buffer.from(ciphertext);
      const verNum = blob.readUInt32BE(0);
      const iv = blob.subarray(4, 16);
      const tag = blob.subarray(16, 32);
      const ct = blob.subarray(32);
      const version = versions.get(`${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/${verNum}`);
      if (!version || version.state !== 'ENABLED') {
        throw new Error(
          `9 FAILED_PRECONDITION: KMS version ${verNum} is ${version?.state ?? 'MISSING'} and cannot decrypt.`
        );
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', version.keyBytes, iv, {
        authTagLength: 16,
      });
      if (additionalAuthenticatedData) {
        decipher.setAAD(Buffer.from(additionalAuthenticatedData));
      }
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
      return [{ plaintext }];
    },
  };

  return {
    client,
    versions,
    getPrimaryVersionId: () => primaryVersionId,
    calls,
  };
}

test('V-04 KMS Adapter (Mock): rejects invalid KMS CryptoKey resource format and forbids DevelopmentKmsProvider in production', () => {
  assert.throws(
    () => new GoogleCloudKmsProvider({ kmsKeyResource: 'not-a-valid-kms-resource' }),
    /Invalid GOD_KMS_KEY_RESOURCE format/i
  );
  assert.throws(
    () => new DevelopmentKmsProvider({ nodeEnv: 'production' }),
    /forbidden in production/i
  );
});

test('V-04 KMS Adapter (Mock): supports metadata, version listing, rotation, enable/disable, destruction guard, and encrypt/decrypt', async () => {
  const mock = createMockCloudKmsClient();
  const provider = new GoogleCloudKmsProvider({
    kmsKeyResource: SAMPLE_KMS_KEY_RESOURCE,
    client: mock.client,
  });

  const meta = await provider.verifyAvailability();
  assert.equal(meta.name, SAMPLE_KMS_KEY_RESOURCE);
  assert.equal(meta.primaryVersionName, `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`);

  // Encrypt under KMS v1
  const aad = Buffer.from('aad:v1', 'utf8');
  const wrappedV1 = await provider.encrypt({
    plaintext: Buffer.from('super-secret-dek-material-48-bytes-padded-000001'),
    aad,
  });
  assert.equal(wrappedV1.cryptoKeyVersionName, `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`);

  // Rotate -> creates v2 & promotes primary; v1 stays ENABLED for existing data
  const v2 = await provider.createKeyVersion({ makePrimary: true });
  assert.equal(v2.versionNumber, 2);
  assert.equal(mock.getPrimaryVersionId(), '2');

  const allVersions = await provider.listKeyVersions();
  assert.equal(allVersions.length, 2);
  assert.equal(allVersions.find((v) => v.versionNumber === 1)?.state, 'ENABLED');
  assert.equal(allVersions.find((v) => v.versionNumber === 2)?.state, 'ENABLED');

  // Decrypting v1 ciphertext still works after rotating to v2
  const unwrappedV1 = await provider.decrypt({
    ciphertext: wrappedV1.ciphertext,
    aad,
    keyVersionName: wrappedV1.cryptoKeyVersionName,
  });
  assert.equal(
    unwrappedV1.plaintext.toString('utf8'),
    'super-secret-dek-material-48-bytes-padded-000001'
  );

  // Refuses to schedule destruction on the current primary version (v2)
  await assert.rejects(
    () => provider.scheduleKeyVersionDestruction(v2.name),
    /Refusing to schedule destruction of primary KMS key version/i
  );

  // Disabling v1 blocks decrypting v1; re-enabling v1 restores decryptability
  const disabledV1 = await provider.disableKeyVersion(
    `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`
  );
  assert.equal(disabledV1.state, 'DISABLED');

  await assert.rejects(
    () =>
      provider.decrypt({
        ciphertext: wrappedV1.ciphertext,
        aad,
        keyVersionName: wrappedV1.cryptoKeyVersionName,
      }),
    /DISABLED/i
  );

  const reenabledV1 = await provider.enableKeyVersion(
    `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`
  );
  assert.equal(reenabledV1.state, 'ENABLED');

  const unwrappedAfterEnable = await provider.decrypt({
    ciphertext: wrappedV1.ciphertext,
    aad,
    keyVersionName: wrappedV1.cryptoKeyVersionName,
  });
  assert.equal(
    unwrappedAfterEnable.plaintext.toString('utf8'),
    'super-secret-dek-material-48-bytes-padded-000001'
  );

  // Scheduling destruction on non-primary v1 transitions to DESTROY_SCHEDULED
  const scheduled = await provider.scheduleKeyVersionDestruction(
    `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`
  );
  assert.equal(scheduled.state, 'DESTROY_SCHEDULED');
  assert.ok(scheduled.destroyTimeIso);
});

test('V-04 QuantumShieldEngine + Mock KMS: safe rotation, admin-only revocation, and migrationCompleted guard', async () => {
  const mock = createMockCloudKmsClient();
  const provider = new GoogleCloudKmsProvider({
    kmsKeyResource: SAMPLE_KMS_KEY_RESOURCE,
    client: mock.client,
  });
  const devStore = new DevelopmentSecurityStateRepository({ nodeEnv: 'development' });

  const engine = new QuantumShieldEngine({
    nodeEnv: 'development',
    kmsProvider: provider,
    stateStore: devStore,
  });
  await engine.hydrateFromStore({ verifyKms: true });

  // Sync rotate/revoke MUST be refused in google_cloud_kms mode
  assert.throws(() => engine.rotateDataKey('admin'), /Use await rotateDataKeyAsync/i);
  assert.throws(() => engine.revokeKeyVersion(1, 'admin', 'test'), /Use await revokeKeyVersionAsync/i);

  // Encrypt under KMS v1
  const envV1 = await engine.encryptEnvelope({
    plaintext: 'kms-envelope-payload-v1',
    domain: 'kms-audit',
    aadContext: 'uid:operator-1',
  });
  assert.equal(envV1.kmsMode, 'google_cloud_kms');
  assert.equal(envV1.kmsCryptoKeyVersionName, `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`);

  // Rotate via rotateDataKeyAsync -> calls real KMS createCryptoKeyVersion + updateCryptoKeyPrimaryVersion
  const v2 = await engine.rotateDataKeyAsync('admin@god-x.dev', 'Quarterly KMS rotation');
  assert.equal(v2.version, 2);
  assert.equal(v2.kmsCryptoKeyVersionName, `${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/2`);

  // Historical v1 envelope remains decryptable after rotation (old KMS version NOT destroyed)
  const ptV1 = await engine.decryptEnvelope({ envelope: envV1, aadContext: 'uid:operator-1' });
  assert.equal(ptV1, 'kms-envelope-payload-v1');

  // Unauthorized revocation (isVerifiedAdmin: false) MUST fail
  await assert.rejects(
    () =>
      engine.revokeKeyVersionAsync({
        version: 1,
        actor: 'normal-user@god-x.dev',
        reason: 'Unauthorized attempt',
        isVerifiedAdmin: false,
      }),
    /Forbidden: verified administrator authorization is required/i
  );

  // Refuses disabling or destroying KMS version unless migrationCompleted is explicitly true
  await assert.rejects(
    () =>
      engine.revokeKeyVersionAsync({
        version: 1,
        actor: 'admin@god-x.dev',
        reason: 'Premature disable attempt',
        isVerifiedAdmin: true,
        disableInKms: true,
        migrationCompleted: false,
      }),
    /migrationCompleted/i
  );

  // Default revocation marks app version revoked WITHOUT destroying/disabling KMS version
  const appRevoke = await engine.revokeKeyVersionAsync({
    version: 1,
    actor: 'admin@god-x.dev',
    reason: 'Safe app-level revocation before KMS migration completes',
    isVerifiedAdmin: true,
  });
  assert.equal(appRevoke.revocationRecord.kmsActionTaken, 'application_revocation_only');
  assert.equal(
    mock.versions.get(`${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`)?.state,
    'ENABLED',
    'KMS v1 must remain ENABLED during application-only revocation'
  );

  // Application immediately blocks decrypting revoked v1
  await assert.rejects(
    () => engine.decryptEnvelope({ envelope: envV1, aadContext: 'uid:operator-1' }),
    /revoked/i
  );

  // After explicit migrationCompleted: true, admin can schedule KMS destruction of v1
  const kmsDestroy = await engine.revokeKeyVersionAsync({
    version: 1,
    actor: 'admin@god-x.dev',
    reason: 'Post-migration KMS destruction scheduling',
    isVerifiedAdmin: true,
    scheduleKmsDestruction: true,
    migrationCompleted: true,
  });
  assert.equal(kmsDestroy.revocationRecord.kmsActionTaken, 'kms_destroy_scheduled');
  assert.equal(
    mock.versions.get(`${SAMPLE_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`)?.state,
    'DESTROY_SCHEDULED'
  );
});

test('V-04 KMS Adapter Failure Modes: propagates UNAVAILABLE and UNAUTHENTICATED / PERMISSION_DENIED errors fail-closed', async () => {
  const unavailableMock = createMockCloudKmsClient({
    failAllWith: new Error('14 UNAVAILABLE: Google Cloud KMS endpoint unreachable'),
  });
  const unavailableProvider = new GoogleCloudKmsProvider({
    kmsKeyResource: SAMPLE_KMS_KEY_RESOURCE,
    client: unavailableMock.client,
  });
  await assert.rejects(
    () => unavailableProvider.verifyAvailability(),
    /14 UNAVAILABLE/i
  );

  const authDeniedMock = createMockCloudKmsClient({
    failAllWith: new Error('7 PERMISSION_DENIED: Caller lacks cloudkms.cryptoKeyVersions.useToEncrypt'),
  });
  const deniedProvider = new GoogleCloudKmsProvider({
    kmsKeyResource: SAMPLE_KMS_KEY_RESOURCE,
    client: authDeniedMock.client,
  });
  await assert.rejects(
    () =>
      deniedProvider.encrypt({
        plaintext: Buffer.from('test-dek'),
        aad: Buffer.from('aad'),
      }),
    /7 PERMISSION_DENIED/i
  );
});
