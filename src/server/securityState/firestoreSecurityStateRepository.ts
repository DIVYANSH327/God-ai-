import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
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

/**
 * Minimal Firestore interface matching `firebase-admin/firestore`'s `Firestore` API,
 * allowing both real Admin SDK Firestore (on user-owned GCP projects or Firestore Emulator)
 * and deterministic transactional unit tests.
 */
export interface FirestoreDocSnapshotLike {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface FirestoreQuerySnapshotLike {
  docs: Array<{ id: string; data(): Record<string, unknown> }>;
}

export interface FirestoreDocRefLike {
  get(): Promise<FirestoreDocSnapshotLike>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  update(data: Record<string, unknown>): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface FirestoreCollectionRefLike {
  doc(id: string): FirestoreDocRefLike;
  get(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreTransactionLike {
  get(ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(ref: FirestoreDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }): unknown;
  update(ref: FirestoreDocRefLike, data: Record<string, unknown>): unknown;
  delete(ref: FirestoreDocRefLike): unknown;
}

export interface FirestoreClientLike {
  collection(path: string): FirestoreCollectionRefLike;
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

const COLLECTIONS = {
  keyVersions: 'qs_key_versions',
  keyRevocations: 'qs_key_revocations',
  keyRotationEvents: 'qs_key_rotation_events',
  agentIdentities: 'qs_agent_identities',
  agentKeyHistory: 'qs_agent_key_history',
  replayNonces: 'qs_replay_nonces',
  rateLimits: 'qs_rate_limits',
  auditEvents: 'qs_audit_events',
  meta: 'qs_security_meta',
} as const;

function sanitizeDocId(raw: string): string {
  return Buffer.from(raw, 'utf8').toString('base64url');
}

/**
 * Durable shared SecurityStateStore backed by Google Cloud Firestore (Admin SDK).
 *
 * IMPORTANT PROJECT LIMITATION:
 * - On Google AI Studio Starter Tier projects, the preview service account does NOT have
 *   server-side Firestore IAM access (`7 PERMISSION_DENIED`).
 * - This adapter requires either a user-owned GCP/Firebase project where the runtime service
 *   account holds `roles/datastore.user`, or a local Firestore Emulator (`FIRESTORE_EMULATOR_HOST`).
 * - Never persists private signing keys, raw DEKs, KEKs, or master seeds.
 */
export class FirestoreSecurityStateRepository implements SecurityStateStore {
  public readonly backendKind = 'firestore' as const;
  public readonly isDurableSharedStore = true;
  public readonly description =
    'Durable Firestore SecurityStateStore (requires user-owned GCP project with roles/datastore.user or Firestore Emulator).';

  private readonly db: FirestoreClientLike;

  public readonly keyVersions: KeyVersionRepository;
  public readonly keyRevocations: KeyRevocationRepository;
  public readonly agentIdentities: AgentIdentityRepository;
  public readonly agentKeyHistory: AgentKeyHistoryRepository;
  public readonly replayProtection: ReplayProtectionRepository;
  public readonly rateLimits: RateLimitRepository;
  public readonly auditEvents: SecurityAuditRepository;

  constructor(firestore: Firestore | FirestoreClientLike) {
    this.db = firestore as unknown as FirestoreClientLike;

    this.keyVersions = {
      getByVersion: async (version) => {
        const snap = await this.db.collection(COLLECTIONS.keyVersions).doc(`v${version}`).get();
        return snap.exists ? (snap.data() as unknown as PersistedKeyVersionRecord) : null;
      },
      getActive: async () => {
        const all = await this.keyVersions.listAll();
        return all.find((k) => k.status === 'active') ?? null;
      },
      listAll: async () => {
        const snap = await this.db.collection(COLLECTIONS.keyVersions).get();
        return snap.docs
          .map((d) => d.data() as unknown as PersistedKeyVersionRecord)
          .sort((a, b) => b.version - a.version);
      },
      upsert: async (record) => {
        await this.db
          .collection(COLLECTIONS.keyVersions)
          .doc(`v${record.version}`)
          .set({ ...record });
        return { ...record };
      },
      rotateAtomically: async (input: RotateKeyVersionAtomicInput) => {
        return this.db.runTransaction(async (tx) => {
          const counterRef = this.db.collection(COLLECTIONS.meta).doc('key_version_state');
          const counterSnap = await tx.get(counterRef);
          const counterData = counterSnap.exists
            ? (counterSnap.data() as { maxVersion?: number; activeVersion?: number })
            : {};

          const currentMax = Number(counterData.maxVersion ?? 0);
          const currentActiveVer = counterData.activeVersion
            ? Number(counterData.activeVersion)
            : null;

          const nowIso = new Date().toISOString();
          let previousVersion: PersistedKeyVersionRecord | null = null;
          if (currentActiveVer !== null) {
            const prevRef = this.db
              .collection(COLLECTIONS.keyVersions)
              .doc(`v${currentActiveVer}`);
            const prevSnap = await tx.get(prevRef);
            if (prevSnap.exists) {
              const prevData = prevSnap.data() as unknown as PersistedKeyVersionRecord;
              if (prevData.status === 'active') {
                previousVersion = {
                  ...prevData,
                  status: 'decrypt_only',
                  rotatedAt: nowIso,
                };
                tx.set(prevRef, { ...previousVersion });
              }
            }
          }

          const nextVersionNumber = currentMax + 1;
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
            metadata: nextMeta.metadata ?? {},
          };

          const newRef = this.db
            .collection(COLLECTIONS.keyVersions)
            .doc(`v${nextVersionNumber}`);
          tx.set(newRef, { ...newVersion });
          tx.set(counterRef, {
            maxVersion: nextVersionNumber,
            activeVersion: nextVersionNumber,
            updatedAt: nowIso,
          });

          const rotationEvent: KeyRotationEvent = {
            id: `krot-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: nowIso,
            action: nextVersionNumber === 1 ? 'initial_provision' : 'rotation',
            fromVersion: previousVersion ? previousVersion.version : null,
            toVersion: nextVersionNumber,
            actor: input.actor,
            reason: input.reason,
          };
          tx.set(this.db.collection(COLLECTIONS.keyRotationEvents).doc(rotationEvent.id), {
            ...rotationEvent,
            kmsCryptoKeyVersionName: newVersion.kmsCryptoKeyVersionName ?? null,
          });

          return { previousVersion, newVersion, rotationEvent };
        });
      },
      markRevoked: async ({ version, revokedAt, reason, kmsVersionState }) => {
        return this.db.runTransaction(async (tx) => {
          const ref = this.db.collection(COLLECTIONS.keyVersions).doc(`v${version}`);
          const snap = await tx.get(ref);
          if (!snap.exists) return null;
          const existing = snap.data() as unknown as PersistedKeyVersionRecord;
          const updated: PersistedKeyVersionRecord = {
            ...existing,
            status: 'revoked',
            revokedAt,
            revocationReason: reason,
            ...(kmsVersionState ? { kmsVersionState } : {}),
          };
          tx.set(ref, { ...updated });
          return updated;
        });
      },
      listRotationEvents: async (limit = 30) => {
        const snap = await this.db.collection(COLLECTIONS.keyRotationEvents).get();
        return snap.docs
          .map((d) => d.data() as unknown as KeyRotationEvent)
          .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
          .slice(0, limit);
      },
      recordRotationEvent: async (event) => {
        await this.db
          .collection(COLLECTIONS.keyRotationEvents)
          .doc(event.id)
          .set({ ...event });
      },
    };

    this.keyRevocations = {
      recordRevocation: async (record) => {
        await this.db
          .collection(COLLECTIONS.keyRevocations)
          .doc(`v${record.versionId}`)
          .set({ ...record });
        return { ...record };
      },
      getByVersion: async (versionId) => {
        const snap = await this.db
          .collection(COLLECTIONS.keyRevocations)
          .doc(`v${versionId}`)
          .get();
        return snap.exists ? (snap.data() as unknown as KeyRevocationRecord) : null;
      },
      isVersionRevoked: async (versionId) => {
        const snap = await this.db
          .collection(COLLECTIONS.keyRevocations)
          .doc(`v${versionId}`)
          .get();
        return snap.exists;
      },
      listAll: async (limit = 100) => {
        const snap = await this.db.collection(COLLECTIONS.keyRevocations).get();
        return snap.docs
          .map((d) => d.data() as unknown as KeyRevocationRecord)
          .sort((a, b) => Date.parse(b.revokedAt) - Date.parse(a.revokedAt))
          .slice(0, limit);
      },
    };

    this.agentIdentities = {
      getByAgentId: async (agentId) => {
        const snap = await this.db.collection(COLLECTIONS.agentIdentities).doc(agentId).get();
        return snap.exists ? (snap.data() as unknown as PersistedAgentIdentityRecord) : null;
      },
      listAll: async () => {
        const snap = await this.db.collection(COLLECTIONS.agentIdentities).get();
        return snap.docs
          .map((d) => d.data() as unknown as PersistedAgentIdentityRecord)
          .sort((a, b) => a.agentId.localeCompare(b.agentId));
      },
      upsert: async (record) => {
        await this.db
          .collection(COLLECTIONS.agentIdentities)
          .doc(record.agentId)
          .set({ ...record });
        return { ...record };
      },
      markRevoked: async ({ agentId, revokedAt, reason }) => {
        return this.db.runTransaction(async (tx) => {
          const ref = this.db.collection(COLLECTIONS.agentIdentities).doc(agentId);
          const snap = await tx.get(ref);
          if (!snap.exists) return null;
          const existing = snap.data() as unknown as PersistedAgentIdentityRecord;
          const updated: PersistedAgentIdentityRecord = {
            ...existing,
            status: 'revoked',
            revokedAt,
            revocationReason: reason,
            updatedAt: revokedAt,
          };
          tx.set(ref, { ...updated });
          return updated;
        });
      },
      incrementCounters: async (agentId, delta) => {
        await this.db.runTransaction(async (tx) => {
          const ref = this.db.collection(COLLECTIONS.agentIdentities).doc(agentId);
          const snap = await tx.get(ref);
          if (!snap.exists) return;
          const existing = snap.data() as unknown as PersistedAgentIdentityRecord;
          tx.set(ref, {
            ...existing,
            messagesSigned: (existing.messagesSigned ?? 0) + (delta.messagesSigned ?? 0),
            verificationsPassed:
              (existing.verificationsPassed ?? 0) + (delta.verificationsPassed ?? 0),
            verificationsFailed:
              (existing.verificationsFailed ?? 0) + (delta.verificationsFailed ?? 0),
            updatedAt: new Date().toISOString(),
          });
        });
      },
    };

    this.agentKeyHistory = {
      recordKey: async (record) => {
        await this.db.collection(COLLECTIONS.agentKeyHistory).doc(record.keyId).set({ ...record });
        return { ...record };
      },
      getByKeyId: async (keyId) => {
        const snap = await this.db.collection(COLLECTIONS.agentKeyHistory).doc(keyId).get();
        return snap.exists ? (snap.data() as unknown as AgentKeyHistoryRecord) : null;
      },
      listByAgentId: async (agentId) => {
        const snap = await this.db.collection(COLLECTIONS.agentKeyHistory).get();
        return snap.docs
          .map((d) => d.data() as unknown as AgentKeyHistoryRecord)
          .filter((r) => r.agentId === agentId)
          .sort((a, b) => b.keyVersion - a.keyVersion);
      },
      markRotatedForAgent: async (agentId, exceptKeyId) => {
        const keys = await this.agentKeyHistory.listByAgentId(agentId);
        for (const key of keys) {
          if (key.keyId !== exceptKeyId && key.status === 'active') {
            await this.db
              .collection(COLLECTIONS.agentKeyHistory)
              .doc(key.keyId)
              .set({ ...key, status: 'rotated' });
          }
        }
      },
      markRevokedForAgent: async (agentId, revokedAt) => {
        const keys = await this.agentKeyHistory.listByAgentId(agentId);
        for (const key of keys) {
          await this.db
            .collection(COLLECTIONS.agentKeyHistory)
            .doc(key.keyId)
            .set({ ...key, status: 'revoked', revokedAt });
        }
      },
    };

    this.replayProtection = {
      claimNonce: async (input: ReplayNonceInput): Promise<ReplayNonceClaimResult> => {
        const nowMs = input.nowMs ?? Date.now();
        const docId = sanitizeDocId(input.replayKey);
        return this.db.runTransaction(async (tx) => {
          const ref = this.db.collection(COLLECTIONS.replayNonces).doc(docId);
          const snap = await tx.get(ref);
          if (snap.exists) {
            const existing = snap.data() as { expiresAtMs?: number };
            if (Number(existing.expiresAtMs ?? 0) > nowMs) {
              return {
                accepted: false,
                replayDetected: true,
                replayKey: input.replayKey,
                expiresAtIso: new Date(Number(existing.expiresAtMs)).toISOString(),
              };
            }
          }

          tx.set(ref, {
            replayKey: input.replayKey,
            scope: input.scope,
            nonce: input.nonce,
            agentId: input.agentId ?? null,
            requestId: input.requestId ?? null,
            observedTimestampIso: input.observedTimestampIso,
            expiresAtMs: input.expiresAtMs,
            createdAtIso: new Date(nowMs).toISOString(),
          });

          return {
            accepted: true,
            replayDetected: false,
            replayKey: input.replayKey,
            expiresAtIso: new Date(input.expiresAtMs).toISOString(),
          };
        });
      },
      countActive: async (scope?: ReplayNonceScope, nowMs = Date.now()) => {
        const snap = await this.db.collection(COLLECTIONS.replayNonces).get();
        return snap.docs.filter((d) => {
          const data = d.data() as { scope?: string; expiresAtMs?: number };
          return Number(data.expiresAtMs ?? 0) > nowMs && (!scope || data.scope === scope);
        }).length;
      },
      pruneExpired: async (nowMs = Date.now()) => {
        const snap = await this.db.collection(COLLECTIONS.replayNonces).get();
        let removed = 0;
        for (const doc of snap.docs) {
          const data = doc.data() as { expiresAtMs?: number };
          if (Number(data.expiresAtMs ?? 0) <= nowMs) {
            await this.db.collection(COLLECTIONS.replayNonces).doc(doc.id).delete();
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
        const docId = sanitizeDocId(bucketKey);

        const nextCount = await this.db.runTransaction(async (tx) => {
          const ref = this.db.collection(COLLECTIONS.rateLimits).doc(docId);
          const snap = await tx.get(ref);
          const prevCount = snap.exists ? Number(snap.data()?.requestCount ?? 0) : 0;
          const updatedCount = prevCount + 1;
          tx.set(ref, {
            bucketKey,
            principalId: input.principalId,
            operation: input.operation,
            requestCount: updatedCount,
            windowStartMs,
            windowMs: input.windowMs,
            expiresAtMs,
            updatedAtIso: new Date(nowMs).toISOString(),
          });
          return updatedCount;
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
        const snap = await this.db.collection(COLLECTIONS.rateLimits).get();
        let removed = 0;
        for (const doc of snap.docs) {
          const data = doc.data() as { expiresAtMs?: number };
          if (Number(data.expiresAtMs ?? 0) <= nowMs) {
            await this.db.collection(COLLECTIONS.rateLimits).doc(doc.id).delete();
            removed += 1;
          }
        }
        return removed;
      },
    };

    this.auditEvents = {
      record: async (event) => {
        await this.db.collection(COLLECTIONS.auditEvents).doc(event.id).set({ ...event });
        return { ...event };
      },
      listRecent: async (limit = 50) => {
        const snap = await this.db.collection(COLLECTIONS.auditEvents).get();
        return snap.docs
          .map((d) => d.data() as unknown as ShieldAuditRecord)
          .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
          .slice(0, limit);
      },
    };
  }

  public async healthCheck(): Promise<{
    ok: boolean;
    backendKind: 'firestore';
    detail: string;
  }> {
    try {
      await this.db.collection(COLLECTIONS.meta).doc('health_probe').get();
      return {
        ok: true,
        backendKind: 'firestore',
        detail: 'Firestore durable security state repository reachable and authorized.',
      };
    } catch (err) {
      return {
        ok: false,
        backendKind: 'firestore',
        detail: `Firestore health check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
