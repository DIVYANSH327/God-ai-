export const QUANTUM_SHIELD_VERSION = '1.0.0';

export type KeyVersionStatus = 'active' | 'decrypt_only' | 'revoked';

export type KmsMode = 'google_cloud_kms' | 'ephemeral_dev_kek';

export type ShieldAuditSeverity = 'info' | 'warning' | 'critical';

export type ShieldAuditEventType =
  | 'KEY_INITIALIZED'
  | 'KEY_ROTATED'
  | 'KEY_REVOKED'
  | 'ENVELOPE_ENCRYPT'
  | 'ENVELOPE_DECRYPT'
  | 'ENVELOPE_VERIFY_FAILED'
  | 'ML_KEM_ESTABLISHED'
  | 'AGENT_IDENTITY_ISSUED'
  | 'AGENT_MESSAGE_SIGNED'
  | 'AGENT_MESSAGE_VERIFIED'
  | 'AGENT_VERIFY_FAILED'
  | 'AGENT_REPLAY_BLOCKED'
  | 'AGENT_IDENTITY_REVOKED'
  | 'RELEASE_SIGNED'
  | 'RELEASE_VERIFIED'
  | 'RELEASE_VERIFY_FAILED'
  | 'KAGGLE_AUTH_SUCCESS'
  | 'KAGGLE_AUTH_FAILED'
  | 'KAGGLE_REPLAY_BLOCKED'
  | 'KAGGLE_TIMESTAMP_REJECTED'
  | 'ARGON2ID_VERIFIED'
  | 'RECOVERY_CHECK'
  | 'ADMIN_ACCESS_DENIED'
  | 'EMERGENCY_STOP_UPDATED';

export interface KeyVersionMetadata {
  version: number;
  keyId: string;
  algorithm: 'AES-256-GCM';
  kdf: 'HKDF-SHA-384';
  kmsMode: KmsMode;
  kmsResourceRef: string | null;
  kmsCryptoKeyVersionName?: string | null;
  kmsVersionState?: string;
  status: KeyVersionStatus;
  createdAt: string;
  rotatedAt?: string;
  revokedAt?: string;
  revocationReason?: string;
  fingerprintSha384: string;
}

export interface KeyRotationEvent {
  id: string;
  timestamp: string;
  action: 'initial_provision' | 'rotation' | 'emergency_revocation';
  fromVersion: number | null;
  toVersion: number | null;
  actor: string;
  reason: string;
}

export interface EncryptedEnvelope {
  schemaVersion: 'god-qs-v1';
  algorithm: 'AES-256-GCM';
  kdf: 'HKDF-SHA-384';
  kmsMode: KmsMode;
  kmsCryptoKeyVersionName?: string | null;
  keyVersion: number;
  keyId: string;
  domain: string;
  wrappedDekB64: string;
  dekIvB64?: string;
  dekTagB64?: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
  aadSha384: string;
  createdAt: string;
}

export interface AgentCryptoIdentityPublic {
  agentId: string;
  agentName: string;
  algorithm: 'ML-DSA-65';
  standard: 'NIST FIPS 204';
  keyId: string;
  publicKeyFingerprintSha384: string;
  publicKeyBytes: number;
  status: 'active' | 'revoked';
  credentialTtlSeconds: number;
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string;
  messagesSigned: number;
  verificationsPassed: number;
  verificationsFailed: number;
  permissions: string[];
}

export interface SignedAgentMessage {
  schemaVersion: 'god-qs-msg-v1';
  algorithm: 'ML-DSA-65';
  agentId: string;
  keyId: string;
  messageId: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  audience: string;
  payloadSha384: string;
  payload: Record<string, unknown>;
  signatureB64: string;
}

export interface SignedReleaseManifest {
  schemaVersion: 'god-qs-release-v1';
  algorithm: 'ML-DSA-65';
  releaseVersion: string;
  artifactName: string;
  artifactSha384: string;
  signerAgentId: string;
  keyId: string;
  signedAt: string;
  signatureB64: string;
}

export interface ShieldAuditRecord {
  id: string;
  timestamp: string;
  eventType: ShieldAuditEventType;
  severity: ShieldAuditSeverity;
  actor: string;
  target: string;
  detail: string;
  verified: boolean;
}

export interface TransportCertificateStatus {
  observedProtocol: 'https' | 'http_local_dev';
  tlsMinimumPolicy: 'TLS 1.3';
  negotiatedTlsVersion: string;
  quantumResistantTransportVerified: boolean;
  transportHonestyNote: string;
  hstsEnforcedOnHttps: boolean;
  mutualAuthSupported: string;
}

export interface RecoveryReadinessStatus {
  activeKeyCount: number;
  decryptOnlyKeyCount: number;
  revokedKeyCount: number;
  canDecryptHistoricalVersions: boolean;
  kmsBackedRecovery: boolean;
  durableStateBackend?: 'postgres' | 'firestore' | 'development_memory';
  durableSharedStateEnabled?: boolean;
  secretManagerRequiredForProd: string[];
  lastRecoveryCheckAt: string;
  summary: string;
}

export interface QuantumShieldPublicHealth {
  status: 'operational' | 'degraded';
  version: string;
  timestamp: string;
  cryptographicPrimitives: {
    symmetricDataEncryption: 'AES-256-GCM';
    keyDerivation: 'HKDF-SHA-384';
    postQuantumKem: 'ML-KEM-768';
    postQuantumSignatures: 'ML-DSA-65';
    passwordHashing: 'Argon2id';
  };
  cloudKmsConfigured: boolean;
  durableSharedStateEnabled: boolean;
  detailedTelemetryRequiresAdmin: true;
}

export interface QuantumShieldStatusSnapshot {
  version: string;
  timestamp: string;
  environment: string;
  cryptography: {
    symmetricDataEncryption: {
      algorithm: 'AES-256-GCM';
      status: 'operational';
      aadBound: true;
      ivBits: 96;
      tagBits: 128;
    };
    keyManagement: {
      kmsMode: KmsMode;
      cloudKmsConfigured: boolean;
      kmsResourceRef: string | null;
      secretManagerEnvConfigured: boolean;
      failClosedInProduction: true;
      plaintextMasterKeysInFirestore: false;
      activeKeyVersion: number;
    };
    postQuantumKem: {
      algorithm: 'ML-KEM-768';
      standard: 'NIST FIPS 203';
      library: '@noble/post-quantum (Cure53 audited)';
      status: 'operational';
      publicKeyBytes: number;
      ciphertextBytes: number;
      sharedSecretBytes: number;
      sessionKdf: 'HKDF-SHA-384';
    };
    postQuantumSignatures: {
      algorithm: 'ML-DSA-65';
      standard: 'NIST FIPS 204';
      library: '@noble/post-quantum (Cure53 audited)';
      status: 'operational';
      activeIdentities: number;
      revokedIdentities: number;
    };
    keyDerivation: {
      algorithm: 'HKDF-SHA-384';
      standard: 'RFC 5869';
      status: 'operational';
    };
    passwordHashing: {
      algorithm: 'Argon2id';
      standard: 'RFC 9106';
      library: '@noble/hashes (Cure53 audited)';
      status: 'operational';
      memoryKiB: number;
      iterations: number;
      parallelism: number;
    };
  };
  keyVersions: KeyVersionMetadata[];
  rotationHistory: KeyRotationEvent[];
  transport: TransportCertificateStatus;
  agentIdentities: AgentCryptoIdentityPublic[];
  replayProtection: {
    agentNonceCacheSize: number;
    kaggleRequestIdCacheSize: number;
    maxTimestampSkewSeconds: number;
  };
  metrics: {
    totalAuditEvents: number;
    failedVerificationAlerts: number;
    authEventsCount: number;
    replayBlocksCount: number;
  };
  failedAlerts: ShieldAuditRecord[];
  auditLog: ShieldAuditRecord[];
  recovery: RecoveryReadinessStatus;
}
