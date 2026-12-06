import type {
  AgentCryptoIdentityPublic,
  KeyRotationEvent,
  KeyVersionMetadata,
  KmsMode,
  ShieldAuditRecord,
} from '../../shared/quantumShieldTypes.ts';

export type SecurityStateBackendKind = 'postgres' | 'firestore' | 'development_memory';

export type KmsCryptoKeyVersionState =
  | 'ENABLED'
  | 'DISABLED'
  | 'DESTROY_SCHEDULED'
  | 'DESTROYED'
  | 'PENDING_GENERATION'
  | 'LOCAL_EPHEMERAL';

export interface PersistedKeyVersionRecord extends KeyVersionMetadata {
  kmsCryptoKeyVersionName?: string | null;
  kmsVersionState?: KmsCryptoKeyVersionState;
  metadata?: Record<string, unknown>;
}

export interface KeyRevocationRecord {
  id: string;
  keyId: string;
  versionId: number;
  kmsCryptoKeyVersionName?: string | null;
  reason: string;
  revokedAt: string;
  authorizedAdmin: string;
  auditEventId: string;
  kmsActionTaken:
    | 'application_revocation_only'
    | 'kms_version_disabled'
    | 'kms_destroy_scheduled'
    | 'local_dev_revoked';
}

export interface AgentRotationHistoryEntry {
  keyId: string;
  keyVersion: number;
  issuedAt: string;
  expiresAt: string;
  actor: string;
  reason?: string;
}

export interface PersistedAgentIdentityRecord extends AgentCryptoIdentityPublic {
  currentKeyVersion: number;
  // Public key ONLY — private signing keys MUST NEVER be stored in durable repositories
  publicKeyB64: string;
  revocationReason?: string;
  rotationHistory: AgentRotationHistoryEntry[];
  updatedAt: string;
}

export interface AgentKeyHistoryRecord {
  keyId: string;
  agentId: string;
  keyVersion: number;
  algorithm: 'ML-DSA-65';
  // Public key ONLY — private signing keys MUST NEVER be stored in durable repositories
  publicKeyB64: string;
  publicKeyFingerprintSha384: string;
  publicKeyBytes: number;
  status: 'active' | 'rotated' | 'revoked';
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string;
  actor: string;
}

export type ReplayNonceScope = 'agent_message' | 'kaggle_api';

export interface ReplayNonceInput {
  replayKey: string;
  scope: ReplayNonceScope;
  nonce: string;
  agentId?: string;
  requestId?: string;
  observedTimestampIso: string;
  expiresAtMs: number;
  nowMs?: number;
}

export interface ReplayNonceClaimResult {
  accepted: boolean;
  replayDetected: boolean;
  replayKey: string;
  expiresAtIso: string;
}

export interface RateLimitConsumeInput {
  principalId: string;
  operation: string;
  maxRequests: number;
  windowMs: number;
  nowMs?: number;
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  windowStartMs: number;
}

export interface RotateKeyVersionAtomicInput {
  actor: string;
  reason: string;
  kmsMode: KmsMode;
  kmsResourceRef: string | null;
  kmsCryptoKeyVersionName?: string | null;
  kmsVersionState?: KmsCryptoKeyVersionState;
  buildNextMetadata: (nextVersion: number) => {
    keyId: string;
    fingerprintSha384: string;
    kmsCryptoKeyVersionName?: string | null;
    kmsVersionState?: KmsCryptoKeyVersionState;
    metadata?: Record<string, unknown>;
  };
}

export interface KeyVersionRepository {
  getByVersion(version: number): Promise<PersistedKeyVersionRecord | null>;
  getActive(): Promise<PersistedKeyVersionRecord | null>;
  listAll(): Promise<PersistedKeyVersionRecord[]>;
  upsert(record: PersistedKeyVersionRecord): Promise<PersistedKeyVersionRecord>;
  rotateAtomically(input: RotateKeyVersionAtomicInput): Promise<{
    previousVersion: PersistedKeyVersionRecord | null;
    newVersion: PersistedKeyVersionRecord;
    rotationEvent: KeyRotationEvent;
  }>;
  markRevoked(params: {
    version: number;
    revokedAt: string;
    reason: string;
    kmsVersionState?: KmsCryptoKeyVersionState;
  }): Promise<PersistedKeyVersionRecord | null>;
  listRotationEvents(limit?: number): Promise<KeyRotationEvent[]>;
  recordRotationEvent(event: KeyRotationEvent & { kmsCryptoKeyVersionName?: string | null }): Promise<void>;
}

export interface KeyRevocationRepository {
  recordRevocation(record: KeyRevocationRecord): Promise<KeyRevocationRecord>;
  getByVersion(versionId: number): Promise<KeyRevocationRecord | null>;
  isVersionRevoked(versionId: number): Promise<boolean>;
  listAll(limit?: number): Promise<KeyRevocationRecord[]>;
}

export interface AgentIdentityRepository {
  getByAgentId(agentId: string): Promise<PersistedAgentIdentityRecord | null>;
  listAll(): Promise<PersistedAgentIdentityRecord[]>;
  upsert(record: PersistedAgentIdentityRecord): Promise<PersistedAgentIdentityRecord>;
  markRevoked(params: {
    agentId: string;
    revokedAt: string;
    reason: string;
  }): Promise<PersistedAgentIdentityRecord | null>;
  incrementCounters(
    agentId: string,
    delta: { messagesSigned?: number; verificationsPassed?: number; verificationsFailed?: number }
  ): Promise<void>;
}

export interface AgentKeyHistoryRepository {
  recordKey(record: AgentKeyHistoryRecord): Promise<AgentKeyHistoryRecord>;
  getByKeyId(keyId: string): Promise<AgentKeyHistoryRecord | null>;
  listByAgentId(agentId: string): Promise<AgentKeyHistoryRecord[]>;
  markRotatedForAgent(agentId: string, exceptKeyId: string): Promise<void>;
  markRevokedForAgent(agentId: string, revokedAt: string): Promise<void>;
}

export interface ReplayProtectionRepository {
  claimNonce(input: ReplayNonceInput): Promise<ReplayNonceClaimResult>;
  countActive(scope?: ReplayNonceScope, nowMs?: number): Promise<number>;
  pruneExpired(nowMs?: number): Promise<number>;
}

export interface RateLimitRepository {
  consume(input: RateLimitConsumeInput): Promise<RateLimitConsumeResult>;
  pruneExpired(nowMs?: number): Promise<number>;
}

export interface SecurityAuditRepository {
  record(event: ShieldAuditRecord): Promise<ShieldAuditRecord>;
  listRecent(limit?: number): Promise<ShieldAuditRecord[]>;
}

export interface SecurityStateStore {
  readonly backendKind: SecurityStateBackendKind;
  readonly isDurableSharedStore: boolean;
  readonly description: string;
  readonly keyVersions: KeyVersionRepository;
  readonly keyRevocations: KeyRevocationRepository;
  readonly agentIdentities: AgentIdentityRepository;
  readonly agentKeyHistory: AgentKeyHistoryRepository;
  readonly replayProtection: ReplayProtectionRepository;
  readonly rateLimits: RateLimitRepository;
  readonly auditEvents: SecurityAuditRepository;
  healthCheck(): Promise<{ ok: boolean; backendKind: SecurityStateBackendKind; detail: string }>;
  close?(): Promise<void>;
}
