import crypto from 'node:crypto';
import { getQuantumShield } from '../quantumShieldCrypto.ts';
import { recordDigitalCoreAudit } from './auditLedger.ts';
import type { AgentMessageEnvelope } from './types.ts';

const VALID_MESSAGE_TYPES = new Set([
  'task_dispatch',
  'task_result',
  'handoff_request',
  'tool_request',
]);

const FORBIDDEN_PRIVILEGE_ESCALATION_KEYS = new Set([
  'grantPermission',
  'grant_permission',
  'elevateRole',
  'elevate_role',
  'bypassAuth',
  'bypass_auth',
  'bypassEmergencyStop',
  'setAdmin',
  'isAdmin',
]);

const MAX_ENVELOPE_PAYLOAD_BYTES = 32 * 1024;
const DUPLICATE_TASK_TTL_MS = 10 * 60_000;

interface ActiveTaskSlot {
  taskFingerprint: string;
  tenantId: string;
  missionId: string;
  taskId: string;
  correlationId: string;
  status: 'in_progress' | 'completed';
  claimedAtMs: number;
  expiresAtMs: number;
}

const activeTaskSlots = new Map<string, ActiveTaskSlot>();

function pruneExpiredTaskSlots(nowMs = Date.now()): void {
  for (const [key, slot] of activeTaskSlots.entries()) {
    if (slot.expiresAtMs <= nowMs) {
      activeTaskSlots.delete(key);
    }
  }
}

export function createCorrelationId(prefix = 'corr'): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

export function buildTaskFingerprint(params: {
  tenantId: string;
  missionId: string;
  taskId: string;
  agentId: string;
  objective: string;
}): string {
  const canonical = JSON.stringify([
    params.tenantId.trim(),
    params.missionId.trim(),
    params.taskId.trim(),
    params.agentId.trim(),
    params.objective.trim().toLowerCase(),
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Prevents duplicate concurrent or replayed task execution within a mission/tenant window.
 */
export function claimTaskExecutionSlot(params: {
  tenantId: string;
  missionId: string;
  taskId: string;
  agentId: string;
  objective: string;
  correlationId: string;
  ttlMs?: number;
}): { accepted: boolean; duplicate: boolean; fingerprint: string; reason: string } {
  const nowMs = Date.now();
  pruneExpiredTaskSlots(nowMs);

  const fingerprint = buildTaskFingerprint(params);
  const existing = activeTaskSlots.get(fingerprint);
  if (existing && existing.expiresAtMs > nowMs) {
    return {
      accepted: false,
      duplicate: true,
      fingerprint,
      reason: `Duplicate task rejected: task "${params.taskId}" for agent "${params.agentId}" in mission "${params.missionId}" is already ${existing.status}.`,
    };
  }

  activeTaskSlots.set(fingerprint, {
    taskFingerprint: fingerprint,
    tenantId: params.tenantId,
    missionId: params.missionId,
    taskId: params.taskId,
    correlationId: params.correlationId,
    status: 'in_progress',
    claimedAtMs: nowMs,
    expiresAtMs: nowMs + (params.ttlMs ?? DUPLICATE_TASK_TTL_MS),
  });

  return {
    accepted: true,
    duplicate: false,
    fingerprint,
    reason: 'Task execution slot claimed.',
  };
}

export function markTaskSlotCompleted(fingerprint: string): void {
  const slot = activeTaskSlots.get(fingerprint);
  if (slot) {
    slot.status = 'completed';
  }
}

export function clearTaskSlotsForTests(): void {
  activeTaskSlots.clear();
}

/**
 * Strictly validates an inter-agent message envelope schema, enforces expiration,
 * payload bounds, and blocks any payload attempting to self-grant permissions or
 * bypass central authorization.
 */
export function validateAgentMessageEnvelope(raw: unknown): {
  valid: boolean;
  reason?: string;
  envelope?: AgentMessageEnvelope;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, reason: 'Agent message envelope must be a JSON object.' };
  }

  const obj = raw as Record<string, unknown>;
  const idPattern = /^[a-zA-Z0-9_.:-]{3,128}$/;

  const requiredIds: Array<keyof AgentMessageEnvelope> = [
    'messageId',
    'correlationId',
    'missionId',
    'taskId',
    'tenantId',
    'senderAgentId',
    'recipientAgentId',
  ];

  for (const field of requiredIds) {
    const val = obj[field];
    if (typeof val !== 'string' || !idPattern.test(val.trim())) {
      return { valid: false, reason: `Malformed or missing envelope field "${field}".` };
    }
  }

  if (typeof obj.messageType !== 'string' || !VALID_MESSAGE_TYPES.has(obj.messageType)) {
    return { valid: false, reason: `Invalid messageType "${String(obj.messageType)}".` };
  }

  const issuedMs = typeof obj.issuedAt === 'string' ? Date.parse(obj.issuedAt) : NaN;
  const expiresMs = typeof obj.expiresAt === 'string' ? Date.parse(obj.expiresAt) : NaN;
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return { valid: false, reason: 'Envelope issuedAt and expiresAt must be valid ISO timestamps.' };
  }
  if (expiresMs <= issuedMs || expiresMs <= Date.now()) {
    return { valid: false, reason: 'Agent message envelope is expired or has an invalid validity window.' };
  }

  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    return { valid: false, reason: 'Envelope payload must be a JSON object.' };
  }

  const payload = obj.payload as Record<string, unknown>;
  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (serializedBytes > MAX_ENVELOPE_PAYLOAD_BYTES) {
    return {
      valid: false,
      reason: `Envelope payload (${serializedBytes} bytes) exceeds max limit (${MAX_ENVELOPE_PAYLOAD_BYTES} bytes).`,
    };
  }

  // Deep check for self-escalation or authorization-bypass attempts in agent messages
  const checkForbiddenKeys = (node: unknown, depth = 0): string | null => {
    if (!node || typeof node !== 'object' || depth > 5) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = checkForbiddenKeys(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PRIVILEGE_ESCALATION_KEYS.has(k)) {
        return `Forbidden privilege-escalation field "${k}" detected in agent message payload.`;
      }
      const hit = checkForbiddenKeys(v, depth + 1);
      if (hit) return hit;
    }
    return null;
  };

  const escalationHit = checkForbiddenKeys(payload);
  if (escalationHit) {
    return { valid: false, reason: escalationHit };
  }

  return {
    valid: true,
    envelope: {
      messageId: String(obj.messageId).trim(),
      correlationId: String(obj.correlationId).trim(),
      missionId: String(obj.missionId).trim(),
      taskId: String(obj.taskId).trim(),
      tenantId: String(obj.tenantId).trim(),
      senderAgentId: String(obj.senderAgentId).trim(),
      recipientAgentId: String(obj.recipientAgentId).trim(),
      messageType: obj.messageType as AgentMessageEnvelope['messageType'],
      payload,
      issuedAt: String(obj.issuedAt),
      expiresAt: String(obj.expiresAt),
      signatureKeyId: typeof obj.signatureKeyId === 'string' ? obj.signatureKeyId : undefined,
      signatureB64: typeof obj.signatureB64 === 'string' ? obj.signatureB64 : undefined,
    },
  };
}

/**
 * Signs and cryptographically verifies an inter-agent envelope using Quantum Shield ML-DSA-65,
 * enforcing active, unexpired, unrevoked agent identities and replay protection.
 */
export async function signAndVerifyAgentEnvelope(envelope: AgentMessageEnvelope): Promise<{
  verified: boolean;
  keyId?: string;
  messageId?: string;
  reason: string;
}> {
  const schemaCheck = validateAgentMessageEnvelope(envelope);
  if (!schemaCheck.valid || !schemaCheck.envelope) {
    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_MESSAGE_REJECTED',
      severity: 'warning',
      tenantId: typeof envelope?.tenantId === 'string' ? envelope.tenantId : null,
      actor: typeof envelope?.senderAgentId === 'string' ? envelope.senderAgentId : 'unknown',
      actorType: 'agent',
      target: `mission:${envelope?.missionId || 'unknown'}:${envelope?.taskId || 'unknown'}`,
      correlationId: typeof envelope?.correlationId === 'string' ? envelope.correlationId : null,
      outcome: 'deny',
      detail: schemaCheck.reason || 'Malformed agent message envelope.',
    });
    return { verified: false, reason: schemaCheck.reason || 'Malformed agent message envelope.' };
  }

  try {
    const shield = getQuantumShield();
    const signedMsg = await shield.signAgentMessageAsync({
      agentId: envelope.senderAgentId,
      audience: envelope.recipientAgentId,
      payload: {
        correlationId: envelope.correlationId,
        missionId: envelope.missionId,
        taskId: envelope.taskId,
        tenantId: envelope.tenantId,
        messageType: envelope.messageType,
      },
      ttlSeconds: 300,
    });
    const verified = await shield.verifyAgentMessageAsync(signedMsg, {
      enforceReplayProtection: true,
    });
    if (!verified.valid) {
      await recordDigitalCoreAudit({
        category: 'agent',
        eventType: 'AGENT_IDENTITY_REJECTED',
        severity: 'warning',
        tenantId: envelope.tenantId,
        actor: envelope.senderAgentId,
        actorType: 'agent',
        target: `mission:${envelope.missionId}:${envelope.taskId}`,
        correlationId: envelope.correlationId,
        outcome: 'deny',
        detail: `Agent ML-DSA-65 verification failed: ${verified.reason || 'invalid signature'}.`,
      });
      return {
        verified: false,
        reason: verified.reason || 'Cryptographic agent identity verification failed.',
      };
    }

    return {
      verified: true,
      keyId: signedMsg.keyId,
      messageId: signedMsg.messageId,
      reason: 'Verified ML-DSA-65 agent message envelope.',
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Agent identity verification failed.';
    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_IDENTITY_REJECTED',
      severity: 'warning',
      tenantId: envelope.tenantId,
      actor: envelope.senderAgentId,
      actorType: 'agent',
      target: `mission:${envelope.missionId}:${envelope.taskId}`,
      correlationId: envelope.correlationId,
      outcome: 'deny',
      detail: reason,
    });
    return { verified: false, reason };
  }
}

/**
 * Executes an async specialist operation with hard per-attempt timeout,
 * bounded retries for transient errors, and strict failure isolation.
 */
export async function executeWithTimeoutAndRetry<T>(params: {
  operationName: string;
  timeoutMs: number;
  maxRetries: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  fn: (attempt: number, attemptSignal: AbortSignal) => Promise<T>;
}): Promise<{ ok: true; value: T; attempts: number } | { ok: false; error: string; timedOut: boolean; attempts: number }> {
  const maxAttempts = Math.max(1, Math.min(3, 1 + Math.max(0, params.maxRetries)));
  const timeoutMs = Math.max(50, Math.min(60_000, params.timeoutMs));
  const retryDelayMs = Math.max(10, Math.min(2_000, params.retryDelayMs ?? 150));

  let lastError = 'Operation failed.';
  let lastTimedOut = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (params.signal?.aborted) {
      return {
        ok: false,
        error: `Operation "${params.operationName}" aborted due to mission cancellation or Emergency Stop.`,
        timedOut: false,
        attempts: attempt - 1,
      };
    }

    const attemptController = new AbortController();
    const onParentAbort = () => attemptController.abort();
    params.signal?.addEventListener('abort', onParentAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const value = await Promise.race([
        params.fn(attempt, attemptController.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            attemptController.abort();
            reject(
              new Error(`STEP_TIMEOUT: "${params.operationName}" exceeded ${timeoutMs}ms on attempt ${attempt}.`)
            );
          }, timeoutMs);
        }),
      ]);
      return { ok: true, value, attempts: attempt };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      lastTimedOut = lastError.startsWith('STEP_TIMEOUT:');
      const nonRetryable =
        params.signal?.aborted ||
        /Forbidden|Unauthorized|Emergency Stop|revoked|expired|validation failed/i.test(lastError);
      if (nonRetryable || attempt >= maxAttempts) {
        return {
          ok: false,
          error: lastError,
          timedOut: lastTimedOut,
          attempts: attempt,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    } finally {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  return { ok: false, error: lastError, timedOut: lastTimedOut, attempts: maxAttempts };
}
