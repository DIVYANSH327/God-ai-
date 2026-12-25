import crypto from 'node:crypto';
import type { TLSSocket } from 'node:tls';
import type { Request } from 'express';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { NATIVE_SPECIALIST_AGENTS } from '../shared/multiAgentLogic.ts';
import {
  QUANTUM_SHIELD_VERSION,
  type AgentCryptoIdentityPublic,
  type EncryptedEnvelope,
  type KeyRotationEvent,
  type KeyVersionMetadata,
  type KmsMode,
  type QuantumShieldPublicHealth,
  type QuantumShieldStatusSnapshot,
  type RecoveryReadinessStatus,
  type ShieldAuditEventType,
  type ShieldAuditRecord,
  type ShieldAuditSeverity,
  type SignedAgentMessage,
  type SignedReleaseManifest,
  type TransportCertificateStatus,
} from '../shared/quantumShieldTypes.ts';
import {
  DevelopmentKmsProvider,
  KMS_CRYPTO_KEY_RESOURCE_REGEX,
  type KmsProvider,
} from './kms/kmsProvider.ts';
import { GoogleCloudKmsProvider } from './kms/googleCloudKmsProvider.ts';
import {
  DevelopmentSecurityStateRepository,
} from './securityState/developmentSecurityStateRepository.ts';
import {
  createSecurityStateStore,
  initializeSecurityStateStore,
  type SecurityStateFactoryOptions,
} from './securityState/securityStateRepository.ts';
import type {
  AgentKeyHistoryRecord,
  KeyRevocationRecord,
  KmsCryptoKeyVersionState,
  PersistedAgentIdentityRecord,
  PersistedKeyVersionRecord,
  SecurityStateStore,
} from './securityState/securityStateTypes.ts';

// OWASP-aligned Argon2id defaults (RFC 9106)
export const ARGON2ID_PROD_PARAMS = {
  m: 65_536, // 64 MiB
  t: 3, // 3 iterations
  p: 1, // 1 lane
  dkLen: 32, // 256-bit derived key
} as const;

// Hard floor preventing silent downgrade to weak password hashing parameters
export const ARGON2ID_MIN_FLOOR = {
  m: 16_384, // 16 MiB absolute minimum even in automated test environments
  t: 2,
  p: 1,
  dkLen: 32,
} as const;

export const REPLAY_MAX_SKEW_SECONDS = 300; // ±5 minutes
export const AGENT_CREDENTIAL_TTL_SECONDS = 3600; // 1 hour short-lived signing credentials
const MAX_NONCE_CACHE_ENTRIES = 5_000;
const MAX_AUDIT_ENTRIES = 200;

// Strict canonical JSON serializer so signatures are deterministic and never ambiguous
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const entries = sortedKeys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function sha384Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha384').update(data).digest('hex');
}

/**
 * RFC 5869 HKDF-SHA-384 domain-separated key derivation (OpenSSL via node:crypto).
 */
export function deriveDomainKeyHkdfSha384(params: {
  ikm: Buffer | Uint8Array;
  salt: Buffer | Uint8Array;
  domain: string;
  keyVersion: number;
  lengthBytes?: number;
}): Buffer {
  const lengthBytes = params.lengthBytes ?? 32;
  if (lengthBytes < 16 || lengthBytes > 64) {
    throw new Error('HKDF-SHA-384 output length must be between 16 and 64 bytes.');
  }
  const cleanDomain = params.domain.trim();
  if (!cleanDomain || cleanDomain.length > 128) {
    throw new Error('HKDF-SHA-384 requires a non-empty domain separation label (<= 128 chars).');
  }
  const info = Buffer.from(
    `god-x:quantum-shield:v1:${cleanDomain}:kv${params.keyVersion}`,
    'utf8'
  );
  const derived = crypto.hkdfSync(
    'sha384',
    Buffer.from(params.ikm),
    Buffer.from(params.salt),
    info,
    lengthBytes
  );
  return Buffer.from(derived);
}

/**
 * RFC 9106 Argon2id password hashing via Cure53-audited @noble/hashes.
 * Encodes in standard PHC string format: $argon2id$v=19$m=...,t=...,p=...$<b64salt>$<b64hash>
 */
export function hashPasswordArgon2id(
  password: string,
  options?: { m?: number; t?: number; p?: number }
): string {
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    throw new Error('Password must be a string between 8 and 256 characters.');
  }

  const m = options?.m ?? ARGON2ID_PROD_PARAMS.m;
  const t = options?.t ?? ARGON2ID_PROD_PARAMS.t;
  const p = options?.p ?? ARGON2ID_PROD_PARAMS.p;

  if (m < ARGON2ID_MIN_FLOOR.m || t < ARGON2ID_MIN_FLOOR.t || p < ARGON2ID_MIN_FLOOR.p) {
    throw new Error(
      `Refusing insecure Argon2id parameters (minimum floor: m>=${ARGON2ID_MIN_FLOOR.m} KiB, t>=${ARGON2ID_MIN_FLOOR.t}, p>=${ARGON2ID_MIN_FLOOR.p}).`
    );
  }

  const salt = crypto.randomBytes(16);
  const hashBytes = argon2id(Buffer.from(password, 'utf8'), salt, {
    m,
    t,
    p,
    dkLen: ARGON2ID_PROD_PARAMS.dkLen,
  });

  const saltB64 = salt.toString('base64url');
  const hashB64 = Buffer.from(hashBytes).toString('base64url');
  return `$argon2id$v=19$m=${m},t=${t},p=${p}$${saltB64}$${hashB64}`;
}

export function verifyPasswordArgon2id(password: string, phcHash: string): boolean {
  if (typeof password !== 'string' || typeof phcHash !== 'string') return false;
  const parts = phcHash.split('$');
  // Expected: ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', saltB64, hashB64]
  if (parts.length !== 6 || parts[1] !== 'argon2id' || parts[2] !== 'v=19') {
    return false;
  }

  const paramMap = new Map<string, number>();
  for (const segment of parts[3].split(',')) {
    const [k, v] = segment.split('=');
    const num = Number(v);
    if (!k || !Number.isInteger(num)) return false;
    paramMap.set(k, num);
  }

  const m = paramMap.get('m') ?? 0;
  const t = paramMap.get('t') ?? 0;
  const p = paramMap.get('p') ?? 0;
  if (m < ARGON2ID_MIN_FLOOR.m || t < ARGON2ID_MIN_FLOOR.t || p < ARGON2ID_MIN_FLOOR.p) {
    return false;
  }

  const salt = Buffer.from(parts[4], 'base64url');
  const expectedHash = Buffer.from(parts[5], 'base64url');
  if (salt.length < 16 || expectedHash.length !== ARGON2ID_PROD_PARAMS.dkLen) {
    return false;
  }

  const derived = Buffer.from(
    argon2id(Buffer.from(password, 'utf8'), salt, {
      m,
      t,
      p,
      dkLen: expectedHash.length,
    })
  );

  return derived.length === expectedHash.length && crypto.timingSafeEqual(derived, expectedHash);
}

/**
 * NIST FIPS 203 ML-KEM-768 post-quantum key establishment via @noble/post-quantum,
 * combined with RFC 5869 HKDF-SHA-384 domain-separated session key derivation.
 */
export function runMlKem768KeyEstablishment(domain = 'session-key-exchange') {
  const { publicKey, secretKey } = ml_kem768.keygen();
  const { cipherText, sharedSecret: senderSharedSecret } = ml_kem768.encapsulate(publicKey);
  const receiverSharedSecret = ml_kem768.decapsulate(cipherText, secretKey);

  const sharedSecretsMatch =
    senderSharedSecret.length === receiverSharedSecret.length &&
    crypto.timingSafeEqual(Buffer.from(senderSharedSecret), Buffer.from(receiverSharedSecret));

  const sessionSalt = crypto.randomBytes(32);
  const senderSessionKey = deriveDomainKeyHkdfSha384({
    ikm: senderSharedSecret,
    salt: sessionSalt,
    domain,
    keyVersion: 1,
    lengthBytes: 32,
  });
  const receiverSessionKey = deriveDomainKeyHkdfSha384({
    ikm: receiverSharedSecret,
    salt: sessionSalt,
    domain,
    keyVersion: 1,
    lengthBytes: 32,
  });

  const sessionKeysMatch = crypto.timingSafeEqual(senderSessionKey, receiverSessionKey);
  const publicKeyFingerprintSha384 = sha384Hex(publicKey);
  const derivedSessionFingerprintSha384 = sha384Hex(senderSessionKey);

  // Zeroize raw key material in buffers after deriving fingerprints
  secretKey.fill(0);
  senderSharedSecret.fill(0);
  receiverSharedSecret.fill(0);
  senderSessionKey.fill(0);
  receiverSessionKey.fill(0);

  return {
    algorithm: 'ML-KEM-768' as const,
    standard: 'NIST FIPS 203' as const,
    kdf: 'HKDF-SHA-384' as const,
    domain,
    publicKeyBytes: publicKey.length,
    ciphertextBytes: cipherText.length,
    sharedSecretBytes: 32,
    sharedSecretsMatch,
    sessionKeysMatch,
    publicKeyFingerprintSha384,
    derivedSessionFingerprintSha384,
  };
}

interface InternalKeyVersionRecord {
  metadata: KeyVersionMetadata;
  // Server-memory only! Never serialized or returned to clients/Firestore.
  ephemeralKekBytes?: Buffer;
}

interface InternalAgentIdentity {
  publicInfo: AgentCryptoIdentityPublic;
  publicKey: Uint8Array;
  // Server-memory only! Never serialized or returned to clients/Firestore.
  secretKey: Uint8Array;
}

interface NonceEntry {
  expiresAtMs: number;
}

export { KMS_CRYPTO_KEY_RESOURCE_REGEX };

export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_AUTH_TAG_BYTES = 16;

function decodeStrictBase64(
  value: unknown,
  fieldName: string,
  options?: { allowEmpty?: boolean }
): Buffer {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected base64 string.`);
  }
  if (value.length === 0) {
    if (options?.allowEmpty) {
      return Buffer.alloc(0);
    }
    throw new Error(`Invalid ${fieldName}: base64 value must not be empty.`);
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error(`Malformed base64 encoding in ${fieldName}.`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error(`Non-canonical or corrupted base64 encoding in ${fieldName}.`);
  }
  return decoded;
}

export interface QuantumShieldOptions {
  kmsKeyResource?: string;
  masterSeedHex?: string;
  nodeEnv?: string;
  stateStore?: SecurityStateStore;
  kmsProvider?: KmsProvider;
  verifyKmsOnStartup?: boolean;
  allowManagedSoftwareKek?: boolean;
}

export interface RevokeKeyVersionOptions {
  version: number;
  actor: string;
  reason: string;
  isVerifiedAdmin: boolean;
  /**
   * Only disable the underlying Google Cloud KMS CryptoKeyVersion when explicitly
   * requested AND `migrationCompleted` is confirmed true.
   */
  disableInKms?: boolean;
  /**
   * Never destroy old KMS versions immediately unless explicitly requested AND
   * `migrationCompleted` is confirmed true.
   */
  scheduleKmsDestruction?: boolean;
  migrationCompleted?: boolean;
}

export class QuantumShieldEngine {
  private readonly kmsKeyResource: string | null;
  private readonly kmsMode: KmsMode;
  private readonly kmsProvider: KmsProvider;
  private readonly stateStore: SecurityStateStore;
  private readonly masterSeed: Buffer;
  private readonly nodeEnv: string;

  private activeKeyVersion = 1;
  private readonly keyVersions = new Map<number, InternalKeyVersionRecord>();
  private readonly rotationHistory: KeyRotationEvent[] = [];
  private readonly agentIdentities = new Map<string, InternalAgentIdentity>();
  private readonly agentNonceCache = new Map<string, NonceEntry>();
  private readonly kaggleRequestIdCache = new Map<string, NonceEntry>();
  private readonly auditLog: ShieldAuditRecord[] = [];
  private lastRecoveryCheckAt = new Date().toISOString();
  private hydratedFromDurableStore = false;

  constructor(options?: QuantumShieldOptions) {
    this.nodeEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();
    const configuredKms = (options?.kmsKeyResource ?? process.env.GOD_KMS_KEY_RESOURCE ?? '').trim();

    if (options?.kmsProvider) {
      if (
        this.nodeEnv === 'production' &&
        !options.kmsProvider.isProductionSafe &&
        !options.allowManagedSoftwareKek
      ) {
        throw new Error(
          'Production requires a Google Cloud KMS provider. Refusing non-production KMS adapter.'
        );
      }
      this.kmsProvider = options.kmsProvider;
      this.kmsMode = options.kmsProvider.mode;
      this.kmsKeyResource = options.kmsProvider.keyResourceName;
    } else if (configuredKms) {
      this.kmsProvider = new GoogleCloudKmsProvider({ kmsKeyResource: configuredKms });
      this.kmsKeyResource = this.kmsProvider.keyResourceName;
      this.kmsMode = 'google_cloud_kms';
    } else {
      // Fail-closed in production: refuse startup without a valid Google Cloud KMS CryptoKey resource
      if (this.nodeEnv === 'production') {
        throw new Error(
          'GOD_KMS_KEY_RESOURCE is required in production. Refusing silent downgrade from Google Cloud KMS envelope encryption.'
        );
      }
      this.kmsProvider = new DevelopmentKmsProvider({
        nodeEnv: this.nodeEnv,
        masterSeedHex: options?.masterSeedHex,
      });
      this.kmsKeyResource = null;
      this.kmsMode = 'ephemeral_dev_kek';
    }

    if (options?.stateStore) {
      if (this.nodeEnv === 'production' && !options.stateStore.isDurableSharedStore) {
        throw new Error(
          'Production requires a durable shared SecurityStateStore. Refusing in-memory development adapter.'
        );
      }
      this.stateStore = options.stateStore;
    } else if (this.nodeEnv === 'production') {
      // Fail closed in production if no durable shared store is configured
      this.stateStore = createSecurityStateStore({ nodeEnv: 'production' });
    } else {
      // Isolated local/unit default when constructed synchronously without explicit durable store
      this.stateStore = new DevelopmentSecurityStateRepository({ nodeEnv: this.nodeEnv });
    }

    const rawSeed = (options?.masterSeedHex ?? process.env.GOD_SHIELD_MASTER_SEED ?? '').trim();
    if (rawSeed && /^[a-fA-F0-9]{64,128}$/.test(rawSeed)) {
      this.masterSeed = Buffer.from(rawSeed, 'hex');
    } else {
      // Cryptographically secure random ephemeral seed in server memory only
      this.masterSeed = crypto.randomBytes(32);
    }

    this.provisionKeyVersion(1, 'system_bootstrap', 'Initial Quantum Shield v1.0 key version');
    this.bootstrapAgentIdentities();
  }

  public getStateStore(): SecurityStateStore {
    return this.stateStore;
  }

  public getKmsProvider(): KmsProvider {
    return this.kmsProvider;
  }

  /**
   * Hydrate key versions, revocations, agent public-key history, and audit trails from the
   * configured durable SecurityStateStore, and verify KMS availability when configured.
   */
  public async hydrateFromStore(options?: { verifyKms?: boolean }): Promise<void> {
    const health = await this.stateStore.healthCheck();
    if (!health.ok) {
      throw new Error(`Security state store unavailable: ${health.detail}`);
    }

    let kmsPrimaryVersionName: string | null = null;
    if (this.kmsMode === 'google_cloud_kms' && (options?.verifyKms ?? this.nodeEnv === 'production')) {
      const meta = await this.kmsProvider.verifyAvailability();
      kmsPrimaryVersionName = meta.primaryVersionName;
    }

    // 1. Hydrate or bootstrap durable key versions
    const persistedKeys = await this.stateStore.keyVersions.listAll();
    if (persistedKeys.length === 0) {
      const initialLocal = this.keyVersions.get(1);
      const initialRecord: PersistedKeyVersionRecord = {
        ...(initialLocal?.metadata ?? {
          version: 1,
          keyId: 'god-qs-kv1',
          algorithm: 'AES-256-GCM',
          kdf: 'HKDF-SHA-384',
          kmsMode: this.kmsMode,
          kmsResourceRef: this.kmsKeyResource,
          status: 'active',
          createdAt: new Date().toISOString(),
          fingerprintSha384: sha384Hex(
            Buffer.from(`${this.kmsKeyResource || 'local-dev'}:kv1`, 'utf8')
          ).slice(0, 32),
        }),
        kmsCryptoKeyVersionName: kmsPrimaryVersionName,
        kmsVersionState: this.kmsMode === 'google_cloud_kms' ? 'ENABLED' : 'LOCAL_EPHEMERAL',
      };
      await this.stateStore.keyVersions.upsert(initialRecord);
      await this.stateStore.keyVersions.recordRotationEvent({
        id: `krot-init-v1`,
        timestamp: initialRecord.createdAt,
        action: 'initial_provision',
        fromVersion: null,
        toVersion: 1,
        actor: 'system_bootstrap',
        reason: 'Initial durable Quantum Shield v1.0 key version',
        kmsCryptoKeyVersionName: kmsPrimaryVersionName,
      });
      this.syncKeyVersionCache([initialRecord]);
    } else {
      this.syncKeyVersionCache(persistedKeys);
    }

    // 2. Hydrate durable agent identities & preserve persisted revocations/key histories
    const persistedAgents = await this.stateStore.agentIdentities.listAll();
    const persistedById = new Map(persistedAgents.map((a) => [a.agentId, a]));

    for (const [agentId, localEntry] of this.agentIdentities.entries()) {
      const existing = persistedById.get(agentId);
      if (existing) {
        if (existing.status === 'revoked') {
          // Preserve durable revocation across restarts and zeroize local signing key
          localEntry.publicInfo = {
            agentId: existing.agentId,
            agentName: existing.agentName,
            algorithm: 'ML-DSA-65',
            standard: 'NIST FIPS 204',
            keyId: existing.keyId,
            publicKeyFingerprintSha384: existing.publicKeyFingerprintSha384,
            publicKeyBytes: existing.publicKeyBytes,
            status: 'revoked',
            credentialTtlSeconds: existing.credentialTtlSeconds,
            issuedAt: existing.issuedAt,
            expiresAt: existing.expiresAt,
            revokedAt: existing.revokedAt,
            messagesSigned: existing.messagesSigned,
            verificationsPassed: existing.verificationsPassed,
            verificationsFailed: existing.verificationsFailed,
            permissions: existing.permissions,
          };
          localEntry.publicKey = Uint8Array.from(Buffer.from(existing.publicKeyB64, 'base64'));
          localEntry.secretKey.fill(0);
        } else {
          // Active agent across restart or multi-instance startup:
          // Never persist private signing keys; register this instance's fresh ephemeral
          // public key in agentKeyHistory while keeping prior keys as 'rotated' so
          // signatures from other instances / pre-restart remain verifiable.
          const nextKeyVersion = existing.currentKeyVersion + 1;
          const instanceKeyId = `mldsa65-${agentId}-v${nextKeyVersion}-${crypto.randomBytes(4).toString('hex')}`;
          const publicKeyB64 = Buffer.from(localEntry.publicKey).toString('base64');
          const issuedAt = localEntry.publicInfo.issuedAt;
          const expiresAt = localEntry.publicInfo.expiresAt;

          localEntry.publicInfo = {
            ...localEntry.publicInfo,
            keyId: instanceKeyId,
            status: 'active',
            messagesSigned: existing.messagesSigned,
            verificationsPassed: existing.verificationsPassed,
            verificationsFailed: existing.verificationsFailed,
            permissions: existing.permissions,
          };

          const rotationHistory = [
            {
              keyId: instanceKeyId,
              keyVersion: nextKeyVersion,
              issuedAt,
              expiresAt,
              actor: 'instance_bootstrap',
              reason: 'Process startup ephemeral ML-DSA-65 signing key registration (private key never persisted)',
            },
            ...(existing.rotationHistory ?? []),
          ].slice(0, 25);

          await this.stateStore.agentKeyHistory.markRotatedForAgent(agentId, instanceKeyId);
          await this.stateStore.agentKeyHistory.recordKey({
            keyId: instanceKeyId,
            agentId,
            keyVersion: nextKeyVersion,
            algorithm: 'ML-DSA-65',
            publicKeyB64,
            publicKeyFingerprintSha384: localEntry.publicInfo.publicKeyFingerprintSha384,
            publicKeyBytes: localEntry.publicInfo.publicKeyBytes,
            status: 'active',
            issuedAt,
            expiresAt,
            actor: 'instance_bootstrap',
          });
          await this.stateStore.agentIdentities.upsert({
            ...localEntry.publicInfo,
            currentKeyVersion: nextKeyVersion,
            publicKeyB64,
            rotationHistory,
            updatedAt: issuedAt,
          });
        }
      } else {
        const publicKeyB64 = Buffer.from(localEntry.publicKey).toString('base64');
        const persistedRecord: PersistedAgentIdentityRecord = {
          ...localEntry.publicInfo,
          currentKeyVersion: 1,
          publicKeyB64,
          rotationHistory: [
            {
              keyId: localEntry.publicInfo.keyId,
              keyVersion: 1,
              issuedAt: localEntry.publicInfo.issuedAt,
              expiresAt: localEntry.publicInfo.expiresAt,
              actor: 'system_bootstrap',
              reason: 'Initial ML-DSA-65 identity',
            },
          ],
          updatedAt: localEntry.publicInfo.issuedAt,
        };
        await this.stateStore.agentIdentities.upsert(persistedRecord);
        await this.stateStore.agentKeyHistory.recordKey({
          keyId: localEntry.publicInfo.keyId,
          agentId: localEntry.publicInfo.agentId,
          keyVersion: 1,
          algorithm: 'ML-DSA-65',
          publicKeyB64,
          publicKeyFingerprintSha384: localEntry.publicInfo.publicKeyFingerprintSha384,
          publicKeyBytes: localEntry.publicInfo.publicKeyBytes,
          status: 'active',
          issuedAt: localEntry.publicInfo.issuedAt,
          expiresAt: localEntry.publicInfo.expiresAt,
          actor: 'system_bootstrap',
        });
      }
    }

    this.hydratedFromDurableStore = true;
    this.lastRecoveryCheckAt = new Date().toISOString();
  }

  private syncKeyVersionCache(records: PersistedKeyVersionRecord[]): void {
    const existingLocalKeks = new Map<number, Buffer | undefined>();
    for (const [ver, entry] of this.keyVersions.entries()) {
      existingLocalKeks.set(ver, entry.ephemeralKekBytes);
    }

    this.keyVersions.clear();
    let activeVer = 0;
    for (const rec of records) {
      let kekBytes = existingLocalKeks.get(rec.version);
      if (this.kmsMode === 'ephemeral_dev_kek' && rec.status !== 'revoked' && !kekBytes) {
        const salt = Buffer.from(`god-quantum-shield-kek-salt-v${rec.version}`, 'utf8');
        kekBytes = deriveDomainKeyHkdfSha384({
          ikm: this.masterSeed,
          salt,
          domain: 'envelope-kek',
          keyVersion: rec.version,
          lengthBytes: 32,
        });
      }
      if (rec.status === 'revoked' && kekBytes) {
        kekBytes.fill(0);
        kekBytes = undefined;
      }

      this.keyVersions.set(rec.version, {
        metadata: { ...rec },
        ephemeralKekBytes: kekBytes,
      });

      if (rec.status === 'active' && rec.version > activeVer) {
        activeVer = rec.version;
      }
    }

    if (activeVer > 0) {
      this.activeKeyVersion = activeVer;
    }
  }

  private provisionKeyVersion(version: number, actor: string, reason: string): KeyVersionMetadata {
    const salt = Buffer.from(`god-quantum-shield-kek-salt-v${version}`, 'utf8');
    const kekBytes =
      this.kmsMode === 'ephemeral_dev_kek'
        ? deriveDomainKeyHkdfSha384({
            ikm: this.masterSeed,
            salt,
            domain: 'envelope-kek',
            keyVersion: version,
            lengthBytes: 32,
          })
        : undefined;

    const keyId = `god-qs-kv${version}`;
    const fingerprintInput =
      kekBytes ?? Buffer.from(`${this.kmsKeyResource}:kv${version}`, 'utf8');
    const nowIso = new Date().toISOString();

    const metadata: KeyVersionMetadata = {
      version,
      keyId,
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA-384',
      kmsMode: this.kmsMode,
      kmsResourceRef: this.kmsKeyResource,
      status: 'active',
      createdAt: nowIso,
      fingerprintSha384: sha384Hex(fingerprintInput).slice(0, 32),
    };

    this.keyVersions.set(version, {
      metadata,
      ephemeralKekBytes: kekBytes,
    });
    this.activeKeyVersion = version;

    this.rotationHistory.unshift({
      id: `krot-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: nowIso,
      action: version === 1 ? 'initial_provision' : 'rotation',
      fromVersion: version === 1 ? null : version - 1,
      toVersion: version,
      actor,
      reason,
    });

    this.recordAudit({
      eventType: version === 1 ? 'KEY_INITIALIZED' : 'KEY_ROTATED',
      severity: 'info',
      actor,
      target: keyId,
      detail: `${reason} (mode=${this.kmsMode}, version=v${version}).`,
      verified: true,
    });

    return metadata;
  }

  private bootstrapAgentIdentities(): void {
    this.issueAgentIdentity(
      'god_commander',
      'GOD Commander',
      ['mission_orchestration', 'plan_synthesis', 'release_signing'],
      'system_bootstrap'
    );
    for (const spec of NATIVE_SPECIALIST_AGENTS) {
      this.issueAgentIdentity(spec.id, spec.name, spec.toolPermissions, 'system_bootstrap');
    }
  }

  public issueAgentIdentity(
    agentId: string,
    agentName: string,
    permissions: string[],
    actor = 'system'
  ): AgentCryptoIdentityPublic {
    const { publicKey, secretKey } = ml_dsa65.keygen();
    const nowMs = Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + AGENT_CREDENTIAL_TTL_SECONDS * 1000).toISOString();
    const keyId = `mldsa65-${agentId}-${crypto.randomBytes(4).toString('hex')}`;
    const fingerprint = sha384Hex(publicKey).slice(0, 40);

    const publicInfo: AgentCryptoIdentityPublic = {
      agentId,
      agentName,
      algorithm: 'ML-DSA-65',
      standard: 'NIST FIPS 204',
      keyId,
      publicKeyFingerprintSha384: fingerprint,
      publicKeyBytes: publicKey.length,
      status: 'active',
      credentialTtlSeconds: AGENT_CREDENTIAL_TTL_SECONDS,
      issuedAt,
      expiresAt,
      messagesSigned: 0,
      verificationsPassed: 0,
      verificationsFailed: 0,
      permissions: permissions.slice(0, 12),
    };

    const prev = this.agentIdentities.get(agentId);
    if (prev) {
      prev.secretKey.fill(0);
    }

    this.agentIdentities.set(agentId, {
      publicInfo,
      publicKey,
      secretKey,
    });

    this.recordAudit({
      eventType: 'AGENT_IDENTITY_ISSUED',
      severity: 'info',
      actor,
      target: agentId,
      detail: `Issued ML-DSA-65 identity (${keyId}, TTL=${AGENT_CREDENTIAL_TTL_SECONDS}s).`,
      verified: true,
    });

    return { ...publicInfo };
  }

  public revokeAgentIdentity(agentId: string, actor: string, reason: string): AgentCryptoIdentityPublic {
    const entry = this.agentIdentities.get(agentId);
    if (!entry) {
      throw new Error(`Unknown agent identity "${agentId}".`);
    }
    entry.secretKey.fill(0);
    entry.publicInfo.status = 'revoked';
    entry.publicInfo.revokedAt = new Date().toISOString();

    this.recordAudit({
      eventType: 'AGENT_IDENTITY_REVOKED',
      severity: 'critical',
      actor,
      target: agentId,
      detail: `Emergency revoked ML-DSA-65 identity ${entry.publicInfo.keyId}: ${reason}`,
      verified: true,
    });

    return { ...entry.publicInfo };
  }

  public recordAudit(entry: Omit<ShieldAuditRecord, 'id' | 'timestamp'>): ShieldAuditRecord {
    const full: ShieldAuditRecord = {
      id: `qsaud-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.auditLog.unshift(full);
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.length = MAX_AUDIT_ENTRIES;
    }
    return full;
  }

  public rotateDataKey(actor: string, reason = 'Scheduled key rotation'): KeyVersionMetadata {
    if (this.nodeEnv === 'production' || this.kmsMode === 'google_cloud_kms') {
      throw new Error(
        'Synchronous rotateDataKey() is disabled in production / Google Cloud KMS mode. Use await rotateDataKeyAsync().'
      );
    }
    const prev = this.keyVersions.get(this.activeKeyVersion);
    if (prev && prev.metadata.status === 'active') {
      prev.metadata.status = 'decrypt_only';
      prev.metadata.rotatedAt = new Date().toISOString();
    }
    const nextVersion = this.activeKeyVersion + 1;
    return this.provisionKeyVersion(nextVersion, actor, reason);
  }

  /**
   * Durable, concurrency-safe key rotation backed by Google Cloud KMS (when configured)
   * and atomic persistence in SecurityStateStore. Keeps previous versions available for
   * legitimate decryption during migration.
   */
  public async rotateDataKeyAsync(
    actor: string,
    reason = 'Scheduled key rotation'
  ): Promise<PersistedKeyVersionRecord> {
    let kmsCryptoKeyVersionName: string | null = null;
    let kmsVersionState: KmsCryptoKeyVersionState = 'LOCAL_EPHEMERAL';

    if (this.kmsMode === 'google_cloud_kms') {
      // Authenticate via server ADC, verify key resource, create new KMS version & promote primary
      const createdKmsVersion = await this.kmsProvider.createKeyVersion({ makePrimary: true });
      kmsCryptoKeyVersionName = createdKmsVersion.name;
      kmsVersionState = createdKmsVersion.state;
    }

    const rotated = await this.stateStore.keyVersions.rotateAtomically({
      actor,
      reason,
      kmsMode: this.kmsMode,
      kmsResourceRef: this.kmsKeyResource,
      kmsCryptoKeyVersionName,
      kmsVersionState,
      buildNextMetadata: (nextVersion) => {
        const keyId = `god-qs-kv${nextVersion}`;
        const fingerprintInput =
          kmsCryptoKeyVersionName
            ? Buffer.from(`${kmsCryptoKeyVersionName}:kv${nextVersion}`, 'utf8')
            : Buffer.from(`${this.kmsKeyResource || 'local-dev'}:kv${nextVersion}`, 'utf8');
        return {
          keyId,
          fingerprintSha384: sha384Hex(fingerprintInput).slice(0, 32),
          kmsCryptoKeyVersionName,
          kmsVersionState,
          metadata: { rotatedBy: actor, reason },
        };
      },
    });

    if (this.kmsMode === 'ephemeral_dev_kek') {
      await this.kmsProvider.createKeyVersion({ makePrimary: true });
    }

    const allVersions = await this.stateStore.keyVersions.listAll();
    this.syncKeyVersionCache(allVersions);
    this.rotationHistory.unshift(rotated.rotationEvent);
    if (this.rotationHistory.length > 200) {
      this.rotationHistory.length = 200;
    }

    const audit = this.recordAudit({
      eventType: 'KEY_ROTATED',
      severity: 'info',
      actor,
      target: rotated.newVersion.keyId,
      detail: `${reason} (mode=${this.kmsMode}, version=v${rotated.newVersion.version}${kmsCryptoKeyVersionName ? `, kmsVersion=${kmsCryptoKeyVersionName}` : ''}).`,
      verified: true,
    });
    await this.stateStore.auditEvents.record(audit);

    return { ...rotated.newVersion };
  }

  public revokeKeyVersion(version: number, actor: string, reason: string): KeyVersionMetadata {
    if (this.nodeEnv === 'production' || this.kmsMode === 'google_cloud_kms') {
      throw new Error(
        'Synchronous revokeKeyVersion() is disabled in production / Google Cloud KMS mode. Use await revokeKeyVersionAsync().'
      );
    }
    const entry = this.keyVersions.get(version);
    if (!entry) {
      throw new Error(`Key version v${version} does not exist.`);
    }
    if (entry.ephemeralKekBytes) {
      entry.ephemeralKekBytes.fill(0);
      entry.ephemeralKekBytes = undefined;
    }
    const nowIso = new Date().toISOString();
    entry.metadata.status = 'revoked';
    entry.metadata.revokedAt = nowIso;
    entry.metadata.revocationReason = reason;

    this.rotationHistory.unshift({
      id: `krev-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: nowIso,
      action: 'emergency_revocation',
      fromVersion: version,
      toVersion: null,
      actor,
      reason,
    });

    this.recordAudit({
      eventType: 'KEY_REVOKED',
      severity: 'critical',
      actor,
      target: entry.metadata.keyId,
      detail: `Emergency revoked key version v${version}: ${reason}`,
      verified: true,
    });

    // If the active key version was revoked, automatically provision a fresh active version so recovery continues cleanly
    if (version === this.activeKeyVersion) {
      this.provisionKeyVersion(
        version + 1,
        actor,
        `Automatic replacement after emergency revocation of v${version}`
      );
    }

    return { ...entry.metadata };
  }

  /**
   * Durable administrator-authorized key version revocation with safe KMS state handling:
   * - Requires verified administrator authorization (`isVerifiedAdmin === true`).
   * - Never destroys old KMS versions immediately unless `scheduleKmsDestruction` AND
   *   `migrationCompleted` are explicitly confirmed.
   * - Never disables a KMS version required for existing data unless `disableInKms` AND
   *   `migrationCompleted` are explicitly confirmed.
   */
  public async revokeKeyVersionAsync(
    params: RevokeKeyVersionOptions
  ): Promise<{
    revokedVersion: PersistedKeyVersionRecord;
    revocationRecord: KeyRevocationRecord;
    replacementVersion: PersistedKeyVersionRecord | null;
  }> {
    if (!params.isVerifiedAdmin) {
      throw new Error(
        'Forbidden: verified administrator authorization is required to revoke a key version.'
      );
    }

    const target =
      (await this.stateStore.keyVersions.getByVersion(params.version)) ??
      (this.keyVersions.get(params.version)?.metadata as PersistedKeyVersionRecord | undefined) ??
      null;

    if (!target) {
      throw new Error(`Key version v${params.version} does not exist.`);
    }

    if ((params.disableInKms || params.scheduleKmsDestruction) && !params.migrationCompleted) {
      throw new Error(
        'Refusing to disable or schedule destruction of a KMS key version before migrationCompleted is confirmed. Application-level revocation can proceed without destroying historical KMS decryptability.'
      );
    }

    const wasActive = target.status === 'active';
    let replacementVersion: PersistedKeyVersionRecord | null = null;

    // If revoking the active version, rotate to a fresh replacement BEFORE any KMS disable/destroy
    if (wasActive) {
      replacementVersion = await this.rotateDataKeyAsync(
        params.actor,
        `Automatic replacement after revocation of v${params.version}`
      );
    }

    let kmsActionTaken: KeyRevocationRecord['kmsActionTaken'] =
      this.kmsMode === 'google_cloud_kms' ? 'application_revocation_only' : 'local_dev_revoked';
    let nextKmsState: KmsCryptoKeyVersionState | undefined = target.kmsVersionState;

    if (this.kmsMode === 'google_cloud_kms' && target.kmsCryptoKeyVersionName) {
      if (params.scheduleKmsDestruction && params.migrationCompleted) {
        const scheduled = await this.kmsProvider.scheduleKeyVersionDestruction(
          target.kmsCryptoKeyVersionName
        );
        nextKmsState = scheduled.state;
        kmsActionTaken = 'kms_destroy_scheduled';
      } else if (params.disableInKms && params.migrationCompleted) {
        const disabled = await this.kmsProvider.disableKeyVersion(target.kmsCryptoKeyVersionName);
        nextKmsState = disabled.state;
        kmsActionTaken = 'kms_version_disabled';
      }
    } else if (this.kmsMode === 'ephemeral_dev_kek') {
      try {
        await this.kmsProvider.disableKeyVersion(
          `local-dev-kek/cryptoKeyVersions/${params.version}`
        );
      } catch {
        // Local version may not exist if hydrated from durable store
      }
      nextKmsState = 'DISABLED';
    }

    const nowIso = new Date().toISOString();
    const audit = this.recordAudit({
      eventType: 'KEY_REVOKED',
      severity: 'critical',
      actor: params.actor,
      target: target.keyId,
      detail: `Revoked key version v${params.version} (${kmsActionTaken}): ${params.reason}`,
      verified: true,
    });
    await this.stateStore.auditEvents.record(audit);

    const updatedVersion =
      (await this.stateStore.keyVersions.markRevoked({
        version: params.version,
        revokedAt: nowIso,
        reason: params.reason,
        kmsVersionState: nextKmsState,
      })) ?? {
        ...target,
        status: 'revoked' as const,
        revokedAt: nowIso,
        revocationReason: params.reason,
        kmsVersionState: nextKmsState,
      };

    const revocationRecord = await this.stateStore.keyRevocations.recordRevocation({
      id: `krev-${crypto.randomUUID().slice(0, 10)}`,
      keyId: updatedVersion.keyId,
      versionId: params.version,
      kmsCryptoKeyVersionName: updatedVersion.kmsCryptoKeyVersionName ?? null,
      reason: params.reason,
      revokedAt: nowIso,
      authorizedAdmin: params.actor,
      auditEventId: audit.id,
      kmsActionTaken,
    });

    const revEvent: KeyRotationEvent & { kmsCryptoKeyVersionName?: string | null } = {
      id: revocationRecord.id,
      timestamp: nowIso,
      action: 'emergency_revocation',
      fromVersion: params.version,
      toVersion: replacementVersion ? replacementVersion.version : null,
      actor: params.actor,
      reason: params.reason,
      kmsCryptoKeyVersionName: updatedVersion.kmsCryptoKeyVersionName ?? null,
    };
    await this.stateStore.keyVersions.recordRotationEvent(revEvent);
    this.rotationHistory.unshift(revEvent);

    const allVersions = await this.stateStore.keyVersions.listAll();
    this.syncKeyVersionCache(allVersions);

    return {
      revokedVersion: updatedVersion,
      revocationRecord,
      replacementVersion,
    };
  }

  public async issueAgentIdentityAsync(
    agentId: string,
    agentName: string,
    permissions: string[],
    actor = 'system',
    reason = 'Operator identity issuance'
  ): Promise<PersistedAgentIdentityRecord> {
    const existing = await this.stateStore.agentIdentities.getByAgentId(agentId);
    const nextKeyVersion = (existing?.currentKeyVersion ?? 0) + 1;

    const { publicKey, secretKey } = ml_dsa65.keygen();
    const nowMs = Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + AGENT_CREDENTIAL_TTL_SECONDS * 1000).toISOString();
    const keyId = `mldsa65-${agentId}-v${nextKeyVersion}-${crypto.randomBytes(4).toString('hex')}`;
    const fingerprint = sha384Hex(publicKey).slice(0, 40);
    const publicKeyB64 = Buffer.from(publicKey).toString('base64');

    const publicInfo: AgentCryptoIdentityPublic = {
      agentId,
      agentName,
      algorithm: 'ML-DSA-65',
      standard: 'NIST FIPS 204',
      keyId,
      publicKeyFingerprintSha384: fingerprint,
      publicKeyBytes: publicKey.length,
      status: 'active',
      credentialTtlSeconds: AGENT_CREDENTIAL_TTL_SECONDS,
      issuedAt,
      expiresAt,
      messagesSigned: existing?.messagesSigned ?? 0,
      verificationsPassed: existing?.verificationsPassed ?? 0,
      verificationsFailed: existing?.verificationsFailed ?? 0,
      permissions: permissions.slice(0, 12),
    };

    const prevLocal = this.agentIdentities.get(agentId);
    if (prevLocal) {
      prevLocal.secretKey.fill(0);
    }
    this.agentIdentities.set(agentId, {
      publicInfo,
      publicKey,
      secretKey,
    });

    const rotationHistory = [
      { keyId, keyVersion: nextKeyVersion, issuedAt, expiresAt, actor, reason },
      ...(existing?.rotationHistory ?? []),
    ].slice(0, 25);

    const persisted: PersistedAgentIdentityRecord = {
      ...publicInfo,
      currentKeyVersion: nextKeyVersion,
      publicKeyB64,
      rotationHistory,
      updatedAt: issuedAt,
    };

    await this.stateStore.agentKeyHistory.markRotatedForAgent(agentId, keyId);
    await this.stateStore.agentKeyHistory.recordKey({
      keyId,
      agentId,
      keyVersion: nextKeyVersion,
      algorithm: 'ML-DSA-65',
      publicKeyB64,
      publicKeyFingerprintSha384: fingerprint,
      publicKeyBytes: publicKey.length,
      status: 'active',
      issuedAt,
      expiresAt,
      actor,
    });
    await this.stateStore.agentIdentities.upsert(persisted);

    const audit = this.recordAudit({
      eventType: 'AGENT_IDENTITY_ISSUED',
      severity: 'info',
      actor,
      target: agentId,
      detail: `Issued ML-DSA-65 identity (${keyId}, v${nextKeyVersion}, TTL=${AGENT_CREDENTIAL_TTL_SECONDS}s).`,
      verified: true,
    });
    await this.stateStore.auditEvents.record(audit);

    return persisted;
  }

  public async revokeAgentIdentityAsync(
    agentId: string,
    actor: string,
    reason: string
  ): Promise<PersistedAgentIdentityRecord> {
    const persisted = await this.stateStore.agentIdentities.getByAgentId(agentId);
    const local = this.agentIdentities.get(agentId);
    if (!persisted && !local) {
      throw new Error(`Unknown agent identity "${agentId}".`);
    }

    const nowIso = new Date().toISOString();
    if (local) {
      local.secretKey.fill(0);
      local.publicInfo.status = 'revoked';
      local.publicInfo.revokedAt = nowIso;
    }

    await this.stateStore.agentKeyHistory.markRevokedForAgent(agentId, nowIso);
    const updated = await this.stateStore.agentIdentities.markRevoked({
      agentId,
      revokedAt: nowIso,
      reason,
    });

    const audit = this.recordAudit({
      eventType: 'AGENT_IDENTITY_REVOKED',
      severity: 'critical',
      actor,
      target: agentId,
      detail: `Emergency revoked ML-DSA-65 identity ${updated?.keyId || local?.publicInfo.keyId}: ${reason}`,
      verified: true,
    });
    await this.stateStore.auditEvents.record(audit);

    if (updated) return updated;
    return {
      ...local!.publicInfo,
      currentKeyVersion: 1,
      publicKeyB64: Buffer.from(local!.publicKey).toString('base64'),
      revocationReason: reason,
      rotationHistory: [],
      updatedAt: nowIso,
    };
  }

  public async getAgentKeyHistoryAsync(agentId: string): Promise<AgentKeyHistoryRecord[]> {
    return this.stateStore.agentKeyHistory.listByAgentId(agentId);
  }

  /**
   * Envelope-encrypt sensitive UTF-8 plaintext using AES-256-GCM + per-record random DEK
   * wrapped via Google Cloud KMS (production) or HKDF-SHA-384 ephemeral dev KEK (dev/preview).
   */
  public async encryptEnvelope(params: {
    plaintext: string;
    domain: string;
    aadContext: string;
    actor?: string;
  }): Promise<EncryptedEnvelope> {
    if (this.hydratedFromDurableStore || this.stateStore.isDurableSharedStore) {
      const durableActive = await this.stateStore.keyVersions.getActive();
      if (durableActive) {
        this.activeKeyVersion = durableActive.version;
        if (!this.keyVersions.has(durableActive.version)) {
          this.syncKeyVersionCache(await this.stateStore.keyVersions.listAll());
        }
      }
    }

    const activeEntry = this.keyVersions.get(this.activeKeyVersion);
    if (!activeEntry || activeEntry.metadata.status !== 'active') {
      throw new Error('No active encryption key version available. Rotate keys before encrypting.');
    }

    if (await this.stateStore.keyRevocations.isVersionRevoked(activeEntry.metadata.version)) {
      throw new Error(`Key version v${activeEntry.metadata.version} has been revoked.`);
    }

    const domain = params.domain.trim();
    if (!domain) throw new Error('Domain label is required for envelope encryption.');

    // Per-record cryptographically secure random 256-bit DEK and 96-bit GCM IV
    const rawDek = crypto.randomBytes(32);
    const dekSalt = crypto.randomBytes(16);
    const domainDek = deriveDomainKeyHkdfSha384({
      ikm: rawDek,
      salt: dekSalt,
      domain,
      keyVersion: activeEntry.metadata.version,
      lengthBytes: 32,
    });

    const aadString = `god-qs-v1|kv${activeEntry.metadata.version}|${domain}|${params.aadContext}`;
    const aadBuf = Buffer.from(aadString, 'utf8');
    const iv = crypto.randomBytes(AES_GCM_IV_BYTES);

    const cipher = crypto.createCipheriv('aes-256-gcm', domainDek, iv, {
      authTagLength: AES_GCM_AUTH_TAG_BYTES,
    });
    cipher.setAAD(aadBuf);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(params.plaintext, 'utf8')),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    // Bundle rawDek + dekSalt (48 bytes) for KEK wrapping
    const dekMaterial = Buffer.concat([rawDek, dekSalt]);
    let wrappedDekB64: string;
    let dekIvB64: string | undefined;
    let dekTagB64: string | undefined;
    let kmsCryptoKeyVersionName: string | null = null;

    if (this.kmsMode === 'google_cloud_kms') {
      const wrapped = await this.kmsProvider.encrypt({
        plaintext: dekMaterial,
        aad: aadBuf,
        keyVersionNumber: activeEntry.metadata.version,
      });
      wrappedDekB64 = wrapped.ciphertext.toString('base64');
      kmsCryptoKeyVersionName = wrapped.cryptoKeyVersionName;
    } else {
      if (!activeEntry.ephemeralKekBytes) {
        throw new Error('Active key version has no available KEK material.');
      }
      const dekIv = crypto.randomBytes(AES_GCM_IV_BYTES);
      const kekCipher = crypto.createCipheriv('aes-256-gcm', activeEntry.ephemeralKekBytes, dekIv, {
        authTagLength: AES_GCM_AUTH_TAG_BYTES,
      });
      kekCipher.setAAD(aadBuf);
      const wrapped = Buffer.concat([kekCipher.update(dekMaterial), kekCipher.final()]);
      wrappedDekB64 = wrapped.toString('base64');
      dekIvB64 = dekIv.toString('base64');
      dekTagB64 = kekCipher.getAuthTag().toString('base64');
    }

    // Zeroize transient DEK buffers immediately
    rawDek.fill(0);
    domainDek.fill(0);
    dekMaterial.fill(0);

    const envelope: EncryptedEnvelope = {
      schemaVersion: 'god-qs-v1',
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA-384',
      kmsMode: this.kmsMode,
      ...(kmsCryptoKeyVersionName ? { kmsCryptoKeyVersionName } : {}),
      keyVersion: activeEntry.metadata.version,
      keyId: activeEntry.metadata.keyId,
      domain,
      wrappedDekB64,
      ...(dekIvB64 ? { dekIvB64 } : {}),
      ...(dekTagB64 ? { dekTagB64 } : {}),
      ivB64: iv.toString('base64'),
      authTagB64: authTag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64'),
      aadSha384: sha384Hex(aadBuf),
      createdAt: new Date().toISOString(),
    };

    this.recordAudit({
      eventType: 'ENVELOPE_ENCRYPT',
      severity: 'info',
      actor: params.actor || 'system',
      target: `${activeEntry.metadata.keyId}:${domain}`,
      detail: `Envelope-encrypted payload (${ciphertext.length} bytes) with AES-256-GCM + HKDF-SHA-384.`,
      verified: true,
    });

    return envelope;
  }

  public async decryptEnvelope(params: {
    envelope: EncryptedEnvelope;
    aadContext: string;
    actor?: string;
  }): Promise<string> {
    const { envelope } = params;
    if (envelope.schemaVersion !== 'god-qs-v1' || envelope.algorithm !== 'AES-256-GCM') {
      throw new Error('Unsupported or downgraded encryption envelope algorithm.');
    }

    // Check shared durable store for cross-instance revocations or newly rotated key versions
    let keyEntry = this.keyVersions.get(envelope.keyVersion);
    if (this.hydratedFromDurableStore || this.stateStore.isDurableSharedStore) {
      const persistedVer = await this.stateStore.keyVersions.getByVersion(envelope.keyVersion);
      if (persistedVer) {
        if (!keyEntry) {
          this.syncKeyVersionCache(await this.stateStore.keyVersions.listAll());
          keyEntry = this.keyVersions.get(envelope.keyVersion);
        } else {
          keyEntry.metadata.status = persistedVer.status;
          keyEntry.metadata.revokedAt = persistedVer.revokedAt;
          keyEntry.metadata.revocationReason = persistedVer.revocationReason;
        }
      }
      if (await this.stateStore.keyRevocations.isVersionRevoked(envelope.keyVersion)) {
        this.recordAudit({
          eventType: 'ENVELOPE_VERIFY_FAILED',
          severity: 'critical',
          actor: params.actor || 'system',
          target: keyEntry?.metadata.keyId || `god-qs-kv${envelope.keyVersion}`,
          detail: `Blocked decrypt attempt using durably revoked key version v${envelope.keyVersion}.`,
          verified: false,
        });
        throw new Error(`Key version v${envelope.keyVersion} has been revoked.`);
      }
    }

    if (!keyEntry) {
      throw new Error(`Unknown key version v${envelope.keyVersion}.`);
    }
    if (keyEntry.metadata.status === 'revoked') {
      this.recordAudit({
        eventType: 'ENVELOPE_VERIFY_FAILED',
        severity: 'critical',
        actor: params.actor || 'system',
        target: keyEntry.metadata.keyId,
        detail: `Blocked decrypt attempt using revoked key version v${envelope.keyVersion}.`,
        verified: false,
      });
      throw new Error(`Key version v${envelope.keyVersion} has been revoked.`);
    }

    const aadString = `god-qs-v1|kv${envelope.keyVersion}|${envelope.domain}|${params.aadContext}`;
    const aadBuf = Buffer.from(aadString, 'utf8');
    if (sha384Hex(aadBuf) !== envelope.aadSha384) {
      this.recordAudit({
        eventType: 'ENVELOPE_VERIFY_FAILED',
        severity: 'warning',
        actor: params.actor || 'system',
        target: keyEntry.metadata.keyId,
        detail: 'AAD context mismatch detected during envelope decryption.',
        verified: false,
      });
      throw new Error('Envelope AAD context mismatch — refusing decryption.');
    }

    let dekMaterial: Buffer | null = null;
    let domainDek: Buffer | null = null;
    try {
      // Strictly validate payload IV, authentication tag, and ciphertext before decrypting (V-01)
      const ivBuf = decodeStrictBase64(envelope.ivB64, 'ivB64');
      if (ivBuf.length !== AES_GCM_IV_BYTES) {
        throw new Error(
          `Invalid AES-256-GCM IV length: expected ${AES_GCM_IV_BYTES} bytes, received ${ivBuf.length} bytes.`
        );
      }
      const authTagBuf = decodeStrictBase64(envelope.authTagB64, 'authTagB64');
      if (authTagBuf.length !== AES_GCM_AUTH_TAG_BYTES) {
        throw new Error(
          `Invalid AES-256-GCM authentication tag length: expected ${AES_GCM_AUTH_TAG_BYTES} bytes, received ${authTagBuf.length} bytes.`
        );
      }
      const ciphertextBuf = decodeStrictBase64(envelope.ciphertextB64, 'ciphertextB64', {
        allowEmpty: true,
      });
      const wrappedDekBuf = decodeStrictBase64(envelope.wrappedDekB64, 'wrappedDekB64');

      if (envelope.kmsMode === 'google_cloud_kms') {
        if (this.kmsMode !== 'google_cloud_kms') {
          throw new Error('Cloud KMS resource is not configured to unwrap KMS-encrypted DEK.');
        }
        const unwrapped = await this.kmsProvider.decrypt({
          ciphertext: wrappedDekBuf,
          aad: aadBuf,
          keyVersionNumber: envelope.keyVersion,
          keyVersionName: envelope.kmsCryptoKeyVersionName ?? null,
        });
        dekMaterial = unwrapped.plaintext;
      } else {
        if (!keyEntry.ephemeralKekBytes || !envelope.dekIvB64 || !envelope.dekTagB64) {
          throw new Error('Missing KEK or wrapping authentication tag for decryption.');
        }
        const dekIvBuf = decodeStrictBase64(envelope.dekIvB64, 'dekIvB64');
        if (dekIvBuf.length !== AES_GCM_IV_BYTES) {
          throw new Error(
            `Invalid DEK AES-256-GCM IV length: expected ${AES_GCM_IV_BYTES} bytes, received ${dekIvBuf.length} bytes.`
          );
        }
        const dekTagBuf = decodeStrictBase64(envelope.dekTagB64, 'dekTagB64');
        if (dekTagBuf.length !== AES_GCM_AUTH_TAG_BYTES) {
          throw new Error(
            `Invalid DEK AES-256-GCM authentication tag length: expected ${AES_GCM_AUTH_TAG_BYTES} bytes, received ${dekTagBuf.length} bytes.`
          );
        }
        if (wrappedDekBuf.length !== 48) {
          throw new Error(
            `Invalid wrapped DEK ciphertext length: expected 48 bytes, received ${wrappedDekBuf.length} bytes.`
          );
        }

        const kekDecipher = crypto.createDecipheriv(
          'aes-256-gcm',
          keyEntry.ephemeralKekBytes,
          dekIvBuf,
          { authTagLength: AES_GCM_AUTH_TAG_BYTES }
        );
        kekDecipher.setAAD(aadBuf);
        kekDecipher.setAuthTag(dekTagBuf);
        dekMaterial = Buffer.concat([kekDecipher.update(wrappedDekBuf), kekDecipher.final()]);
      }

      if (dekMaterial.length !== 48) {
        throw new Error('Invalid unwrapped DEK material length.');
      }

      const rawDek = dekMaterial.subarray(0, 32);
      const dekSalt = dekMaterial.subarray(32, 48);
      domainDek = deriveDomainKeyHkdfSha384({
        ikm: rawDek,
        salt: dekSalt,
        domain: envelope.domain,
        keyVersion: envelope.keyVersion,
        lengthBytes: 32,
      });

      const decipher = crypto.createDecipheriv('aes-256-gcm', domainDek, ivBuf, {
        authTagLength: AES_GCM_AUTH_TAG_BYTES,
      });
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(authTagBuf);

      const plaintextBuf = Buffer.concat([decipher.update(ciphertextBuf), decipher.final()]);

      this.recordAudit({
        eventType: 'ENVELOPE_DECRYPT',
        severity: 'info',
        actor: params.actor || 'system',
        target: `${keyEntry.metadata.keyId}:${envelope.domain}`,
        detail: `Verified 128-bit GCM auth tag & decrypted envelope (v${envelope.keyVersion}).`,
        verified: true,
      });

      return plaintextBuf.toString('utf8');
    } catch (err) {
      this.recordAudit({
        eventType: 'ENVELOPE_VERIFY_FAILED',
        severity: 'critical',
        actor: params.actor || 'system',
        target: `${keyEntry.metadata.keyId}:${envelope.domain}`,
        detail: `AES-256-GCM authentication or KEK unwrap failed: ${err instanceof Error ? err.message : 'tamper detected'}`,
        verified: false,
      });
      throw err;
    } finally {
      dekMaterial?.fill(0);
      domainDek?.fill(0);
    }
  }

  public async rewrapEnvelopeToActiveKey(params: {
    envelope: EncryptedEnvelope;
    aadContext: string;
    actor?: string;
  }): Promise<EncryptedEnvelope> {
    const plaintext = await this.decryptEnvelope({
      envelope: params.envelope,
      aadContext: params.aadContext,
      actor: params.actor,
    });
    return this.encryptEnvelope({
      plaintext,
      domain: params.envelope.domain,
      aadContext: params.aadContext,
      actor: params.actor,
    });
  }

  /**
   * Sign a structured agent message using the agent's unique NIST FIPS 204 ML-DSA-65 identity.
   */
  public signAgentMessage(params: {
    agentId: string;
    audience: string;
    payload: Record<string, unknown>;
    ttlSeconds?: number;
    nowMs?: number;
  }): SignedAgentMessage {
    const identity = this.agentIdentities.get(params.agentId);
    if (!identity) {
      throw new Error(`No ML-DSA-65 cryptographic identity found for agent "${params.agentId}".`);
    }
    if (identity.publicInfo.status !== 'active') {
      throw new Error(`Agent identity "${params.agentId}" is revoked and cannot sign messages.`);
    }

    const nowMs = params.nowMs ?? Date.now();
    const identityExpiresMs = Date.parse(identity.publicInfo.expiresAt);
    if (Number.isNaN(identityExpiresMs) || nowMs > identityExpiresMs) {
      this.recordAudit({
        eventType: 'AGENT_VERIFY_FAILED',
        severity: 'warning',
        actor: params.agentId,
        target: params.audience,
        detail: `Blocked signing with expired ML-DSA-65 agent identity "${params.agentId}" (expired ${identity.publicInfo.expiresAt}).`,
        verified: false,
      });
      throw new Error(
        `Agent identity "${params.agentId}" has expired (${identity.publicInfo.expiresAt}) and must be re-issued before signing.`
      );
    }

    const activeIdentity = identity;
    const ttlSec = Math.max(30, Math.min(3600, params.ttlSeconds ?? 300));
    const messageId = `msg-${crypto.randomUUID()}`;
    const nonce = crypto.randomBytes(16).toString('base64url');
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSec * 1000).toISOString();
    const payloadSha384 = sha384Hex(canonicalizeJson(params.payload));

    const unsignedHeader = {
      schemaVersion: 'god-qs-msg-v1' as const,
      algorithm: 'ML-DSA-65' as const,
      agentId: activeIdentity.publicInfo.agentId,
      keyId: activeIdentity.publicInfo.keyId,
      messageId,
      nonce,
      issuedAt,
      expiresAt,
      audience: params.audience,
      payloadSha384,
    };

    const signingBytes = Buffer.from(canonicalizeJson(unsignedHeader), 'utf8');
    const sigBytes = ml_dsa65.sign(signingBytes, activeIdentity.secretKey);
    activeIdentity.publicInfo.messagesSigned += 1;

    this.recordAudit({
      eventType: 'AGENT_MESSAGE_SIGNED',
      severity: 'info',
      actor: activeIdentity.publicInfo.agentId,
      target: params.audience,
      detail: `Signed message ${messageId} with ML-DSA-65 (${activeIdentity.publicInfo.keyId}).`,
      verified: true,
    });

    return {
      ...unsignedHeader,
      payload: params.payload,
      signatureB64: Buffer.from(sigBytes).toString('base64'),
    };
  }

  /**
   * Durable multi-instance agent message signing: checks shared SecurityStateStore
   * so revocations and expirations applied across instances immediately block signing here too.
   */
  public async signAgentMessageAsync(params: {
    agentId: string;
    audience: string;
    payload: Record<string, unknown>;
    ttlSeconds?: number;
    nowMs?: number;
  }): Promise<SignedAgentMessage> {
    const nowMs = params.nowMs ?? Date.now();
    const persisted = await this.stateStore.agentIdentities.getByAgentId(params.agentId);
    if (persisted && persisted.status !== 'active') {
      const local = this.agentIdentities.get(params.agentId);
      if (local) {
        local.secretKey.fill(0);
        local.publicInfo.status = 'revoked';
        local.publicInfo.revokedAt = persisted.revokedAt;
      }
      throw new Error(`Agent identity "${params.agentId}" is revoked and cannot sign messages.`);
    }
    if (persisted) {
      const persistedExpiresMs = Date.parse(persisted.expiresAt);
      if (Number.isNaN(persistedExpiresMs) || nowMs > persistedExpiresMs) {
        const audit = this.recordAudit({
          eventType: 'AGENT_VERIFY_FAILED',
          severity: 'warning',
          actor: params.agentId,
          target: params.audience,
          detail: `Blocked signing with expired durable ML-DSA-65 identity "${params.agentId}" (expired ${persisted.expiresAt}).`,
          verified: false,
        });
        await this.stateStore.auditEvents.record(audit);
        throw new Error(
          `Agent identity "${params.agentId}" has expired (${persisted.expiresAt}) and must be re-issued before signing.`
        );
      }
    }

    const signed = this.signAgentMessage({ ...params, nowMs });
    await this.stateStore.agentIdentities.incrementCounters(params.agentId, {
      messagesSigned: 1,
    });
    return signed;
  }

  /**
   * Verify a signed ML-DSA-65 agent message with expiry check, payload digest check,
   * identity revocation check, and replay protection.
   */
  public verifyAgentMessage(
    message: SignedAgentMessage,
    options?: { enforceReplayProtection?: boolean; nowMs?: number }
  ): { valid: boolean; reason?: string } {
    const nowMs = options?.nowMs ?? Date.now();
    const enforceReplay = options?.enforceReplayProtection ?? true;
    const identity = this.agentIdentities.get(message.agentId);

    const recordFailure = (eventType: ShieldAuditEventType, reason: string) => {
      if (identity) {
        identity.publicInfo.verificationsFailed += 1;
      }
      this.recordAudit({
        eventType,
        severity: 'critical',
        actor: message.agentId || 'unknown',
        target: message.messageId || 'unknown',
        detail: reason,
        verified: false,
      });
      return { valid: false, reason };
    };

    if (message.algorithm !== 'ML-DSA-65' || message.schemaVersion !== 'god-qs-msg-v1') {
      return recordFailure('AGENT_VERIFY_FAILED', 'Unsupported or downgraded signature algorithm.');
    }

    if (!identity) {
      return recordFailure('AGENT_VERIFY_FAILED', `Unknown agent identity "${message.agentId}".`);
    }

    if (identity.publicInfo.status !== 'active') {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Agent identity "${message.agentId}" has been revoked.`
      );
    }

    if (identity.publicInfo.keyId !== message.keyId) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Key ID mismatch (expected ${identity.publicInfo.keyId}, got ${message.keyId}).`
      );
    }

    const identityExpiresMs = Date.parse(identity.publicInfo.expiresAt);
    if (Number.isNaN(identityExpiresMs) || nowMs > identityExpiresMs) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Agent identity "${message.agentId}" credential has expired (${identity.publicInfo.expiresAt}).`
      );
    }

    const issuedMs = Date.parse(message.issuedAt);
    const expiresMs = Date.parse(message.expiresAt);
    if (Number.isNaN(issuedMs) || Number.isNaN(expiresMs)) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Invalid message timestamps.');
    }
    if (nowMs > expiresMs) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Signed agent message credential has expired.');
    }
    if (issuedMs > nowMs + REPLAY_MAX_SKEW_SECONDS * 1000) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Message timestamp exceeds allowed future clock skew.');
    }

    const computedPayloadSha384 = sha384Hex(canonicalizeJson(message.payload));
    if (computedPayloadSha384 !== message.payloadSha384) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        'Payload SHA-384 digest mismatch — message payload was tampered with.'
      );
    }

    const unsignedHeader = {
      schemaVersion: message.schemaVersion,
      algorithm: message.algorithm,
      agentId: message.agentId,
      keyId: message.keyId,
      messageId: message.messageId,
      nonce: message.nonce,
      issuedAt: message.issuedAt,
      expiresAt: message.expiresAt,
      audience: message.audience,
      payloadSha384: message.payloadSha384,
    };
    const signingBytes = Buffer.from(canonicalizeJson(unsignedHeader), 'utf8');
    const sigBytes = Uint8Array.from(Buffer.from(message.signatureB64, 'base64'));

    let sigOk = false;
    try {
      sigOk = ml_dsa65.verify(sigBytes, signingBytes, identity.publicKey);
    } catch {
      sigOk = false;
    }

    if (!sigOk) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `ML-DSA-65 cryptographic signature verification failed for ${message.agentId}.`
      );
    }

    if (enforceReplay) {
      this.pruneNonceCache(this.agentNonceCache, nowMs);
      const replayKey = `${message.agentId}:${message.messageId}:${message.nonce}`;
      if (this.agentNonceCache.has(replayKey)) {
        return recordFailure(
          'AGENT_REPLAY_BLOCKED',
          `Replay attack blocked: duplicate agent messageId/nonce "${message.messageId}".`
        );
      }
      this.agentNonceCache.set(replayKey, { expiresAtMs: expiresMs + 60_000 });
    }

    identity.publicInfo.verificationsPassed += 1;
    this.recordAudit({
      eventType: 'AGENT_MESSAGE_VERIFIED',
      severity: 'info',
      actor: message.agentId,
      target: message.messageId,
      detail: `Verified ML-DSA-65 signature & replay nonce for ${message.agentId}.`,
      verified: true,
    });

    return { valid: true };
  }

  /**
   * Durable multi-instance agent message verification:
   * - Resolves public key from shared `agentKeyHistory` / `agentIdentities` (allowing
   *   Instance B to verify signatures created on Instance A and immediately honoring revocations).
   * - Atomically claims replay nonce via `ReplayProtectionRepository.claimNonce()`.
   */
  public async verifyAgentMessageAsync(
    message: SignedAgentMessage,
    options?: { enforceReplayProtection?: boolean; nowMs?: number }
  ): Promise<{ valid: boolean; reason?: string }> {
    const nowMs = options?.nowMs ?? Date.now();
    const enforceReplay = options?.enforceReplayProtection ?? true;

    const persistedIdentity = await this.stateStore.agentIdentities.getByAgentId(message.agentId);
    const localIdentity = this.agentIdentities.get(message.agentId);
    const historicalKey = await this.stateStore.agentKeyHistory.getByKeyId(message.keyId);

    const recordFailure = async (eventType: ShieldAuditEventType, reason: string) => {
      if (localIdentity) {
        localIdentity.publicInfo.verificationsFailed += 1;
      }
      await this.stateStore.agentIdentities.incrementCounters(message.agentId, {
        verificationsFailed: 1,
      });
      const audit = this.recordAudit({
        eventType,
        severity: 'critical',
        actor: message.agentId || 'unknown',
        target: message.messageId || 'unknown',
        detail: reason,
        verified: false,
      });
      await this.stateStore.auditEvents.record(audit);
      return { valid: false, reason };
    };

    if (message.algorithm !== 'ML-DSA-65' || message.schemaVersion !== 'god-qs-msg-v1') {
      return recordFailure('AGENT_VERIFY_FAILED', 'Unsupported or downgraded signature algorithm.');
    }

    if (!persistedIdentity && !localIdentity) {
      return recordFailure('AGENT_VERIFY_FAILED', `Unknown agent identity "${message.agentId}".`);
    }

    const effectiveStatus = persistedIdentity?.status ?? localIdentity?.publicInfo.status;
    if (effectiveStatus !== 'active') {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Agent identity "${message.agentId}" has been revoked.`
      );
    }

    let verifyPublicKey: Uint8Array | null = null;
    let resolvedKeyExpiresAt: string | undefined;
    if (historicalKey) {
      if (historicalKey.agentId !== message.agentId) {
        return recordFailure('AGENT_VERIFY_FAILED', 'Key ID does not belong to signing agent.');
      }
      if (historicalKey.status === 'revoked') {
        return recordFailure(
          'AGENT_VERIFY_FAILED',
          `Signing key "${message.keyId}" has been revoked.`
        );
      }
      resolvedKeyExpiresAt = historicalKey.expiresAt;
      verifyPublicKey = Uint8Array.from(Buffer.from(historicalKey.publicKeyB64, 'base64'));
    } else if (persistedIdentity && persistedIdentity.keyId === message.keyId) {
      resolvedKeyExpiresAt = persistedIdentity.expiresAt;
      verifyPublicKey = Uint8Array.from(Buffer.from(persistedIdentity.publicKeyB64, 'base64'));
    } else if (localIdentity && localIdentity.publicInfo.keyId === message.keyId) {
      resolvedKeyExpiresAt = localIdentity.publicInfo.expiresAt;
      verifyPublicKey = localIdentity.publicKey;
    } else {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Key ID mismatch (unknown or unissued keyId "${message.keyId}" for agent "${message.agentId}").`
      );
    }

    const effectiveIdentityExpiresAt =
      persistedIdentity?.expiresAt ?? localIdentity?.publicInfo.expiresAt;
    const identityExpiresMs = effectiveIdentityExpiresAt
      ? Date.parse(effectiveIdentityExpiresAt)
      : Number.NaN;
    if (Number.isNaN(identityExpiresMs) || nowMs > identityExpiresMs) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Agent identity "${message.agentId}" credential has expired (${effectiveIdentityExpiresAt || 'invalid'}).`
      );
    }

    const keyExpiresMs = resolvedKeyExpiresAt ? Date.parse(resolvedKeyExpiresAt) : Number.NaN;
    if (Number.isNaN(keyExpiresMs) || nowMs > keyExpiresMs) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `Signing key "${message.keyId}" for agent "${message.agentId}" has expired (${resolvedKeyExpiresAt || 'invalid'}).`
      );
    }

    const issuedMs = Date.parse(message.issuedAt);
    const expiresMs = Date.parse(message.expiresAt);
    if (Number.isNaN(issuedMs) || Number.isNaN(expiresMs)) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Invalid message timestamps.');
    }
    if (nowMs > expiresMs) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Signed agent message credential has expired.');
    }
    if (issuedMs > nowMs + REPLAY_MAX_SKEW_SECONDS * 1000) {
      return recordFailure('AGENT_VERIFY_FAILED', 'Message timestamp exceeds allowed future clock skew.');
    }

    const computedPayloadSha384 = sha384Hex(canonicalizeJson(message.payload));
    if (computedPayloadSha384 !== message.payloadSha384) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        'Payload SHA-384 digest mismatch — message payload was tampered with.'
      );
    }

    const unsignedHeader = {
      schemaVersion: message.schemaVersion,
      algorithm: message.algorithm,
      agentId: message.agentId,
      keyId: message.keyId,
      messageId: message.messageId,
      nonce: message.nonce,
      issuedAt: message.issuedAt,
      expiresAt: message.expiresAt,
      audience: message.audience,
      payloadSha384: message.payloadSha384,
    };
    const signingBytes = Buffer.from(canonicalizeJson(unsignedHeader), 'utf8');
    const sigBytes = Uint8Array.from(Buffer.from(message.signatureB64, 'base64'));

    let sigOk = false;
    try {
      sigOk = ml_dsa65.verify(sigBytes, signingBytes, verifyPublicKey);
    } catch {
      sigOk = false;
    }

    if (!sigOk) {
      return recordFailure(
        'AGENT_VERIFY_FAILED',
        `ML-DSA-65 cryptographic signature verification failed for ${message.agentId}.`
      );
    }

    if (enforceReplay) {
      const replayKey = `${message.agentId}:${message.messageId}:${message.nonce}`;
      const claim = await this.stateStore.replayProtection.claimNonce({
        replayKey,
        scope: 'agent_message',
        nonce: message.nonce,
        agentId: message.agentId,
        requestId: message.messageId,
        observedTimestampIso: message.issuedAt,
        expiresAtMs: expiresMs + 60_000,
        nowMs,
      });
      if (!claim.accepted) {
        return recordFailure(
          'AGENT_REPLAY_BLOCKED',
          `Replay attack blocked: duplicate agent messageId/nonce "${message.messageId}".`
        );
      }
    }

    if (localIdentity) {
      localIdentity.publicInfo.verificationsPassed += 1;
    }
    await this.stateStore.agentIdentities.incrementCounters(message.agentId, {
      verificationsPassed: 1,
    });
    const audit = this.recordAudit({
      eventType: 'AGENT_MESSAGE_VERIFIED',
      severity: 'info',
      actor: message.agentId,
      target: message.messageId,
      detail: `Verified ML-DSA-65 signature & durable replay nonce for ${message.agentId}.`,
      verified: true,
    });
    await this.stateStore.auditEvents.record(audit);

    return { valid: true };
  }

  /**
   * Sign and verify software release manifests using ML-DSA-65 (NIST FIPS 204).
   */
  public signReleaseManifest(params: {
    releaseVersion: string;
    artifactName: string;
    artifactContent: string | Buffer;
    signerAgentId?: string;
    nowMs?: number;
  }): SignedReleaseManifest {
    const signerId = params.signerAgentId || 'god_commander';
    const identity = this.agentIdentities.get(signerId);
    if (!identity || identity.publicInfo.status !== 'active') {
      throw new Error(`Active ML-DSA-65 signer "${signerId}" is unavailable.`);
    }

    const nowMs = params.nowMs ?? Date.now();
    const identityExpiresMs = Date.parse(identity.publicInfo.expiresAt);
    if (Number.isNaN(identityExpiresMs) || nowMs > identityExpiresMs) {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: signerId,
        target: params.artifactName,
        detail: `Blocked release signing with expired ML-DSA-65 signer identity "${signerId}" (expired ${identity.publicInfo.expiresAt}).`,
        verified: false,
      });
      throw new Error(
        `Release signer identity "${signerId}" has expired (${identity.publicInfo.expiresAt}) and must be re-issued before signing release manifests.`
      );
    }

    const artifactSha384 = sha384Hex(params.artifactContent);
    const signedAt = new Date(nowMs).toISOString();
    const unsigned = {
      schemaVersion: 'god-qs-release-v1' as const,
      algorithm: 'ML-DSA-65' as const,
      releaseVersion: params.releaseVersion.trim().slice(0, 64),
      artifactName: params.artifactName.trim().slice(0, 128),
      artifactSha384,
      signerAgentId: signerId,
      keyId: identity.publicInfo.keyId,
      signedAt,
    };

    const sigBytes = ml_dsa65.sign(
      Buffer.from(canonicalizeJson(unsigned), 'utf8'),
      identity.secretKey
    );

    this.recordAudit({
      eventType: 'RELEASE_SIGNED',
      severity: 'info',
      actor: signerId,
      target: `${unsigned.artifactName}@${unsigned.releaseVersion}`,
      detail: `Signed software release artifact with ML-DSA-65 (SHA-384: ${artifactSha384.slice(0, 16)}…).`,
      verified: true,
    });

    return {
      ...unsigned,
      signatureB64: Buffer.from(sigBytes).toString('base64'),
    };
  }

  public verifyReleaseManifest(
    manifest: SignedReleaseManifest,
    artifactContent?: string | Buffer,
    options?: { nowMs?: number }
  ): { valid: boolean; reason?: string } {
    const nowMs = options?.nowMs ?? Date.now();
    const identity = this.agentIdentities.get(manifest.signerAgentId);
    if (!identity || identity.publicInfo.status !== 'active') {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: manifest.signerAgentId,
        target: manifest.artifactName,
        detail: 'Release signer identity is missing or revoked.',
        verified: false,
      });
      return { valid: false, reason: 'Release signer identity is missing or revoked.' };
    }

    if (identity.publicInfo.keyId !== manifest.keyId) {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: manifest.signerAgentId,
        target: manifest.artifactName,
        detail: `Release signer key ID mismatch (expected ${identity.publicInfo.keyId}, got ${manifest.keyId}).`,
        verified: false,
      });
      return {
        valid: false,
        reason: `Release signer key ID mismatch (expected ${identity.publicInfo.keyId}, got ${manifest.keyId}).`,
      };
    }

    const identityExpiresMs = Date.parse(identity.publicInfo.expiresAt);
    if (Number.isNaN(identityExpiresMs) || nowMs > identityExpiresMs) {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: manifest.signerAgentId,
        target: manifest.artifactName,
        detail: `Release signer identity "${manifest.signerAgentId}" credential has expired (${identity.publicInfo.expiresAt}).`,
        verified: false,
      });
      return {
        valid: false,
        reason: `Release signer identity "${manifest.signerAgentId}" credential has expired (${identity.publicInfo.expiresAt}).`,
      };
    }

    const signedAtMs = Date.parse(manifest.signedAt);
    if (Number.isNaN(signedAtMs) || signedAtMs > identityExpiresMs) {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: manifest.signerAgentId,
        target: manifest.artifactName,
        detail: 'Release manifest signedAt timestamp is invalid or exceeds signer identity expiration.',
        verified: false,
      });
      return {
        valid: false,
        reason: 'Release manifest timestamp is invalid or outside signer credential validity window.',
      };
    }

    if (artifactContent !== undefined) {
      const actualSha384 = sha384Hex(artifactContent);
      if (actualSha384 !== manifest.artifactSha384) {
        this.recordAudit({
          eventType: 'RELEASE_VERIFY_FAILED',
          severity: 'critical',
          actor: manifest.signerAgentId,
          target: manifest.artifactName,
          detail: 'Release artifact SHA-384 digest mismatch.',
          verified: false,
        });
        return { valid: false, reason: 'Artifact SHA-384 digest does not match signed manifest.' };
      }
    }

    const unsigned = {
      schemaVersion: manifest.schemaVersion,
      algorithm: manifest.algorithm,
      releaseVersion: manifest.releaseVersion,
      artifactName: manifest.artifactName,
      artifactSha384: manifest.artifactSha384,
      signerAgentId: manifest.signerAgentId,
      keyId: manifest.keyId,
      signedAt: manifest.signedAt,
    };

    let sigOk = false;
    try {
      sigOk = ml_dsa65.verify(
        Uint8Array.from(Buffer.from(manifest.signatureB64, 'base64')),
        Buffer.from(canonicalizeJson(unsigned), 'utf8'),
        identity.publicKey
      );
    } catch {
      sigOk = false;
    }

    if (!sigOk) {
      this.recordAudit({
        eventType: 'RELEASE_VERIFY_FAILED',
        severity: 'critical',
        actor: manifest.signerAgentId,
        target: manifest.artifactName,
        detail: 'ML-DSA-65 signature invalid for software release manifest.',
        verified: false,
      });
      return { valid: false, reason: 'ML-DSA-65 release signature verification failed.' };
    }

    this.recordAudit({
      eventType: 'RELEASE_VERIFIED',
      severity: 'info',
      actor: manifest.signerAgentId,
      target: `${manifest.artifactName}@${manifest.releaseVersion}`,
      detail: 'Verified ML-DSA-65 release manifest and SHA-384 digest.',
      verified: true,
    });
    return { valid: true };
  }

  /**
   * Validate timestamp freshness, request ID uniqueness (anti-replay), and HMAC-SHA-384 signature
   * over the exact raw request bytes for machine-to-machine API routes such as Kaggle ingestion.
   */
  public validateApiReplayAndTimestamp(params: {
    requestId: string;
    timestampHeader: string;
    requireHeaders: boolean;
    requireSignature?: boolean;
    signatureHeader?: string;
    rawBody?: Buffer | string;
    rawBodyCanonical?: string;
    sharedSecret?: string;
    nowMs?: number;
  }): { ok: boolean; statusCode?: number; error?: string; replayProtected: boolean } {
    const nowMs = params.nowMs ?? Date.now();
    const requestId = params.requestId.trim();
    const tsRaw = params.timestampHeader.trim();
    const sigRaw = (params.signatureHeader ?? '').trim();
    const requireSignature = Boolean(params.requireSignature);

    if (!requestId && !tsRaw) {
      if (params.requireHeaders || requireSignature || Boolean(sigRaw)) {
        return {
          ok: false,
          statusCode: 400,
          error:
            'Missing required replay-protection headers: provide X-GOD-Request-Id (8-128 chars) and X-GOD-Timestamp (ISO-8601 or Unix seconds).',
          replayProtected: false,
        };
      }
      return { ok: true, replayProtected: false };
    }

    if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(requestId)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'X-GOD-Request-Id must be 8–128 alphanumeric, hyphen, underscore, dot, or colon characters.',
        replayProtected: false,
      };
    }

    let tsMs = Number.NaN;
    if (/^\d{10,13}$/.test(tsRaw)) {
      tsMs = tsRaw.length === 10 ? Number(tsRaw) * 1000 : Number(tsRaw);
    } else {
      tsMs = Date.parse(tsRaw);
    }

    if (!Number.isFinite(tsMs)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'X-GOD-Timestamp must be a valid ISO-8601 timestamp or Unix epoch seconds.',
        replayProtected: false,
      };
    }

    const skewSec = Math.abs(nowMs - tsMs) / 1000;
    if (skewSec > REPLAY_MAX_SKEW_SECONDS) {
      this.recordAudit({
        eventType: 'KAGGLE_TIMESTAMP_REJECTED',
        severity: 'warning',
        actor: 'kaggle_api',
        target: requestId,
        detail: `Rejected request outside ±${REPLAY_MAX_SKEW_SECONDS}s window (skew=${Math.round(skewSec)}s).`,
        verified: false,
      });
      return {
        ok: false,
        statusCode: 401,
        error: `Request timestamp outside allowed ±${REPLAY_MAX_SKEW_SECONDS}s window (skew: ${Math.round(skewSec)}s).`,
        replayProtected: false,
      };
    }

    let verifiedSignatureDigest: string | null = null;
    if (requireSignature || sigRaw) {
      if (!sigRaw) {
        this.recordAudit({
          eventType: 'KAGGLE_AUTH_FAILED',
          severity: 'critical',
          actor: 'kaggle_api',
          target: requestId,
          detail: 'Rejected Kaggle request missing required X-GOD-Signature (HMAC-SHA-384).',
          verified: false,
        });
        return {
          ok: false,
          statusCode: 401,
          error: 'Missing required X-GOD-Signature (HMAC-SHA-384) header.',
          replayProtected: false,
        };
      }
      if (!params.sharedSecret) {
        return {
          ok: false,
          statusCode: 503,
          error: 'Shared webhook signing secret is not configured on the server.',
          replayProtected: false,
        };
      }
      const bodyBytes =
        params.rawBody !== undefined
          ? Buffer.isBuffer(params.rawBody)
            ? params.rawBody
            : Buffer.from(params.rawBody, 'utf8')
          : params.rawBodyCanonical !== undefined
            ? Buffer.from(params.rawBodyCanonical, 'utf8')
            : null;
      if (bodyBytes === null) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Raw request body is unavailable for HMAC-SHA-384 verification.',
          replayProtected: false,
        };
      }

      const providedSig = sigRaw.replace(/^sha384=/i, '').toLowerCase();
      const expectedSig = crypto
        .createHmac('sha384', params.sharedSecret)
        .update(`${tsRaw}.${requestId}.`, 'utf8')
        .update(bodyBytes)
        .digest('hex');

      const isValidHexFormat = /^[0-9a-f]{96}$/.test(providedSig);
      const providedBuf = isValidHexFormat ? Buffer.from(providedSig, 'hex') : Buffer.alloc(0);
      const expectedBuf = Buffer.from(expectedSig, 'hex');
      if (
        !isValidHexFormat ||
        providedBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(providedBuf, expectedBuf)
      ) {
        this.recordAudit({
          eventType: 'KAGGLE_AUTH_FAILED',
          severity: 'critical',
          actor: 'kaggle_api',
          target: requestId,
          detail: 'Rejected Kaggle request with invalid X-GOD-Signature (HMAC-SHA-384).',
          verified: false,
        });
        return {
          ok: false,
          statusCode: 401,
          error: 'Invalid X-GOD-Signature HMAC-SHA-384 digest.',
          replayProtected: false,
        };
      }
      verifiedSignatureDigest = sha384Hex(providedSig);
    }

    this.pruneNonceCache(this.kaggleRequestIdCache, nowMs);
    const sigReplayKey = verifiedSignatureDigest ? `sig:${verifiedSignatureDigest}` : null;
    if (
      this.kaggleRequestIdCache.has(requestId) ||
      (sigReplayKey && this.kaggleRequestIdCache.has(sigReplayKey))
    ) {
      this.recordAudit({
        eventType: 'KAGGLE_REPLAY_BLOCKED',
        severity: 'critical',
        actor: 'kaggle_api',
        target: requestId,
        detail: `Replay attack blocked: duplicate X-GOD-Request-Id or X-GOD-Signature ("${requestId}").`,
        verified: false,
      });
      return {
        ok: false,
        statusCode: 409,
        error: `Replay detected: request "${requestId}" or its signature was already processed.`,
        replayProtected: true,
      };
    }

    const cacheExpiry = nowMs + REPLAY_MAX_SKEW_SECONDS * 2 * 1000;
    this.kaggleRequestIdCache.set(requestId, { expiresAtMs: cacheExpiry });
    if (sigReplayKey) {
      this.kaggleRequestIdCache.set(sigReplayKey, { expiresAtMs: cacheExpiry });
    }

    return { ok: true, replayProtected: true };
  }

  /**
   * Durable multi-instance API replay & timestamp protection backed by
   * atomic `ReplayProtectionRepository.claimNonce()` and raw-byte HMAC-SHA-384 verification.
   */
  public async validateApiReplayAndTimestampAsync(params: {
    requestId: string;
    timestampHeader: string;
    requireHeaders: boolean;
    requireSignature?: boolean;
    signatureHeader?: string;
    rawBody?: Buffer | string;
    rawBodyCanonical?: string;
    sharedSecret?: string;
    nowMs?: number;
  }): Promise<{ ok: boolean; statusCode?: number; error?: string; replayProtected: boolean }> {
    const nowMs = params.nowMs ?? Date.now();
    const requestId = params.requestId.trim();
    const tsRaw = params.timestampHeader.trim();
    const sigRaw = (params.signatureHeader ?? '').trim();
    const requireSignature = Boolean(params.requireSignature);

    if (!requestId && !tsRaw) {
      if (params.requireHeaders || requireSignature || Boolean(sigRaw)) {
        return {
          ok: false,
          statusCode: 400,
          error:
            'Missing required replay-protection headers: provide X-GOD-Request-Id (8-128 chars) and X-GOD-Timestamp (ISO-8601 or Unix seconds).',
          replayProtected: false,
        };
      }
      return { ok: true, replayProtected: false };
    }

    if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(requestId)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'X-GOD-Request-Id must be 8–128 alphanumeric, hyphen, underscore, dot, or colon characters.',
        replayProtected: false,
      };
    }

    let tsMs = Number.NaN;
    if (/^\d{10,13}$/.test(tsRaw)) {
      tsMs = tsRaw.length === 10 ? Number(tsRaw) * 1000 : Number(tsRaw);
    } else {
      tsMs = Date.parse(tsRaw);
    }

    if (!Number.isFinite(tsMs)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'X-GOD-Timestamp must be a valid ISO-8601 timestamp or Unix epoch seconds.',
        replayProtected: false,
      };
    }

    const skewSec = Math.abs(nowMs - tsMs) / 1000;
    if (skewSec > REPLAY_MAX_SKEW_SECONDS) {
      const audit = this.recordAudit({
        eventType: 'KAGGLE_TIMESTAMP_REJECTED',
        severity: 'warning',
        actor: 'kaggle_api',
        target: requestId,
        detail: `Rejected request outside ±${REPLAY_MAX_SKEW_SECONDS}s window (skew=${Math.round(skewSec)}s).`,
        verified: false,
      });
      await this.stateStore.auditEvents.record(audit);
      return {
        ok: false,
        statusCode: 401,
        error: `Request timestamp outside allowed ±${REPLAY_MAX_SKEW_SECONDS}s window (skew: ${Math.round(skewSec)}s).`,
        replayProtected: false,
      };
    }

    let verifiedSignatureDigest: string | null = null;
    if (requireSignature || sigRaw) {
      if (!sigRaw) {
        const audit = this.recordAudit({
          eventType: 'KAGGLE_AUTH_FAILED',
          severity: 'critical',
          actor: 'kaggle_api',
          target: requestId,
          detail: 'Rejected Kaggle request missing required X-GOD-Signature (HMAC-SHA-384).',
          verified: false,
        });
        await this.stateStore.auditEvents.record(audit);
        return {
          ok: false,
          statusCode: 401,
          error: 'Missing required X-GOD-Signature (HMAC-SHA-384) header.',
          replayProtected: false,
        };
      }
      if (!params.sharedSecret) {
        return {
          ok: false,
          statusCode: 503,
          error: 'Shared webhook signing secret is not configured on the server.',
          replayProtected: false,
        };
      }
      const bodyBytes =
        params.rawBody !== undefined
          ? Buffer.isBuffer(params.rawBody)
            ? params.rawBody
            : Buffer.from(params.rawBody, 'utf8')
          : params.rawBodyCanonical !== undefined
            ? Buffer.from(params.rawBodyCanonical, 'utf8')
            : null;
      if (bodyBytes === null) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Raw request body is unavailable for HMAC-SHA-384 verification.',
          replayProtected: false,
        };
      }

      const providedSig = sigRaw.replace(/^sha384=/i, '').toLowerCase();
      const expectedSig = crypto
        .createHmac('sha384', params.sharedSecret)
        .update(`${tsRaw}.${requestId}.`, 'utf8')
        .update(bodyBytes)
        .digest('hex');

      const isValidHexFormat = /^[0-9a-f]{96}$/.test(providedSig);
      const providedBuf = isValidHexFormat ? Buffer.from(providedSig, 'hex') : Buffer.alloc(0);
      const expectedBuf = Buffer.from(expectedSig, 'hex');
      if (
        !isValidHexFormat ||
        providedBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(providedBuf, expectedBuf)
      ) {
        const audit = this.recordAudit({
          eventType: 'KAGGLE_AUTH_FAILED',
          severity: 'critical',
          actor: 'kaggle_api',
          target: requestId,
          detail: 'Rejected Kaggle request with invalid X-GOD-Signature (HMAC-SHA-384).',
          verified: false,
        });
        await this.stateStore.auditEvents.record(audit);
        return {
          ok: false,
          statusCode: 401,
          error: 'Invalid X-GOD-Signature HMAC-SHA-384 digest.',
          replayProtected: false,
        };
      }
      verifiedSignatureDigest = sha384Hex(providedSig);
    }

    const claimExpiryMs = nowMs + REPLAY_MAX_SKEW_SECONDS * 2 * 1000;
    const claim = await this.stateStore.replayProtection.claimNonce({
      replayKey: `kaggle:${requestId}`,
      scope: 'kaggle_api',
      nonce: requestId,
      requestId,
      observedTimestampIso: new Date(tsMs).toISOString(),
      expiresAtMs: claimExpiryMs,
      nowMs,
    });

    if (!claim.accepted) {
      const audit = this.recordAudit({
        eventType: 'KAGGLE_REPLAY_BLOCKED',
        severity: 'critical',
        actor: 'kaggle_api',
        target: requestId,
        detail: `Replay attack blocked: duplicate X-GOD-Request-Id "${requestId}".`,
        verified: false,
      });
      await this.stateStore.auditEvents.record(audit);
      return {
        ok: false,
        statusCode: 409,
        error: `Replay detected: X-GOD-Request-Id "${requestId}" was already processed.`,
        replayProtected: true,
      };
    }

    if (verifiedSignatureDigest) {
      const sigClaim = await this.stateStore.replayProtection.claimNonce({
        replayKey: `kaggle_sig:${verifiedSignatureDigest}`,
        scope: 'kaggle_api',
        nonce: verifiedSignatureDigest,
        requestId,
        observedTimestampIso: new Date(tsMs).toISOString(),
        expiresAtMs: claimExpiryMs,
        nowMs,
      });
      if (!sigClaim.accepted) {
        const audit = this.recordAudit({
          eventType: 'KAGGLE_REPLAY_BLOCKED',
          severity: 'critical',
          actor: 'kaggle_api',
          target: requestId,
          detail: `Replay attack blocked: duplicate X-GOD-Signature digest for request "${requestId}".`,
          verified: false,
        });
        await this.stateStore.auditEvents.record(audit);
        return {
          ok: false,
          statusCode: 409,
          error: 'Replay detected: X-GOD-Signature was already processed.',
          replayProtected: true,
        };
      }
    }

    return { ok: true, replayProtected: true };
  }

  private pruneNonceCache(cache: Map<string, NonceEntry>, nowMs: number): void {
    for (const [key, entry] of cache.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        cache.delete(key);
      }
    }
    if (cache.size > MAX_NONCE_CACHE_ENTRIES) {
      const overflow = cache.size - MAX_NONCE_CACHE_ENTRIES;
      let removed = 0;
      for (const key of cache.keys()) {
        cache.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  /**
   * Honestly inspect incoming HTTP/TLS transport state.
   * NEVER claims quantum-resistant TLS unless an actual verified PQ handshake is observed.
   */
  public inspectTransportStatus(req?: Request): TransportCertificateStatus {
    const forwardedProto = String(req?.headers['x-forwarded-proto'] || '').toLowerCase();
    const socket = req?.socket as TLSSocket | undefined;
    const isDirectTls = Boolean(socket && typeof socket.getProtocol === 'function');
    const directProto = isDirectTls ? socket?.getProtocol() || 'unknown' : null;
    const isHttps = forwardedProto === 'https' || isDirectTls;

    const negotiatedTlsVersion = directProto
      ? directProto
      : isHttps
        ? 'TLS 1.3 (terminated at Cloud Run / Google Front End; socket cipher not directly visible to app container)'
        : 'Plain local HTTP (development loopback only — Cloud Run terminates HTTPS/TLS 1.3 in production)';

    return {
      observedProtocol: isHttps ? 'https' : 'http_local_dev',
      tlsMinimumPolicy: 'TLS 1.3',
      negotiatedTlsVersion,
      // Strict truthfulness: never claim quantum-resistant transport without inspecting the negotiated PQ KEM handshake
      quantumResistantTransportVerified: false,
      transportHonestyNote:
        'Application-layer ML-KEM-768 and ML-DSA-65 are operational and tested locally; network TLS 1.3 is terminated by the edge proxy in Cloud Run and post-quantum TLS key exchange (e.g., X25519MLKEM768) is NOT claimed as verified until edge handshake telemetry confirms it.',
      hstsEnforcedOnHttps: true,
      mutualAuthSupported:
        'Application-layer ML-DSA-65 agent signing + Firebase JWT verification active; outbound mTLS reserved for future external connectors.',
    };
  }

  /**
   * Minimal, strictly non-sensitive public liveness/health summary.
   * Never exposes audit logs, operator emails, agent identities, key fingerprints,
   * rotation history, or KMS resource paths.
   */
  public getPublicHealthStatus(): QuantumShieldPublicHealth {
    return {
      status: 'operational',
      version: QUANTUM_SHIELD_VERSION,
      timestamp: new Date().toISOString(),
      cryptographicPrimitives: {
        symmetricDataEncryption: 'AES-256-GCM',
        keyDerivation: 'HKDF-SHA-384',
        postQuantumKem: 'ML-KEM-768',
        postQuantumSignatures: 'ML-DSA-65',
        passwordHashing: 'Argon2id',
      },
      cloudKmsConfigured: this.kmsMode === 'google_cloud_kms',
      durableSharedStateEnabled: this.stateStore.isDurableSharedStore,
      detailedTelemetryRequiresAdmin: true,
    };
  }

  public getStatusSnapshot(req?: Request): QuantumShieldStatusSnapshot {
    const keyVersionsList = Array.from(this.keyVersions.values())
      .map((v) => ({ ...v.metadata }))
      .sort((a, b) => b.version - a.version);

    const activeKeyCount = keyVersionsList.filter((k) => k.status === 'active').length;
    const decryptOnlyKeyCount = keyVersionsList.filter((k) => k.status === 'decrypt_only').length;
    const revokedKeyCount = keyVersionsList.filter((k) => k.status === 'revoked').length;

    const agentList = Array.from(this.agentIdentities.values()).map((a) => ({ ...a.publicInfo }));
    const activeIdentities = agentList.filter((a) => a.status === 'active').length;
    const revokedIdentities = agentList.filter((a) => a.status === 'revoked').length;

    const failedAlerts = this.auditLog.filter((e) => !e.verified).slice(0, 25);
    const authEventsCount = this.auditLog.filter((e) =>
      e.eventType.includes('AUTH') || e.eventType.includes('VERIFY')
    ).length;
    const replayBlocksCount = this.auditLog.filter((e) => e.eventType.includes('REPLAY')).length;

    const secretManagerRequiredForProd: string[] = [];
    if (!this.kmsKeyResource) secretManagerRequiredForProd.push('GOD_KMS_KEY_RESOURCE');
    if (!process.env.GOD_INGEST_TOKEN?.trim()) secretManagerRequiredForProd.push('GOD_INGEST_TOKEN');
    if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
      secretManagerRequiredForProd.push('GEMINI_API_KEY');
    }

    const recovery: RecoveryReadinessStatus = {
      activeKeyCount,
      decryptOnlyKeyCount,
      revokedKeyCount,
      canDecryptHistoricalVersions: decryptOnlyKeyCount > 0 || activeKeyCount > 0,
      kmsBackedRecovery: this.kmsMode === 'google_cloud_kms',
      durableStateBackend: this.stateStore.backendKind,
      durableSharedStateEnabled: this.stateStore.isDurableSharedStore,
      secretManagerRequiredForProd,
      lastRecoveryCheckAt: this.lastRecoveryCheckAt,
      summary:
        this.kmsMode === 'google_cloud_kms'
          ? `Google Cloud KMS envelope encryption is active with ${this.stateStore.backendKind} shared state. Historical decrypt_only versions remain readable for zero-downtime re-wrapping.`
          : this.nodeEnv === 'production'
            ? `Managed container software KEK mode active (Cloud KMS not configured; state backend=${this.stateStore.backendKind}). Configure GOD_KMS_KEY_RESOURCE to enable Google Cloud KMS envelope encryption.`
            : `Development ephemeral KEK mode active (non-production; state backend=${this.stateStore.backendKind}). Configure GOD_KMS_KEY_RESOURCE and Google Secret Manager before production Cloud Run deployment.`,
    };

    return {
      version: QUANTUM_SHIELD_VERSION,
      timestamp: new Date().toISOString(),
      environment: this.nodeEnv,
      cryptography: {
        symmetricDataEncryption: {
          algorithm: 'AES-256-GCM',
          status: 'operational',
          aadBound: true,
          ivBits: 96,
          tagBits: 128,
        },
        keyManagement: {
          kmsMode: this.kmsMode,
          cloudKmsConfigured: this.kmsMode === 'google_cloud_kms',
          kmsResourceRef: this.kmsKeyResource,
          secretManagerEnvConfigured: Boolean(process.env.GOD_INGEST_TOKEN?.trim()),
          failClosedInProduction: true,
          plaintextMasterKeysInFirestore: false,
          activeKeyVersion: this.activeKeyVersion,
        },
        postQuantumKem: {
          algorithm: 'ML-KEM-768',
          standard: 'NIST FIPS 203',
          library: '@noble/post-quantum (Cure53 audited)',
          status: 'operational',
          publicKeyBytes: 1184,
          ciphertextBytes: 1088,
          sharedSecretBytes: 32,
          sessionKdf: 'HKDF-SHA-384',
        },
        postQuantumSignatures: {
          algorithm: 'ML-DSA-65',
          standard: 'NIST FIPS 204',
          library: '@noble/post-quantum (Cure53 audited)',
          status: 'operational',
          activeIdentities,
          revokedIdentities,
        },
        keyDerivation: {
          algorithm: 'HKDF-SHA-384',
          standard: 'RFC 5869',
          status: 'operational',
        },
        passwordHashing: {
          algorithm: 'Argon2id',
          standard: 'RFC 9106',
          library: '@noble/hashes (Cure53 audited)',
          status: 'operational',
          memoryKiB: ARGON2ID_PROD_PARAMS.m,
          iterations: ARGON2ID_PROD_PARAMS.t,
          parallelism: ARGON2ID_PROD_PARAMS.p,
        },
      },
      keyVersions: keyVersionsList,
      rotationHistory: this.rotationHistory.slice(0, 30),
      transport: this.inspectTransportStatus(req),
      agentIdentities: agentList,
      replayProtection: {
        agentNonceCacheSize: this.agentNonceCache.size,
        kaggleRequestIdCacheSize: this.kaggleRequestIdCache.size,
        maxTimestampSkewSeconds: REPLAY_MAX_SKEW_SECONDS,
      },
      metrics: {
        totalAuditEvents: this.auditLog.length,
        failedVerificationAlerts: failedAlerts.length,
        authEventsCount,
        replayBlocksCount,
      },
      failedAlerts,
      auditLog: this.auditLog.slice(0, 50),
      recovery,
    };
  }

  /**
   * Reads a consistent status snapshot directly from the shared durable SecurityStateStore
   * so multiple Cloud Run instances display identical key versions, revocations, agent
   * public-key histories, replay counts, and audit events.
   */
  public async getStatusSnapshotAsync(req?: Request): Promise<QuantumShieldStatusSnapshot> {
    if (!this.hydratedFromDurableStore && !this.stateStore.isDurableSharedStore) {
      return this.getStatusSnapshot(req);
    }

    const [
      persistedKeys,
      persistedRotations,
      persistedAgents,
      agentNonceCount,
      kaggleNonceCount,
      persistedAudits,
    ] = await Promise.all([
      this.stateStore.keyVersions.listAll(),
      this.stateStore.keyVersions.listRotationEvents(30),
      this.stateStore.agentIdentities.listAll(),
      this.stateStore.replayProtection.countActive('agent_message'),
      this.stateStore.replayProtection.countActive('kaggle_api'),
      this.stateStore.auditEvents.listRecent(50),
    ]);

    if (persistedKeys.length > 0) {
      this.syncKeyVersionCache(persistedKeys);
    }

    const base = this.getStatusSnapshot(req);
    const agentList: AgentCryptoIdentityPublic[] =
      persistedAgents.length > 0
        ? persistedAgents.map((a) => ({
            agentId: a.agentId,
            agentName: a.agentName,
            algorithm: 'ML-DSA-65',
            standard: 'NIST FIPS 204',
            keyId: a.keyId,
            publicKeyFingerprintSha384: a.publicKeyFingerprintSha384,
            publicKeyBytes: a.publicKeyBytes,
            status: a.status,
            credentialTtlSeconds: a.credentialTtlSeconds,
            issuedAt: a.issuedAt,
            expiresAt: a.expiresAt,
            revokedAt: a.revokedAt,
            messagesSigned: a.messagesSigned,
            verificationsPassed: a.verificationsPassed,
            verificationsFailed: a.verificationsFailed,
            permissions: a.permissions,
          }))
        : base.agentIdentities;

    const auditList = persistedAudits.length > 0 ? persistedAudits : base.auditLog;
    const failedAlerts = auditList.filter((e) => !e.verified).slice(0, 25);

    return {
      ...base,
      cryptography: {
        ...base.cryptography,
        postQuantumSignatures: {
          ...base.cryptography.postQuantumSignatures,
          activeIdentities: agentList.filter((a) => a.status === 'active').length,
          revokedIdentities: agentList.filter((a) => a.status === 'revoked').length,
        },
      },
      rotationHistory: persistedRotations.length > 0 ? persistedRotations : base.rotationHistory,
      agentIdentities: agentList,
      replayProtection: {
        agentNonceCacheSize: agentNonceCount,
        kaggleRequestIdCacheSize: kaggleNonceCount,
        maxTimestampSkewSeconds: REPLAY_MAX_SKEW_SECONDS,
      },
      metrics: {
        totalAuditEvents: auditList.length,
        failedVerificationAlerts: failedAlerts.length,
        authEventsCount: auditList.filter(
          (e) => e.eventType.includes('AUTH') || e.eventType.includes('VERIFY')
        ).length,
        replayBlocksCount: auditList.filter((e) => e.eventType.includes('REPLAY')).length,
      },
      failedAlerts,
      auditLog: auditList,
    };
  }
}

// Singleton instance used across Express routes (never exported to React/browser bundles)
let singletonShield: QuantumShieldEngine | null = null;

/**
 * Eagerly initializes the Quantum Shield singleton synchronously (dev/unit compatibility).
 * Fails closed (throws) in production if GOD_KMS_KEY_RESOURCE or durable storage is missing.
 */
export function initializeQuantumShield(options?: QuantumShieldOptions): QuantumShieldEngine {
  singletonShield = new QuantumShieldEngine(options);
  return singletonShield;
}

/**
 * Eagerly initializes the durable SecurityStateStore + QuantumShieldEngine during server boot.
 * Fails closed in production if GOD_KMS_KEY_RESOURCE is missing/invalid, KMS is unreachable,
 * or no durable shared SecurityStateStore is configured and healthy.
 */
export async function initializeQuantumShieldAsync(
  options?: QuantumShieldOptions & { stateStoreOptions?: SecurityStateFactoryOptions }
): Promise<QuantumShieldEngine> {
  const nodeEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();

  // Fail closed on missing/invalid KMS configuration BEFORE attempting DB/network connections
  if (!options?.kmsProvider) {
    const configuredKms = (options?.kmsKeyResource ?? process.env.GOD_KMS_KEY_RESOURCE ?? '').trim();
    if (nodeEnv === 'production' && !configuredKms) {
      throw new Error(
        'GOD_KMS_KEY_RESOURCE is required in production. Refusing silent downgrade from Google Cloud KMS envelope encryption.'
      );
    }
    if (configuredKms && !KMS_CRYPTO_KEY_RESOURCE_REGEX.test(configuredKms)) {
      throw new Error(
        'Invalid GOD_KMS_KEY_RESOURCE format. Expected projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>.'
      );
    }
  }

  const stateStore =
    options?.stateStore ??
    (await initializeSecurityStateStore({
      nodeEnv,
      ...options?.stateStoreOptions,
    }));

  const engine = new QuantumShieldEngine({
    ...options,
    nodeEnv,
    stateStore,
  });

  await engine.hydrateFromStore({
    verifyKms: options?.verifyKmsOnStartup ?? nodeEnv === 'production',
  });

  singletonShield = engine;
  return engine;
}

export function getQuantumShield(): QuantumShieldEngine {
  if (!singletonShield) {
    singletonShield = new QuantumShieldEngine();
  }
  return singletonShield;
}

export function resetQuantumShieldForTesting(): void {
  singletonShield = null;
}
