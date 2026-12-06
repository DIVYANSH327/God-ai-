import crypto from 'node:crypto';
import type { Pool, PoolClient, QueryResult } from 'pg';
import type {
  KeyRotationEvent,
  KmsMode,
  ShieldAuditEventType,
  ShieldAuditRecord,
  ShieldAuditSeverity,
} from '../../shared/quantumShieldTypes.ts';
import { createPool } from '../../db/index.ts';
import type {
  AgentIdentityRepository,
  AgentKeyHistoryRecord,
  AgentKeyHistoryRepository,
  AgentRotationHistoryEntry,
  KeyRevocationRecord,
  KeyRevocationRepository,
  KeyVersionRepository,
  KmsCryptoKeyVersionState,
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

export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  connect(): Promise<PoolClient>;
  end?: () => Promise<void>;
}

const KEY_ROTATION_ADVISORY_LOCK_ID = 7042001;

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function toOptionalIso(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapKeyVersionRow(row: Record<string, unknown>): PersistedKeyVersionRecord {
  return {
    version: Number(row.version),
    keyId: String(row.key_id),
    algorithm: 'AES-256-GCM',
    kdf: 'HKDF-SHA-384',
    kmsMode: String(row.kms_mode) as KmsMode,
    kmsResourceRef: row.kms_resource_ref ? String(row.kms_resource_ref) : null,
    kmsCryptoKeyVersionName: row.kms_crypto_key_version_name
      ? String(row.kms_crypto_key_version_name)
      : null,
    kmsVersionState: String(row.kms_version_state || 'LOCAL_EPHEMERAL') as KmsCryptoKeyVersionState,
    status: String(row.status) as 'active' | 'decrypt_only' | 'revoked',
    createdAt: toIso(row.created_at),
    rotatedAt: toOptionalIso(row.rotated_at),
    revokedAt: toOptionalIso(row.revoked_at),
    revocationReason: row.revocation_reason ? String(row.revocation_reason) : undefined,
    fingerprintSha384: String(row.fingerprint_sha384),
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
  };
}

function mapRevocationRow(row: Record<string, unknown>): KeyRevocationRecord {
  return {
    id: String(row.id),
    keyId: String(row.key_id),
    versionId: Number(row.version_id),
    kmsCryptoKeyVersionName: row.kms_crypto_key_version_name
      ? String(row.kms_crypto_key_version_name)
      : null,
    reason: String(row.reason),
    revokedAt: toIso(row.revoked_at),
    authorizedAdmin: String(row.authorized_admin),
    auditEventId: String(row.audit_event_id),
    kmsActionTaken: String(row.kms_action_taken) as KeyRevocationRecord['kmsActionTaken'],
  };
}

function mapAgentIdentityRow(row: Record<string, unknown>): PersistedAgentIdentityRecord {
  return {
    agentId: String(row.agent_id),
    agentName: String(row.agent_name),
    algorithm: 'ML-DSA-65',
    standard: 'NIST FIPS 204',
    keyId: String(row.current_key_id),
    currentKeyVersion: Number(row.current_key_version),
    publicKeyB64: String(row.public_key_b64),
    publicKeyFingerprintSha384: String(row.public_key_fingerprint_sha384),
    publicKeyBytes: Number(row.public_key_bytes),
    status: String(row.status) as 'active' | 'revoked',
    credentialTtlSeconds: Number(row.credential_ttl_seconds),
    issuedAt: toIso(row.issued_at),
    expiresAt: toIso(row.expires_at),
    revokedAt: toOptionalIso(row.revoked_at),
    revocationReason: row.revocation_reason ? String(row.revocation_reason) : undefined,
    messagesSigned: Number(row.messages_signed),
    verificationsPassed: Number(row.verifications_passed),
    verificationsFailed: Number(row.verifications_failed),
    permissions: safeJsonParse<string[]>(row.permissions_json, []),
    rotationHistory: safeJsonParse<AgentRotationHistoryEntry[]>(row.rotation_history_json, []),
    updatedAt: toIso(row.updated_at),
  };
}

function mapAgentKeyHistoryRow(row: Record<string, unknown>): AgentKeyHistoryRecord {
  return {
    keyId: String(row.key_id),
    agentId: String(row.agent_id),
    keyVersion: Number(row.key_version),
    algorithm: 'ML-DSA-65',
    publicKeyB64: String(row.public_key_b64),
    publicKeyFingerprintSha384: String(row.public_key_fingerprint_sha384),
    publicKeyBytes: Number(row.public_key_bytes),
    status: String(row.status) as 'active' | 'rotated' | 'revoked',
    issuedAt: toIso(row.issued_at),
    expiresAt: toIso(row.expires_at),
    revokedAt: toOptionalIso(row.revoked_at),
    actor: String(row.actor),
  };
}

/**
 * Durable, multi-instance ACID security state repository backed by the existing
 * Cloud SQL PostgreSQL database (free Developer Edition).
 *
 * Uses advisory transaction locks for concurrent key rotations, unique constraints
 * for atomic replay-nonce claiming, and atomic upserts for shared rate limiting.
 * Never persists private keys, raw DEKs, KEKs, or master seeds.
 */
export class PostgresSecurityStateRepository implements SecurityStateStore {
  public readonly backendKind = 'postgres' as const;
  public readonly isDurableSharedStore = true;
  public readonly description =
    'Durable PostgreSQL (existing Cloud SQL) security state repository with ACID transactions and atomic multi-instance concurrency.';

  private readonly pool: PgQueryable;
  private readonly ownsPool: boolean;

  public readonly keyVersions: KeyVersionRepository;
  public readonly keyRevocations: KeyRevocationRepository;
  public readonly agentIdentities: AgentIdentityRepository;
  public readonly agentKeyHistory: AgentKeyHistoryRepository;
  public readonly replayProtection: ReplayProtectionRepository;
  public readonly rateLimits: RateLimitRepository;
  public readonly auditEvents: SecurityAuditRepository;

  constructor(options?: { pool?: PgQueryable; ownsPool?: boolean }) {
    this.pool = options?.pool ?? (createPool() as unknown as Pool);
    this.ownsPool = options?.ownsPool ?? false;

    this.keyVersions = {
      getByVersion: async (version) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_key_versions WHERE version = $1 LIMIT 1`,
          [version]
        );
        return res.rows[0] ? mapKeyVersionRow(res.rows[0]) : null;
      },
      getActive: async () => {
        const res = await this.pool.query(
          `SELECT * FROM qs_key_versions WHERE status = 'active' ORDER BY version DESC LIMIT 1`
        );
        return res.rows[0] ? mapKeyVersionRow(res.rows[0]) : null;
      },
      listAll: async () => {
        const res = await this.pool.query(`SELECT * FROM qs_key_versions ORDER BY version DESC`);
        return res.rows.map((r) => mapKeyVersionRow(r));
      },
      upsert: async (record) => {
        const res = await this.pool.query(
          `INSERT INTO qs_key_versions (
            version, key_id, algorithm, kdf, kms_mode, kms_resource_ref,
            kms_crypto_key_version_name, kms_version_state, status,
            fingerprint_sha384, created_at, rotated_at, revoked_at,
            revocation_reason, metadata_json
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9,
            $10, $11, $12, $13,
            $14, $15
          )
          ON CONFLICT (version) DO UPDATE SET
            kms_mode = EXCLUDED.kms_mode,
            kms_resource_ref = EXCLUDED.kms_resource_ref,
            kms_crypto_key_version_name = EXCLUDED.kms_crypto_key_version_name,
            kms_version_state = EXCLUDED.kms_version_state,
            status = EXCLUDED.status,
            fingerprint_sha384 = EXCLUDED.fingerprint_sha384,
            rotated_at = EXCLUDED.rotated_at,
            revoked_at = EXCLUDED.revoked_at,
            revocation_reason = EXCLUDED.revocation_reason,
            metadata_json = EXCLUDED.metadata_json
          RETURNING *`,
          [
            record.version,
            record.keyId,
            record.algorithm,
            record.kdf,
            record.kmsMode,
            record.kmsResourceRef,
            record.kmsCryptoKeyVersionName ?? null,
            record.kmsVersionState ?? 'LOCAL_EPHEMERAL',
            record.status,
            record.fingerprintSha384,
            new Date(record.createdAt),
            record.rotatedAt ? new Date(record.rotatedAt) : null,
            record.revokedAt ? new Date(record.revokedAt) : null,
            record.revocationReason ?? null,
            JSON.stringify(record.metadata ?? {}),
          ]
        );
        return mapKeyVersionRow(res.rows[0]);
      },
      rotateAtomically: async (input: RotateKeyVersionAtomicInput) => {
        return this.withTransaction(async (client) => {
          // Serialize concurrent key rotations across all Cloud Run instances
          await client.query(`SELECT pg_advisory_xact_lock($1)`, [KEY_ROTATION_ADVISORY_LOCK_ID]);

          const maxRes = await client.query(
            `SELECT COALESCE(MAX(version), 0) AS max_version FROM qs_key_versions`
          );
          const maxVersion = Number(maxRes.rows[0]?.max_version ?? 0);

          const activeRes = await client.query(
            `SELECT * FROM qs_key_versions WHERE status = 'active' ORDER BY version DESC LIMIT 1 FOR UPDATE`
          );
          const nowDate = new Date();
          const nowIso = nowDate.toISOString();

          let previousVersion: PersistedKeyVersionRecord | null = null;
          if (activeRes.rows[0]) {
            const prevRow = activeRes.rows[0];
            const updatedPrev = await client.query(
              `UPDATE qs_key_versions
               SET status = 'decrypt_only', rotated_at = $2
               WHERE version = $1
               RETURNING *`,
              [Number(prevRow.version), nowDate]
            );
            previousVersion = mapKeyVersionRow(updatedPrev.rows[0]);
          }

          const nextVersionNumber = maxVersion + 1;
          const nextMeta = input.buildNextMetadata(nextVersionNumber);
          const kmsVersionName =
            nextMeta.kmsCryptoKeyVersionName ?? input.kmsCryptoKeyVersionName ?? null;
          const kmsState = nextMeta.kmsVersionState ?? input.kmsVersionState ?? 'LOCAL_EPHEMERAL';

          const inserted = await client.query(
            `INSERT INTO qs_key_versions (
              version, key_id, algorithm, kdf, kms_mode, kms_resource_ref,
              kms_crypto_key_version_name, kms_version_state, status,
              fingerprint_sha384, created_at, metadata_json
            ) VALUES (
              $1, $2, 'AES-256-GCM', 'HKDF-SHA-384', $3, $4,
              $5, $6, 'active',
              $7, $8, $9
            )
            RETURNING *`,
            [
              nextVersionNumber,
              nextMeta.keyId,
              input.kmsMode,
              input.kmsResourceRef,
              kmsVersionName,
              kmsState,
              nextMeta.fingerprintSha384,
              nowDate,
              JSON.stringify(nextMeta.metadata ?? {}),
            ]
          );
          const newVersion = mapKeyVersionRow(inserted.rows[0]);

          const rotationEvent: KeyRotationEvent = {
            id: `krot-${crypto.randomUUID().slice(0, 8)}`,
            timestamp: nowIso,
            action: nextVersionNumber === 1 ? 'initial_provision' : 'rotation',
            fromVersion: previousVersion ? previousVersion.version : null,
            toVersion: nextVersionNumber,
            actor: input.actor,
            reason: input.reason,
          };

          await client.query(
            `INSERT INTO qs_key_rotation_events (
              id, timestamp, action, from_version, to_version, actor, reason, kms_crypto_key_version_name
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              rotationEvent.id,
              nowDate,
              rotationEvent.action,
              rotationEvent.fromVersion,
              rotationEvent.toVersion,
              rotationEvent.actor,
              rotationEvent.reason,
              kmsVersionName,
            ]
          );

          return { previousVersion, newVersion, rotationEvent };
        });
      },
      markRevoked: async ({ version, revokedAt, reason, kmsVersionState }) => {
        const res = await this.pool.query(
          `UPDATE qs_key_versions
           SET status = 'revoked',
               revoked_at = $2,
               revocation_reason = $3,
               kms_version_state = COALESCE($4, kms_version_state)
           WHERE version = $1
           RETURNING *`,
          [version, new Date(revokedAt), reason, kmsVersionState ?? null]
        );
        return res.rows[0] ? mapKeyVersionRow(res.rows[0]) : null;
      },
      listRotationEvents: async (limit = 30) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_key_rotation_events ORDER BY timestamp DESC LIMIT $1`,
          [limit]
        );
        return res.rows.map((r) => ({
          id: String(r.id),
          timestamp: toIso(r.timestamp),
          action: String(r.action) as KeyRotationEvent['action'],
          fromVersion: r.from_version === null ? null : Number(r.from_version),
          toVersion: r.to_version === null ? null : Number(r.to_version),
          actor: String(r.actor),
          reason: String(r.reason),
        }));
      },
      recordRotationEvent: async (event) => {
        await this.pool.query(
          `INSERT INTO qs_key_rotation_events (
            id, timestamp, action, from_version, to_version, actor, reason, kms_crypto_key_version_name
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (id) DO NOTHING`,
          [
            event.id,
            new Date(event.timestamp),
            event.action,
            event.fromVersion,
            event.toVersion,
            event.actor,
            event.reason,
            event.kmsCryptoKeyVersionName ?? null,
          ]
        );
      },
    };

    this.keyRevocations = {
      recordRevocation: async (record) => {
        const res = await this.pool.query(
          `INSERT INTO qs_key_revocations (
            id, key_id, version_id, kms_crypto_key_version_name, reason,
            revoked_at, authorized_admin, audit_event_id, kms_action_taken
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING *`,
          [
            record.id,
            record.keyId,
            record.versionId,
            record.kmsCryptoKeyVersionName ?? null,
            record.reason,
            new Date(record.revokedAt),
            record.authorizedAdmin,
            record.auditEventId,
            record.kmsActionTaken,
          ]
        );
        return mapRevocationRow(res.rows[0]);
      },
      getByVersion: async (versionId) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_key_revocations WHERE version_id = $1 ORDER BY revoked_at DESC LIMIT 1`,
          [versionId]
        );
        return res.rows[0] ? mapRevocationRow(res.rows[0]) : null;
      },
      isVersionRevoked: async (versionId) => {
        const res = await this.pool.query(
          `SELECT 1 FROM qs_key_revocations WHERE version_id = $1 LIMIT 1`,
          [versionId]
        );
        return (res.rowCount ?? 0) > 0;
      },
      listAll: async (limit = 100) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_key_revocations ORDER BY revoked_at DESC LIMIT $1`,
          [limit]
        );
        return res.rows.map((r) => mapRevocationRow(r));
      },
    };

    this.agentIdentities = {
      getByAgentId: async (agentId) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_agent_identities WHERE agent_id = $1 LIMIT 1`,
          [agentId]
        );
        return res.rows[0] ? mapAgentIdentityRow(res.rows[0]) : null;
      },
      listAll: async () => {
        const res = await this.pool.query(`SELECT * FROM qs_agent_identities ORDER BY agent_id ASC`);
        return res.rows.map((r) => mapAgentIdentityRow(r));
      },
      upsert: async (record) => {
        const res = await this.pool.query(
          `INSERT INTO qs_agent_identities (
            agent_id, agent_name, algorithm, standard, current_key_id,
            current_key_version, public_key_b64, public_key_fingerprint_sha384,
            public_key_bytes, status, credential_ttl_seconds, issued_at,
            expires_at, revoked_at, revocation_reason, permissions_json,
            messages_signed, verifications_passed, verifications_failed,
            rotation_history_json, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8,
            $9, $10, $11, $12,
            $13, $14, $15, $16,
            $17, $18, $19,
            $20, $21
          )
          ON CONFLICT (agent_id) DO UPDATE SET
            agent_name = EXCLUDED.agent_name,
            current_key_id = EXCLUDED.current_key_id,
            current_key_version = EXCLUDED.current_key_version,
            public_key_b64 = EXCLUDED.public_key_b64,
            public_key_fingerprint_sha384 = EXCLUDED.public_key_fingerprint_sha384,
            public_key_bytes = EXCLUDED.public_key_bytes,
            status = EXCLUDED.status,
            credential_ttl_seconds = EXCLUDED.credential_ttl_seconds,
            issued_at = EXCLUDED.issued_at,
            expires_at = EXCLUDED.expires_at,
            revoked_at = EXCLUDED.revoked_at,
            revocation_reason = EXCLUDED.revocation_reason,
            permissions_json = EXCLUDED.permissions_json,
            messages_signed = EXCLUDED.messages_signed,
            verifications_passed = EXCLUDED.verifications_passed,
            verifications_failed = EXCLUDED.verifications_failed,
            rotation_history_json = EXCLUDED.rotation_history_json,
            updated_at = EXCLUDED.updated_at
          RETURNING *`,
          [
            record.agentId,
            record.agentName,
            record.algorithm,
            record.standard,
            record.keyId,
            record.currentKeyVersion,
            record.publicKeyB64,
            record.publicKeyFingerprintSha384,
            record.publicKeyBytes,
            record.status,
            record.credentialTtlSeconds,
            new Date(record.issuedAt),
            new Date(record.expiresAt),
            record.revokedAt ? new Date(record.revokedAt) : null,
            record.revocationReason ?? null,
            JSON.stringify(record.permissions),
            record.messagesSigned,
            record.verificationsPassed,
            record.verificationsFailed,
            JSON.stringify(record.rotationHistory),
            new Date(record.updatedAt),
          ]
        );
        return mapAgentIdentityRow(res.rows[0]);
      },
      markRevoked: async ({ agentId, revokedAt, reason }) => {
        const revokedDate = new Date(revokedAt);
        const res = await this.pool.query(
          `UPDATE qs_agent_identities
           SET status = 'revoked', revoked_at = $2, revocation_reason = $3, updated_at = $2
           WHERE agent_id = $1
           RETURNING *`,
          [agentId, revokedDate, reason]
        );
        return res.rows[0] ? mapAgentIdentityRow(res.rows[0]) : null;
      },
      incrementCounters: async (agentId, delta) => {
        await this.pool.query(
          `UPDATE qs_agent_identities
           SET messages_signed = messages_signed + $2,
               verifications_passed = verifications_passed + $3,
               verifications_failed = verifications_failed + $4,
               updated_at = NOW()
           WHERE agent_id = $1`,
          [
            agentId,
            delta.messagesSigned ?? 0,
            delta.verificationsPassed ?? 0,
            delta.verificationsFailed ?? 0,
          ]
        );
      },
    };

    this.agentKeyHistory = {
      recordKey: async (record) => {
        const res = await this.pool.query(
          `INSERT INTO qs_agent_key_history (
            key_id, agent_id, key_version, algorithm, public_key_b64,
            public_key_fingerprint_sha384, public_key_bytes, status,
            issued_at, expires_at, revoked_at, actor
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (key_id) DO UPDATE SET
            status = EXCLUDED.status,
            revoked_at = EXCLUDED.revoked_at
          RETURNING *`,
          [
            record.keyId,
            record.agentId,
            record.keyVersion,
            record.algorithm,
            record.publicKeyB64,
            record.publicKeyFingerprintSha384,
            record.publicKeyBytes,
            record.status,
            new Date(record.issuedAt),
            new Date(record.expiresAt),
            record.revokedAt ? new Date(record.revokedAt) : null,
            record.actor,
          ]
        );
        return mapAgentKeyHistoryRow(res.rows[0]);
      },
      getByKeyId: async (keyId) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_agent_key_history WHERE key_id = $1 LIMIT 1`,
          [keyId]
        );
        return res.rows[0] ? mapAgentKeyHistoryRow(res.rows[0]) : null;
      },
      listByAgentId: async (agentId) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_agent_key_history WHERE agent_id = $1 ORDER BY key_version DESC`,
          [agentId]
        );
        return res.rows.map((r) => mapAgentKeyHistoryRow(r));
      },
      markRotatedForAgent: async (agentId, exceptKeyId) => {
        await this.pool.query(
          `UPDATE qs_agent_key_history
           SET status = 'rotated'
           WHERE agent_id = $1 AND key_id <> $2 AND status = 'active'`,
          [agentId, exceptKeyId]
        );
      },
      markRevokedForAgent: async (agentId, revokedAt) => {
        await this.pool.query(
          `UPDATE qs_agent_key_history
           SET status = 'revoked', revoked_at = $2
           WHERE agent_id = $1`,
          [agentId, new Date(revokedAt)]
        );
      },
    };

    this.replayProtection = {
      claimNonce: async (input: ReplayNonceInput): Promise<ReplayNonceClaimResult> => {
        const nowMs = input.nowMs ?? Date.now();
        const nowDate = new Date(nowMs);
        const expiresDate = new Date(input.expiresAtMs);

        return this.withTransaction(async (client) => {
          // Clear expired record for this key if its TTL already elapsed
          await client.query(
            `DELETE FROM qs_replay_nonces WHERE replay_key = $1 AND expires_at <= $2`,
            [input.replayKey, nowDate]
          );

          // Atomic insert — unique PK prevents two concurrent instances from claiming the same nonce
          const inserted = await client.query(
            `INSERT INTO qs_replay_nonces (
              replay_key, scope, nonce, agent_id, request_id, observed_timestamp, expires_at, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            ON CONFLICT (replay_key) DO NOTHING
            RETURNING expires_at`,
            [
              input.replayKey,
              input.scope,
              input.nonce,
              input.agentId ?? null,
              input.requestId ?? null,
              new Date(input.observedTimestampIso),
              expiresDate,
              nowDate,
            ]
          );

          if ((inserted.rowCount ?? 0) === 0) {
            const existing = await client.query(
              `SELECT expires_at FROM qs_replay_nonces WHERE replay_key = $1 LIMIT 1`,
              [input.replayKey]
            );
            return {
              accepted: false,
              replayDetected: true,
              replayKey: input.replayKey,
              expiresAtIso: existing.rows[0]
                ? toIso(existing.rows[0].expires_at)
                : expiresDate.toISOString(),
            };
          }

          return {
            accepted: true,
            replayDetected: false,
            replayKey: input.replayKey,
            expiresAtIso: expiresDate.toISOString(),
          };
        });
      },
      countActive: async (scope?: ReplayNonceScope, nowMs = Date.now()) => {
        const res = scope
          ? await this.pool.query(
              `SELECT COUNT(*)::int AS cnt FROM qs_replay_nonces WHERE scope = $1 AND expires_at > $2`,
              [scope, new Date(nowMs)]
            )
          : await this.pool.query(
              `SELECT COUNT(*)::int AS cnt FROM qs_replay_nonces WHERE expires_at > $1`,
              [new Date(nowMs)]
            );
        return Number(res.rows[0]?.cnt ?? 0);
      },
      pruneExpired: async (nowMs = Date.now()) => {
        const res = await this.pool.query(`DELETE FROM qs_replay_nonces WHERE expires_at <= $1`, [
          new Date(nowMs),
        ]);
        return res.rowCount ?? 0;
      },
    };

    this.rateLimits = {
      consume: async (input: RateLimitConsumeInput): Promise<RateLimitConsumeResult> => {
        const nowMs = input.nowMs ?? Date.now();
        const windowStartMs = Math.floor(nowMs / input.windowMs) * input.windowMs;
        const expiresAtMs = windowStartMs + input.windowMs;
        const bucketKey = `${input.operation}:${input.principalId}:${windowStartMs}`;

        const res = await this.pool.query(
          `INSERT INTO qs_rate_limits (
            bucket_key, principal_id, operation, request_count,
            window_start_ms, window_ms, expires_at, updated_at
          ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7)
          ON CONFLICT (bucket_key) DO UPDATE SET
            request_count = qs_rate_limits.request_count + 1,
            updated_at = EXCLUDED.updated_at
          RETURNING request_count`,
          [
            bucketKey,
            input.principalId,
            input.operation,
            String(windowStartMs),
            input.windowMs,
            new Date(expiresAtMs),
            new Date(nowMs),
          ]
        );

        const count = Number(res.rows[0]?.request_count ?? 1);
        const allowed = count <= input.maxRequests;
        const remaining = Math.max(0, input.maxRequests - count);
        const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));

        return {
          allowed,
          count,
          limit: input.maxRequests,
          remaining,
          retryAfterSec,
          windowStartMs,
        };
      },
      pruneExpired: async (nowMs = Date.now()) => {
        const res = await this.pool.query(`DELETE FROM qs_rate_limits WHERE expires_at <= $1`, [
          new Date(nowMs),
        ]);
        return res.rowCount ?? 0;
      },
    };

    this.auditEvents = {
      record: async (event) => {
        await this.pool.query(
          `INSERT INTO qs_audit_events (
            id, timestamp, event_type, severity, actor, target, detail, verified
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (id) DO NOTHING`,
          [
            event.id,
            new Date(event.timestamp),
            event.eventType,
            event.severity,
            event.actor,
            event.target,
            event.detail,
            event.verified ? 'true' : 'false',
          ]
        );
        return { ...event };
      },
      listRecent: async (limit = 50) => {
        const res = await this.pool.query(
          `SELECT * FROM qs_audit_events ORDER BY timestamp DESC LIMIT $1`,
          [limit]
        );
        return res.rows.map(
          (r): ShieldAuditRecord => ({
            id: String(r.id),
            timestamp: toIso(r.timestamp),
            eventType: String(r.event_type) as ShieldAuditEventType,
            severity: String(r.severity) as ShieldAuditSeverity,
            actor: String(r.actor),
            target: String(r.target),
            detail: String(r.detail),
            verified: String(r.verified) === 'true',
          })
        );
      },
    };
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback secondary error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  public async healthCheck(): Promise<{
    ok: boolean;
    backendKind: 'postgres';
    detail: string;
  }> {
    try {
      const res = await this.pool.query(
        `SELECT COUNT(*)::int AS tbl_cnt
         FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name LIKE 'qs_%'`
      );
      const count = Number(res.rows[0]?.tbl_cnt ?? 0);
      if (count < 8) {
        return {
          ok: false,
          backendKind: 'postgres',
          detail: `PostgreSQL reachable but Quantum Shield tables are incomplete (${count}/8 found). Run schema migration.`,
        };
      }
      return {
        ok: true,
        backendKind: 'postgres',
        detail: `PostgreSQL durable security state connected (${count} qs_* tables verified).`,
      };
    } catch (err) {
      return {
        ok: false,
        backendKind: 'postgres',
        detail: `PostgreSQL health check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public async close(): Promise<void> {
    if (this.ownsPool && typeof this.pool.end === 'function') {
      await this.pool.end();
    }
  }
}
