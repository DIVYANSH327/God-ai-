import crypto from 'node:crypto';
import type { KeyRotationEvent, ShieldAuditRecord } from '../../shared/quantumShieldTypes.ts';
import type {
  AgentIdentityRepository,
  AgentKeyHistoryRecord,
  AgentKeyHistoryRepository,
  KeyRevocationRecord,
  KeyRevocationRepository,
  KeyVersionRepository,
  PersistedAgentIdentityRecord,
  PersistedKeyVersionRecord,
  RateLimitConsumeInput,
  RateLimitConsumeResult,
  RateLimitRepository,
  ReplayNonceClaimResult,
  ReplayNonceInput,
  ReplayNonceScope,
  ReplayProtectionRepository,
  RotateKeyVersionAtomicInput,
  SecurityAuditRepository,
  SecurityStateStore,
} from './securityStateTypes.ts';

interface DevNonceEntry {
  scope: ReplayNonceScope;
  nonce: string;
  agentId?: string;
  requestId?: string;
  observedTimestampIso: string;
  expiresAtMs: number;
}

interface DevRateBucket {
  principalId: string;
  operation: string;
  requestCount: number;
  windowStartMs: number;
  windowMs: number;
  expiresAtMs: number;
  updatedAtMs: number;
}

/**
 * Explicitly isolated development/test-only security state adapter.
 *
 * SECURITY INVARIANT:
 * - MUST NEVER be instantiated when NODE_ENV === 'production'.
 * - Not durable across restarts and not shared across Cloud Run instances.
 */
export class DevelopmentSecurityStateRepository implements SecurityStateStore {
  public readonly backendKind = 'development_memory' as const;
  public readonly isDurableSharedStore = false;
  public readonly description =
    'Development-only in-memory security state adapter (forbidden in production; not shared across instances).';

  private readonly keyVersionsMap = new Map<number, PersistedKeyVersionRecord>();
  private readonly revocationsMap = new Map<number, KeyRevocationRecord>();
  private readonly rotationEventsList: KeyRotationEvent[] = [];
  private readonly agentIdentitiesMap = new Map<string, PersistedAgentIdentityRecord>();
  private readonly agentKeyHistoryMap = new Map<string, AgentKeyHistoryRecord>();
  private readonly replayNoncesMap = new Map<string, DevNonceEntry>();
  private readonly rateBucketsMap = new Map<string, DevRateBucket>();
  private readonly auditEventsList: ShieldAuditRecord[] = [];
  private rotationMutex: Promise<void> = Promise.resolve();

  public readonly keyVersions: KeyVersionRepository;
  public readonly keyRevocations: KeyRevocationRepository;
  public readonly agentIdentities: AgentIdentityRepository;
  public readonly agentKeyHistory: AgentKeyHistoryRepository;
  public readonly replayProtection: ReplayProtectionRepository;
  public readonly rateLimits: RateLimitRepository;
  public readonly auditEvents: SecurityAuditRepository;

  constructor(options?: { nodeEnv?: string }) {
    const env = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim();
    if (env === 'production') {
      throw new Error(
        'DevelopmentSecurityStateRepository is forbidden in production. Configure a durable shared backend (PostgreSQL or authorized Firestore).'
      );
    }

    this.keyVersions = {
      getByVersion: async (version) => {
        const found = this.keyVersionsMap.get(version);
        return found ? { ...found } : null;
      },
      getActive: async () => {
        const active = Array.from(this.keyVersionsMap.values())
          .filter((k) => k.status === 'active')
          .sort((a, b) => b.version - a.version)[0];
        return active ? { ...active } : null;
      },
      listAll: async () =>
        Array.from(this.keyVersionsMap.values())
          .map((k) => ({ ...k }))
          .sort((a, b) => b.version - a.version),
      upsert: async (record) => {
        this.keyVersionsMap.set(record.version, { ...record });
        return { ...record };
      },
      rotateAtomically: async (input: RotateKeyVersionAtomicInput) => {
        let release!: () => void;
        const prev = this.rotationMutex;
        this.rotationMutex = new Promise<void>((res) => {
          release = res;
        });
        await prev;
        try {
          const all = Array.from(this.keyVersionsMap.values());
          const maxVersion = all.reduce((max, k) => Math.max(max, k.version), 0);
          const currentActive = all
            .filter((k) => k.status === 'active')
            .sort((a, b) => b.version - a.version)[0] ?? null;

          const nowIso = new Date().toISOString();
          let previousVersion: PersistedKeyVersionRecord | null = null;
          if (currentActive) {
            currentActive.status = 'decrypt_only';
            currentActive.rotatedAt = nowIso;
            this.keyVersionsMap.set(currentActive.version, { ...currentActive });
            previousVersion = { ...currentActive };
          }

          const nextVersionNumber = maxVersion + 1;
          const nextMeta = input.buildNextMetadata(nextVersionNumber);
          const newVersion: PersistedKeyVersionRecord = {
            version: nextVersionNumber,
            keyId: nextMeta.keyId,
            algorithm: 'AES-256-GCM',
            kdf: 'HKDF-SHA-384',
            kmsMode: input.kmsMode,
            kmsResourceRef: input.kmsResourceRef,
            kmsCryptoKeyVersionName:
              nextMeta.kmsCryptoKeyVersionName ?? input.kmsCryptoKeyVersionName ?? null,
            kmsVersionState: nextMeta.kmsVersionState ?? input.kmsVersionState ?? 'LOCAL_EPHEMERAL',
            status: 'active',
            createdAt: nowIso,
            fingerprintSha384: nextMeta.fingerprintSha384,
            metadata: nextMeta.metadata,
          };

          this.keyVersionsMap.set(nextVersionNumber, { ...newVersion });

          const rotationEvent: KeyRotationEvent = {
            id: `krot-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: nowIso,
            action: nextVersionNumber === 1 ? 'initial_provision' : 'rotation',
            fromVersion: previousVersion ? previousVersion.version : null,
            toVersion: nextVersionNumber,
            actor: input.actor,
            reason: input.reason,
          };
          this.rotationEventsList.unshift(rotationEvent);
          if (this.rotationEventsList.length > 200) {
            this.rotationEventsList.length = 200;
          }

          return {
            previousVersion,
            newVersion: { ...newVersion },
            rotationEvent,
          };
        } finally {
          release();
        }
      },
      markRevoked: async ({ version, revokedAt, reason, kmsVersionState }) => {
        const found = this.keyVersionsMap.get(version);
        if (!found) return null;
        found.status = 'revoked';
        found.revokedAt = revokedAt;
        found.revocationReason = reason;
        if (kmsVersionState) {
          found.kmsVersionState = kmsVersionState;
        }
        this.keyVersionsMap.set(version, { ...found });
        return { ...found };
      },
      listRotationEvents: async (limit = 30) => this.rotationEventsList.slice(0, limit),
      recordRotationEvent: async (event) => {
        this.rotationEventsList.unshift({
          id: event.id,
          timestamp: event.timestamp,
          action: event.action,
          fromVersion: event.fromVersion,
          toVersion: event.toVersion,
          actor: event.actor,
          reason: event.reason,
        });
        if (this.rotationEventsList.length > 200) {
          this.rotationEventsList.length = 200;
        }
      },
    };

    this.keyRevocations = {
      recordRevocation: async (record) => {
        this.revocationsMap.set(record.versionId, { ...record });
        return { ...record };
      },
      getByVersion: async (versionId) => {
        const found = this.revocationsMap.get(versionId);
        return found ? { ...found } : null;
      },
      isVersionRevoked: async (versionId) => this.revocationsMap.has(versionId),
      listAll: async (limit = 100) =>
        Array.from(this.revocationsMap.values())
          .sort((a, b) => Date.parse(b.revokedAt) - Date.parse(a.revokedAt))
          .slice(0, limit),
    };

    this.agentIdentities = {
      getByAgentId: async (agentId) => {
        const found = this.agentIdentitiesMap.get(agentId);
        return found ? { ...found, permissions: [...found.permissions], rotationHistory: [...found.rotationHistory] } : null;
      },
      listAll: async () =>
        Array.from(this.agentIdentitiesMap.values()).map((a) => ({
          ...a,
          permissions: [...a.permissions],
          rotationHistory: [...a.rotationHistory],
        })),
      upsert: async (record) => {
        const copy: PersistedAgentIdentityRecord = {
          ...record,
          permissions: [...record.permissions],
          rotationHistory: [...record.rotationHistory],
        };
        this.agentIdentitiesMap.set(record.agentId, copy);
        return { ...copy };
      },
      markRevoked: async ({ agentId, revokedAt, reason }) => {
        const found = this.agentIdentitiesMap.get(agentId);
        if (!found) return null;
        found.status = 'revoked';
        found.revokedAt = revokedAt;
        found.revocationReason = reason;
        found.updatedAt = revokedAt;
        this.agentIdentitiesMap.set(agentId, { ...found });
        return { ...found };
      },
      incrementCounters: async (agentId, delta) => {
        const found = this.agentIdentitiesMap.get(agentId);
        if (!found) return;
        found.messagesSigned += delta.messagesSigned ?? 0;
        found.verificationsPassed += delta.verificationsPassed ?? 0;
        found.verificationsFailed += delta.verificationsFailed ?? 0;
        found.updatedAt = new Date().toISOString();
      },
    };

    this.agentKeyHistory = {
      recordKey: async (record) => {
        this.agentKeyHistoryMap.set(record.keyId, { ...record });
        return { ...record };
      },
      getByKeyId: async (keyId) => {
        const found = this.agentKeyHistoryMap.get(keyId);
        return found ? { ...found } : null;
      },
      listByAgentId: async (agentId) =>
        Array.from(this.agentKeyHistoryMap.values())
          .filter((k) => k.agentId === agentId)
          .sort((a, b) => b.keyVersion - a.keyVersion),
      markRotatedForAgent: async (agentId, exceptKeyId) => {
        for (const rec of this.agentKeyHistoryMap.values()) {
          if (rec.agentId === agentId && rec.keyId !== exceptKeyId && rec.status === 'active') {
            rec.status = 'rotated';
          }
        }
      },
      markRevokedForAgent: async (agentId, revokedAt) => {
        for (const rec of this.agentKeyHistoryMap.values()) {
          if (rec.agentId === agentId) {
            rec.status = 'revoked';
            rec.revokedAt = revokedAt;
          }
        }
      },
    };

    this.replayProtection = {
      claimNonce: async (input: ReplayNonceInput): Promise<ReplayNonceClaimResult> => {
        const nowMs = input.nowMs ?? Date.now();
        const existing = this.replayNoncesMap.get(input.replayKey);
        if (existing && existing.expiresAtMs > nowMs) {
          return {
            accepted: false,
            replayDetected: true,
            replayKey: input.replayKey,
            expiresAtIso: new Date(existing.expiresAtMs).toISOString(),
          };
        }

        this.replayNoncesMap.set(input.replayKey, {
          scope: input.scope,
          nonce: input.nonce,
          agentId: input.agentId,
          requestId: input.requestId,
          observedTimestampIso: input.observedTimestampIso,
          expiresAtMs: input.expiresAtMs,
        });

        return {
          accepted: true,
          replayDetected: false,
          replayKey: input.replayKey,
          expiresAtIso: new Date(input.expiresAtMs).toISOString(),
        };
      },
      countActive: async (scope, nowMs = Date.now()) => {
        let count = 0;
        for (const entry of this.replayNoncesMap.values()) {
          if (entry.expiresAtMs > nowMs && (!scope || entry.scope === scope)) {
            count += 1;
          }
        }
        return count;
      },
      pruneExpired: async (nowMs = Date.now()) => {
        let removed = 0;
        for (const [k, entry] of this.replayNoncesMap.entries()) {
          if (entry.expiresAtMs <= nowMs) {
            this.replayNoncesMap.delete(k);
            removed += 1;
          }
        }
        return removed;
      },
    };

    this.rateLimits = {
      consume: async (input: RateLimitConsumeInput): Promise<RateLimitConsumeResult> => {
        const nowMs = input.nowMs ?? Date.now();
        const windowStartMs = Math.floor(nowMs / input.windowMs) * input.windowMs;
        const expiresAtMs = windowStartMs + input.windowMs;
        const bucketKey = `${input.operation}:${input.principalId}:${windowStartMs}`;

        const existing = this.rateBucketsMap.get(bucketKey);
        const nextCount = (existing?.requestCount ?? 0) + 1;
        this.rateBucketsMap.set(bucketKey, {
          principalId: input.principalId,
          operation: input.operation,
          requestCount: nextCount,
          windowStartMs,
          windowMs: input.windowMs,
          expiresAtMs,
          updatedAtMs: nowMs,
        });

        const allowed = nextCount <= input.maxRequests;
        const remaining = Math.max(0, input.maxRequests - nextCount);
        const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));

        return {
          allowed,
          count: nextCount,
          limit: input.maxRequests,
          remaining,
          retryAfterSec,
          windowStartMs,
        };
      },
      pruneExpired: async (nowMs = Date.now()) => {
        let removed = 0;
        for (const [k, bucket] of this.rateBucketsMap.entries()) {
          if (bucket.expiresAtMs <= nowMs) {
            this.rateBucketsMap.delete(k);
            removed += 1;
          }
        }
        return removed;
      },
    };

    this.auditEvents = {
      record: async (event) => {
        this.auditEventsList.unshift({ ...event });
        if (this.auditEventsList.length > 200) {
          this.auditEventsList.length = 200;
        }
        return { ...event };
      },
      listRecent: async (limit = 50) => this.auditEventsList.slice(0, limit),
    };
  }

  public async healthCheck(): Promise<{
    ok: boolean;
    backendKind: 'development_memory';
    detail: string;
  }> {
    return {
      ok: true,
      backendKind: 'development_memory',
      detail: 'Development-only in-memory security state adapter active (non-production only).',
    };
  }
}
