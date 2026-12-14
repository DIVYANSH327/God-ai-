import crypto from 'node:crypto';
import { desc, eq, asc } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { digitalCoreAuditEvents } from '../../db/schema.ts';
import type {
  AuditActorType,
  AuditCategory,
  AuditOutcome,
  AuditSeverity,
  DigitalCoreAuditEventRecord,
} from './types.ts';

const GENESIS_HASH = '0'.repeat(64);

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\bsk-[0-9A-Za-z_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\bghp_[0-9A-Za-z]{20,}\b/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\bgod_(?:dev|enr)_[0-9a-fA-F]{12,}\b/gi, replacement: '[REDACTED_CREDENTIAL]' },
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\b(password|passwd|secret|api_?key|token|credential|authorization)\s*[:=]\s*["']?[^\s"',;}{]{4,}["']?/gi,
    replacement: '$1=[REDACTED]',
  },
];

/**
 * Strips secrets, bearer tokens, API keys, passwords, and private keys before
 * persisting any text to the append-only operational audit ledger.
 */
export function scrubAuditText(raw: string, maxLength = 500): string {
  let clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim();
  for (const rule of SECRET_PATTERNS) {
    clean = clean.replace(rule.pattern, rule.replacement);
  }
  return clean.slice(0, maxLength);
}

/**
 * Recursively scrubs an input summary object so no secret keys or raw tokens
 * ever reach PostgreSQL audit or tool execution records.
 */
export function scrubAuditObject(
  value: unknown,
  depth = 0
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 3) {
    return {};
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 20);
  for (const [key, val] of entries) {
    if (/(password|secret|token|key|credential|authorization|private|cookie|ssn)/i.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (typeof val === 'string') {
      out[key] = scrubAuditText(val, 160);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 8).map((item) =>
        typeof item === 'string'
          ? scrubAuditText(item, 80)
          : typeof item === 'number' || typeof item === 'boolean'
            ? item
            : '[OBJECT]'
      );
    } else if (typeof val === 'object') {
      out[key] = scrubAuditObject(val, depth + 1);
    }
  }
  return out;
}

export function computeAuditEntryHash(fields: {
  id: string;
  timestampIso: string;
  category: string;
  eventType: string;
  severity: string;
  tenantId: string | null;
  actor: string;
  actorType: string;
  target: string;
  correlationId: string | null;
  outcome: string;
  detail: string;
  prevHash: string;
}): string {
  const canonical = JSON.stringify([
    fields.id,
    fields.timestampIso,
    fields.category,
    fields.eventType,
    fields.severity,
    fields.tenantId ?? '',
    fields.actor,
    fields.actorType,
    fields.target,
    fields.correlationId ?? '',
    fields.outcome,
    fields.detail,
    fields.prevHash,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// In-process serialization chain to keep prevHash links strictly sequential under concurrent writes
let auditWriteTail: Promise<unknown> = Promise.resolve();
let lastAuditTimestampMs = 0;

export interface RecordDigitalCoreAuditInput {
  category: AuditCategory;
  eventType: string;
  severity: AuditSeverity;
  tenantId?: string | null;
  actor: string;
  actorType: AuditActorType;
  target: string;
  correlationId?: string | null;
  outcome: AuditOutcome;
  detail: string;
}

/**
 * Append-only, tamper-evident hash-chained operational audit writer backed by PostgreSQL.
 * No UPDATE or DELETE APIs exist for `dc_audit_events`.
 */
export async function recordDigitalCoreAudit(
  input: RecordDigitalCoreAuditInput
): Promise<DigitalCoreAuditEventRecord> {
  const executeWrite = async (): Promise<DigitalCoreAuditEventRecord> => {
    const nowMs = Math.max(Date.now(), lastAuditTimestampMs + 1);
    lastAuditTimestampMs = nowMs;
    const id = `dcaud-${nowMs}-${crypto.randomBytes(5).toString('hex')}`;
    const now = new Date(nowMs);
    const timestampIso = now.toISOString();

    const sanitizedActor = scrubAuditText(input.actor || 'anonymous', 120);
    const sanitizedTarget = scrubAuditText(input.target || 'system', 180);
    const sanitizedDetail = scrubAuditText(input.detail || '', 600);
    const tenantId = input.tenantId ? input.tenantId.trim().slice(0, 128) : null;
    const correlationId = input.correlationId ? input.correlationId.trim().slice(0, 128) : null;

    const latestRows = await db
      .select({ entryHash: digitalCoreAuditEvents.entryHash })
      .from(digitalCoreAuditEvents)
      .orderBy(desc(digitalCoreAuditEvents.timestamp), desc(digitalCoreAuditEvents.id))
      .limit(1);

    const prevHash = latestRows[0]?.entryHash || GENESIS_HASH;
    const entryHash = computeAuditEntryHash({
      id,
      timestampIso,
      category: input.category,
      eventType: input.eventType,
      severity: input.severity,
      tenantId,
      actor: sanitizedActor,
      actorType: input.actorType,
      target: sanitizedTarget,
      correlationId,
      outcome: input.outcome,
      detail: sanitizedDetail,
      prevHash,
    });

    await db.insert(digitalCoreAuditEvents).values({
      id,
      timestamp: now,
      category: input.category,
      eventType: input.eventType,
      severity: input.severity,
      tenantId,
      actor: sanitizedActor,
      actorType: input.actorType,
      target: sanitizedTarget,
      correlationId,
      outcome: input.outcome,
      detail: sanitizedDetail,
      prevHash,
      entryHash,
    });

    return {
      id,
      timestamp: timestampIso,
      category: input.category,
      eventType: input.eventType,
      severity: input.severity,
      tenantId,
      actor: sanitizedActor,
      actorType: input.actorType,
      target: sanitizedTarget,
      correlationId,
      outcome: input.outcome,
      detail: sanitizedDetail,
      prevHash,
      entryHash,
    };
  };

  const next = auditWriteTail.then(executeWrite, executeWrite);
  auditWriteTail = next.catch(() => undefined);
  return next;
}

export async function listDigitalCoreAuditEvents(options: {
  tenantId?: string | null;
  category?: AuditCategory;
  correlationId?: string;
  limit?: number;
}): Promise<DigitalCoreAuditEventRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));

  const rows = options.tenantId
    ? await db
        .select()
        .from(digitalCoreAuditEvents)
        .where(eq(digitalCoreAuditEvents.tenantId, options.tenantId))
        .orderBy(desc(digitalCoreAuditEvents.timestamp), desc(digitalCoreAuditEvents.id))
        .limit(limit)
    : await db
        .select()
        .from(digitalCoreAuditEvents)
        .orderBy(desc(digitalCoreAuditEvents.timestamp), desc(digitalCoreAuditEvents.id))
        .limit(limit);

  return rows
    .filter((row) => (!options.category ? true : row.category === options.category))
    .filter((row) => (!options.correlationId ? true : row.correlationId === options.correlationId))
    .map((row) => ({
      id: row.id,
      timestamp: row.timestamp.toISOString(),
      category: row.category as AuditCategory,
      eventType: row.eventType,
      severity: row.severity as AuditSeverity,
      tenantId: row.tenantId,
      actor: row.actor,
      actorType: row.actorType as AuditActorType,
      target: row.target,
      correlationId: row.correlationId,
      outcome: row.outcome as AuditOutcome,
      detail: row.detail,
      prevHash: row.prevHash,
      entryHash: row.entryHash,
    }));
}

/**
 * Verifies the SHA-256 hash chain over stored audit entries to detect tampering
 * or unauthorized direct database modification.
 */
export async function verifyDigitalCoreAuditChain(limit = 200): Promise<{
  valid: boolean;
  checkedCount: number;
  brokenEntryId: string | null;
  reason?: string;
}> {
  const rows = await db
    .select()
    .from(digitalCoreAuditEvents)
    .orderBy(asc(digitalCoreAuditEvents.timestamp), asc(digitalCoreAuditEvents.id))
    .limit(Math.max(1, Math.min(1000, limit)));

  let expectedPrevHash: string | null = null;
  for (const row of rows) {
    const recomputed = computeAuditEntryHash({
      id: row.id,
      timestampIso: row.timestamp.toISOString(),
      category: row.category,
      eventType: row.eventType,
      severity: row.severity,
      tenantId: row.tenantId,
      actor: row.actor,
      actorType: row.actorType,
      target: row.target,
      correlationId: row.correlationId,
      outcome: row.outcome,
      detail: row.detail,
      prevHash: row.prevHash,
    });

    if (recomputed !== row.entryHash) {
      return {
        valid: false,
        checkedCount: rows.length,
        brokenEntryId: row.id,
        reason: `Entry hash mismatch on audit record ${row.id}; record content was modified.`,
      };
    }

    if (expectedPrevHash !== null && row.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: rows.length,
        brokenEntryId: row.id,
        reason: `Chain link mismatch on audit record ${row.id}; preceding entry may have been deleted or altered.`,
      };
    }

    expectedPrevHash = row.entryHash;
  }

  return {
    valid: true,
    checkedCount: rows.length,
    brokenEntryId: null,
  };
}
