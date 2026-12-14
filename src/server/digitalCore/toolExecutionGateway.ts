import crypto from 'node:crypto';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { digitalCoreToolExecutions } from '../../db/schema.ts';
import { getSentinelOverviewForUser } from '../../db/sentinelRepository.ts';
import type { EmergencyStopPolicyStore } from '../../db/securityPolicyRepository.ts';
import { executeGroundedWebResearch, inspectPublicRobotsTxt } from '../ginBrain.ts';
import {
  analyzePublicServerInfrastructure,
  searchPublicCveIntelligence,
} from '../griConnectors.ts';
import {
  listDigitalCoreAuditEvents,
  recordDigitalCoreAudit,
  scrubAuditObject,
  scrubAuditText,
} from './auditLedger.ts';
import {
  listDevicesForTenant,
  revokeDevice,
  updateDeviceConnectionStatus,
} from './deviceRegistry.ts';
import { authorizePrincipalOperation } from './identityPermissionCore.ts';
import { evaluateExternalEgressPolicy } from './privacyBoundary.ts';
import type {
  ActionClass,
  CanonicalPermission,
  DataClassification,
  PrincipalType,
  ToolExecutionAuditRecord,
} from './types.ts';

const PROHIBITED_ARBITRARY_COMMAND_TOOLS = new Set([
  'shell',
  'bash',
  'sh',
  'cmd',
  'powershell',
  'exec',
  'spawn',
  'system',
  'eval',
  'arbitrary_command',
  'raw_fs_write',
  'hardware_actuate',
]);

const PRIVATE_OR_LOOPBACK_HOST_PATTERN =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.|0\.0\.0\.0|\[?::1\]?|\[?fe80:|\[?fc00:|\[?fd)/i;

export interface ToolDefinition {
  id: string;
  description: string;
  actionClass: ActionClass;
  requiredPermission: CanonicalPermission;
  requiresHumanApproval: boolean;
  defaultTimeoutMs: number;
  maxOutputBytes: number;
  externalDestination?: 'gemini_api' | 'nvd_cisa_public' | 'public_dns_ct';
  dataClassification: DataClassification;
  validateInput: (input: Record<string, unknown>) => { valid: boolean; reason?: string; sanitized?: Record<string, unknown> };
  execute: (
    sanitizedInput: Record<string, unknown>,
    ctx: {
      tenantId: string;
      actor: string;
      isAdmin: boolean;
      correlationId: string;
      signal: AbortSignal;
    }
  ) => Promise<unknown>;
}

/**
 * Ensures any relative path input stays strictly inside an allowed base directory
 * and rejects path traversal (`..`), null bytes, or absolute system paths.
 */
export function assertSafeConfinedPath(baseDir: string, candidatePath: string): string {
  const raw = String(candidatePath || '');
  if (!raw || raw.includes('\0') || path.isAbsolute(raw) || raw.includes('..')) {
    throw new Error('Filesystem confinement violation: absolute paths and traversal segments are blocked.');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, raw);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Filesystem confinement violation: path escapes allowed boundary.');
  }
  return resolvedTarget;
}

/**
 * Validates that a public hostname or HTTPS target is not targeting private/internal/metadata networks.
 */
export function validatePublicNetworkTarget(rawTarget: string): { valid: boolean; reason?: string; normalized?: string } {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed || trimmed.length > 240) {
    return { valid: false, reason: 'Target host/URL must be between 1 and 240 characters.' };
  }
  if (/[;&|`$<>\\]/.test(trimmed)) {
    return { valid: false, reason: 'Shell metacharacters are forbidden in network target parameters.' };
  }

  let hostname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return { valid: false, reason: 'Only http(s) schemes are permitted.' };
      }
      hostname = u.hostname;
    } catch {
      return { valid: false, reason: 'Malformed URL target.' };
    }
  } else if (trimmed.includes('://')) {
    return { valid: false, reason: 'Unsupported protocol scheme.' };
  }

  if (PRIVATE_OR_LOOPBACK_HOST_PATTERN.test(hostname) || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
    return {
      valid: false,
      reason: `Network restriction: target "${hostname}" resolves to a private, loopback, or internal scope.`,
    };
  }
  return { valid: true, normalized: trimmed };
}

function rejectUnknownKeys(
  input: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
): string | null {
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      return `Unexpected input field "${key}" rejected by strict tool schema.`;
    }
  }
  return null;
}

const BUILTIN_TOOLS: Record<string, ToolDefinition> = {
  web_research_grounding: {
    id: 'web_research_grounding',
    description: 'Read-only grounded public web research via server-side Gemini Search Grounding.',
    actionClass: 'read_only',
    requiredPermission: 'tool:web_research:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 20_000,
    maxOutputBytes: 64 * 1024,
    externalDestination: 'gemini_api',
    dataClassification: 'public_reference',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['query']));
      if (err) return { valid: false, reason: err };
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      if (query.length < 3 || query.length > 350) {
        return { valid: false, reason: 'query must be a string between 3 and 350 characters.' };
      }
      return { valid: true, sanitized: { query } };
    },
    async execute(input) {
      return executeGroundedWebResearch(String(input.query));
    },
  },

  public_cve_lookup: {
    id: 'public_cve_lookup',
    description: 'Read-only public CVE & CISA KEV advisory lookup.',
    actionClass: 'read_only',
    requiredPermission: 'tool:public_cve:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 15_000,
    maxOutputBytes: 64 * 1024,
    externalDestination: 'nvd_cisa_public',
    dataClassification: 'public_reference',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['query']));
      if (err) return { valid: false, reason: err };
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      if (query.length < 2 || query.length > 120) {
        return { valid: false, reason: 'query must be a string between 2 and 120 characters.' };
      }
      return { valid: true, sanitized: { query } };
    },
    async execute(input) {
      return searchPublicCveIntelligence(String(input.query));
    },
  },

  sentinel_fleet_read: {
    id: 'sentinel_fleet_read',
    description: 'Read-only tenant-scoped Sentinel fleet overview from PostgreSQL.',
    actionClass: 'read_only',
    requiredPermission: 'tool:sentinel_fleet:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 128 * 1024,
    dataClassification: 'operational_telemetry',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set([]));
      if (err) return { valid: false, reason: err };
      return { valid: true, sanitized: {} };
    },
    async execute(_input, ctx) {
      return getSentinelOverviewForUser(ctx.tenantId);
    },
  },

  passive_dns_ct: {
    id: 'passive_dns_ct',
    description: 'Read-only passive public DNS and Certificate Transparency lookup (SSRF-hardened).',
    actionClass: 'read_only',
    requiredPermission: 'tool:passive_dns:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 15_000,
    maxOutputBytes: 64 * 1024,
    externalDestination: 'public_dns_ct',
    dataClassification: 'public_reference',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['hostname', 'authorizedScopeConfirmed']));
      if (err) return { valid: false, reason: err };
      if (input.authorizedScopeConfirmed !== true) {
        return { valid: false, reason: 'authorizedScopeConfirmed=true is required for passive_dns_ct.' };
      }
      const check = validatePublicNetworkTarget(String(input.hostname || ''));
      if (!check.valid) return { valid: false, reason: check.reason };
      return { valid: true, sanitized: { hostname: check.normalized!, authorizedScopeConfirmed: true } };
    },
    async execute(input) {
      return analyzePublicServerInfrastructure(String(input.hostname));
    },
  },

  robots_compliance: {
    id: 'robots_compliance',
    description: 'Read-only public robots.txt crawl policy inspector (SSRF-hardened).',
    actionClass: 'read_only',
    requiredPermission: 'tool:robots_compliance:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 12_000,
    maxOutputBytes: 32 * 1024,
    externalDestination: 'public_dns_ct',
    dataClassification: 'public_reference',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['url']));
      if (err) return { valid: false, reason: err };
      const check = validatePublicNetworkTarget(String(input.url || ''));
      if (!check.valid) return { valid: false, reason: check.reason };
      return { valid: true, sanitized: { url: check.normalized! } };
    },
    async execute(input) {
      return inspectPublicRobotsTxt(String(input.url));
    },
  },

  device_registry_read: {
    id: 'device_registry_read',
    description: 'Read-only listing of authorized devices belonging strictly to the requesting tenant.',
    actionClass: 'read_only',
    requiredPermission: 'tool:device_registry:read',
    requiresHumanApproval: false,
    defaultTimeoutMs: 8_000,
    maxOutputBytes: 64 * 1024,
    dataClassification: 'operational_telemetry',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set([]));
      if (err) return { valid: false, reason: err };
      return { valid: true, sanitized: {} };
    },
    async execute(_input, ctx) {
      const devices = await listDevicesForTenant(ctx.tenantId);
      return { count: devices.length, devices };
    },
  },

  device_status_update: {
    id: 'device_status_update',
    description: 'State-changing device connection status update (requires explicit permission + human approval).',
    actionClass: 'state_changing',
    requiredPermission: 'tool:device_registry:write',
    requiresHumanApproval: true,
    defaultTimeoutMs: 8_000,
    maxOutputBytes: 16 * 1024,
    dataClassification: 'operational_telemetry',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['deviceId', 'connectionStatus']));
      if (err) return { valid: false, reason: err };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      if (!/^dcdev-[a-zA-Z0-9_-]{4,64}$/.test(deviceId)) {
        return { valid: false, reason: 'Invalid deviceId format.' };
      }
      const st = input.connectionStatus;
      if (st !== 'registered' && st !== 'online' && st !== 'offline' && st !== 'suspended') {
        return {
          valid: false,
          reason: 'connectionStatus must be "registered", "online", "offline", or "suspended".',
        };
      }
      return { valid: true, sanitized: { deviceId, connectionStatus: st } };
    },
    async execute(input, ctx) {
      return updateDeviceConnectionStatus({
        deviceId: String(input.deviceId),
        tenantId: ctx.tenantId,
        connectionStatus: input.connectionStatus as 'registered' | 'online' | 'offline' | 'suspended',
        actor: ctx.actor,
        correlationId: ctx.correlationId,
      });
    },
  },

  device_revoke_action: {
    id: 'device_revoke_action',
    description: 'Destructive device revocation invalidating credentials and permissions (requires human approval).',
    actionClass: 'destructive',
    requiredPermission: 'tool:device_registry:revoke',
    requiresHumanApproval: true,
    defaultTimeoutMs: 8_000,
    maxOutputBytes: 16 * 1024,
    dataClassification: 'operational_telemetry',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['deviceId', 'reason']));
      if (err) return { valid: false, reason: err };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      if (!/^dcdev-[a-zA-Z0-9_-]{4,64}$/.test(deviceId)) {
        return { valid: false, reason: 'Invalid deviceId format.' };
      }
      const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 200) : 'Tool-initiated revocation';
      return { valid: true, sanitized: { deviceId, reason } };
    },
    async execute(input, ctx) {
      return revokeDevice({
        deviceId: String(input.deviceId),
        callerUid: ctx.tenantId,
        callerActor: ctx.actor,
        callerIsAdmin: ctx.isAdmin,
        reason: String(input.reason),
        correlationId: ctx.correlationId,
      });
    },
  },

  sensitive_audit_export: {
    id: 'sensitive_audit_export',
    description: 'Sensitive tenant-scoped audit trail export (requires explicit permission + human approval).',
    actionClass: 'sensitive',
    requiredPermission: 'tool:sensitive_audit:export',
    requiresHumanApproval: true,
    defaultTimeoutMs: 8_000,
    maxOutputBytes: 64 * 1024,
    dataClassification: 'operational_telemetry',
    validateInput(input) {
      const err = rejectUnknownKeys(input, new Set(['limit']));
      if (err) return { valid: false, reason: err };
      const limit =
        input.limit === undefined
          ? 25
          : Number.isInteger(input.limit) && Number(input.limit) >= 1 && Number(input.limit) <= 100
            ? Number(input.limit)
            : -1;
      if (limit < 1) {
        return { valid: false, reason: 'limit must be an integer between 1 and 100.' };
      }
      return { valid: true, sanitized: { limit } };
    },
    async execute(input, ctx) {
      await recordDigitalCoreAudit({
        category: 'sensitive_data',
        eventType: 'SENSITIVE_DATA_ACCESS',
        severity: 'warning',
        tenantId: ctx.tenantId,
        actor: ctx.actor,
        actorType: ctx.isAdmin ? 'admin' : 'user',
        target: 'dc_audit_events:export',
        correlationId: ctx.correlationId,
        outcome: 'allow',
        detail: `Exported up to ${input.limit} tenant-scoped operational audit records.`,
      });
      const events = await listDigitalCoreAuditEvents({
        tenantId: ctx.tenantId,
        limit: Number(input.limit),
      });
      return { exportedCount: events.length, events };
    },
  },
};

export function listRegisteredTools() {
  return Object.values(BUILTIN_TOOLS).map((tool) => ({
    id: tool.id,
    description: tool.description,
    actionClass: tool.actionClass,
    requiredPermission: tool.requiredPermission,
    requiresHumanApproval: tool.requiresHumanApproval,
    defaultTimeoutMs: tool.defaultTimeoutMs,
    maxOutputBytes: tool.maxOutputBytes,
    externalDestination: tool.externalDestination ?? null,
    dataClassification: tool.dataClassification,
  }));
}

export interface ExecuteControlledToolInput {
  toolId: string;
  input: Record<string, unknown>;
  tenantId: string;
  principalType: PrincipalType;
  requestingAgentId: string;
  callerActor: string;
  callerIsAdmin: boolean;
  correlationId?: string;
  approvalId?: string;
  timeoutMsOverride?: number;
  selfDeclaredOnly?: boolean;
  verifiedSignatureProof?: {
    messageId: string;
    keyId: string;
    verifiedByQuantumShield: boolean;
  };
  verifiedDeviceCredentialId?: string;
  verifiedIntegrationId?: string;
  explicitExternalConsent?: boolean;
  emergencyStopStore?: EmergencyStopPolicyStore;
  customToolOverrides?: Record<string, ToolDefinition>;
}

export interface ExecuteControlledToolResult {
  ok: boolean;
  executionId: string;
  correlationId: string;
  status: 'succeeded' | 'denied' | 'timed_out' | 'failed' | 'blocked_emergency_stop';
  permissionDecision: 'allow' | 'deny' | 'approval_required';
  reason: string;
  durationMs: number;
  output?: unknown;
}

async function persistToolExecutionRecord(params: {
  id: string;
  correlationId: string;
  tenantId: string;
  principalType: PrincipalType;
  requestingAgentId: string;
  toolId: string;
  actionClass: ActionClass;
  permissionRequired: string;
  permissionDecision: 'allow' | 'deny' | 'approval_required';
  decisionReason: string;
  approvalId?: string | null;
  inputSummary: Record<string, unknown>;
  status: 'succeeded' | 'denied' | 'timed_out' | 'failed' | 'blocked_emergency_stop';
  durationMs: number;
  resultSummary: string;
}): Promise<void> {
  await db.insert(digitalCoreToolExecutions).values({
    id: params.id,
    correlationId: params.correlationId,
    tenantId: params.tenantId,
    principalType: params.principalType,
    requestingAgentId: params.requestingAgentId.slice(0, 80),
    toolId: params.toolId.slice(0, 80),
    actionClass: params.actionClass,
    permissionRequired: params.permissionRequired.slice(0, 96),
    permissionDecision: params.permissionDecision,
    decisionReason: scrubAuditText(params.decisionReason, 280),
    approvalId: params.approvalId ?? null,
    inputSummaryJson: JSON.stringify(scrubAuditObject(params.inputSummary)),
    status: params.status,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    resultSummary: scrubAuditText(params.resultSummary, 320),
    createdAt: new Date(),
  });
}

/**
 * Centralized Controlled Tool Execution Gateway.
 * Enforces:
 * - Prohibition of arbitrary command/shell execution
 * - Input schema validation & path/network confinement
 * - Authoritative Emergency Stop check
 * - Verifiable identity & least-privilege permission grant + human approval
 * - Privacy & external data egress policy
 * - Hard execution timeout & output byte resource limits
 * - Immutable execution and operational audit recording
 */
export async function executeControlledTool(
  params: ExecuteControlledToolInput
): Promise<ExecuteControlledToolResult> {
  const startedMs = Date.now();
  const executionId = `dctool-${startedMs}-${crypto.randomBytes(5).toString('hex')}`;
  const correlationId = params.correlationId || `corr-${crypto.randomUUID()}`;
  const toolId = String(params.toolId || '').trim();
  const rawInput =
    params.input && typeof params.input === 'object' && !Array.isArray(params.input)
      ? params.input
      : {};

  // 1. Permanently block arbitrary command execution & unregistered tools
  if (PROHIBITED_ARBITRARY_COMMAND_TOOLS.has(toolId.toLowerCase())) {
    const reason = `Arbitrary command/shell execution tool "${toolId}" is permanently prohibited.`;
    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId,
      actionClass: 'destructive',
      permissionRequired: 'prohibited',
      permissionDecision: 'deny',
      decisionReason: reason,
      inputSummary: rawInput,
      status: 'denied',
      durationMs: Date.now() - startedMs,
      resultSummary: reason,
    });
    await recordDigitalCoreAudit({
      category: 'tool',
      eventType: 'TOOL_DENIED',
      severity: 'critical',
      tenantId: params.tenantId,
      actor: params.requestingAgentId,
      actorType: params.principalType === 'device' ? 'device' : 'agent',
      target: `tool:${toolId}`,
      correlationId,
      outcome: 'deny',
      detail: reason,
    });
    return {
      ok: false,
      executionId,
      correlationId,
      status: 'denied',
      permissionDecision: 'deny',
      reason,
      durationMs: Date.now() - startedMs,
    };
  }

  const toolMap = { ...BUILTIN_TOOLS, ...(params.customToolOverrides || {}) };
  const tool = toolMap[toolId];
  if (!tool) {
    const reason = `Unknown or unregistered tool "${toolId}". Only explicitly registered tools may execute.`;
    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId: toolId || 'unknown',
      actionClass: 'read_only',
      permissionRequired: 'unregistered',
      permissionDecision: 'deny',
      decisionReason: reason,
      inputSummary: rawInput,
      status: 'denied',
      durationMs: Date.now() - startedMs,
      resultSummary: reason,
    });
    return {
      ok: false,
      executionId,
      correlationId,
      status: 'denied',
      permissionDecision: 'deny',
      reason,
      durationMs: Date.now() - startedMs,
    };
  }

  // 2. Strict input schema validation BEFORE consuming approvals or invoking handlers
  const validation = tool.validateInput(rawInput);
  if (!validation.valid) {
    const reason = `Tool input schema validation failed: ${validation.reason}`;
    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId: tool.id,
      actionClass: tool.actionClass,
      permissionRequired: tool.requiredPermission,
      permissionDecision: 'deny',
      decisionReason: reason,
      approvalId: params.approvalId ?? null,
      inputSummary: rawInput,
      status: 'denied',
      durationMs: Date.now() - startedMs,
      resultSummary: reason,
    });
    await recordDigitalCoreAudit({
      category: 'tool',
      eventType: 'TOOL_DENIED',
      severity: 'warning',
      tenantId: params.tenantId,
      actor: params.requestingAgentId,
      actorType: params.principalType === 'device' ? 'device' : 'agent',
      target: `tool:${tool.id}`,
      correlationId,
      outcome: 'deny',
      detail: reason,
    });
    return {
      ok: false,
      executionId,
      correlationId,
      status: 'denied',
      permissionDecision: 'deny',
      reason,
      durationMs: Date.now() - startedMs,
    };
  }

  // 3. Central Identity, Permission, Human Approval & Emergency Stop authorization
  const authz = await authorizePrincipalOperation({
    tenantId: params.tenantId,
    principalType: params.principalType,
    principalId: params.requestingAgentId,
    permission: tool.requiredPermission,
    actionClass: tool.actionClass,
    operationName: tool.id,
    approvalId: params.approvalId,
    consumeApproval: true,
    selfDeclaredOnly: params.selfDeclaredOnly,
    verifiedSignatureProof: params.verifiedSignatureProof,
    verifiedDeviceCredentialId: params.verifiedDeviceCredentialId,
    verifiedIntegrationId: params.verifiedIntegrationId,
    correlationId,
    emergencyStopStore: params.emergencyStopStore,
  });

  if (!authz.allowed) {
    const status = authz.emergencyStopBlocked ? 'blocked_emergency_stop' : 'denied';
    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId: tool.id,
      actionClass: tool.actionClass,
      permissionRequired: tool.requiredPermission,
      permissionDecision: authz.decision,
      decisionReason: authz.reason,
      approvalId: params.approvalId ?? null,
      inputSummary: validation.sanitized || rawInput,
      status,
      durationMs: Date.now() - startedMs,
      resultSummary: authz.reason,
    });
    return {
      ok: false,
      executionId,
      correlationId,
      status,
      permissionDecision: authz.decision,
      reason: authz.reason,
      durationMs: Date.now() - startedMs,
    };
  }

  // 4. Privacy & External Data Boundary check for external-egress tools
  if (tool.externalDestination) {
    const isConfigured =
      tool.externalDestination === 'gemini_api'
        ? Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY')
        : true;
    const egress = await evaluateExternalEgressPolicy({
      tenantId: params.tenantId,
      actor: params.requestingAgentId,
      destinationService: tool.externalDestination,
      classification: tool.dataClassification,
      explicitUserAuthorization: params.explicitExternalConsent ?? true,
      externalServiceConfigured: isConfigured,
      correlationId,
    });
    if (!egress.allowed) {
      await persistToolExecutionRecord({
        id: executionId,
        correlationId,
        tenantId: params.tenantId,
        principalType: params.principalType,
        requestingAgentId: params.requestingAgentId,
        toolId: tool.id,
        actionClass: tool.actionClass,
        permissionRequired: tool.requiredPermission,
        permissionDecision: 'deny',
        decisionReason: egress.reason,
        approvalId: authz.approvalId ?? null,
        inputSummary: validation.sanitized || rawInput,
        status: 'denied',
        durationMs: Date.now() - startedMs,
        resultSummary: egress.reason,
      });
      return {
        ok: false,
        executionId,
        correlationId,
        status: 'denied',
        permissionDecision: 'deny',
        reason: egress.reason,
        durationMs: Date.now() - startedMs,
      };
    }
  }

  // 5. Execute inside hard timeout and output-size resource cap
  const timeoutMs = Number.isFinite(params.timeoutMsOverride)
    ? Math.max(50, Math.min(tool.defaultTimeoutMs, Number(params.timeoutMsOverride)))
    : tool.defaultTimeoutMs;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const output = await Promise.race([
      tool.execute(validation.sanitized || {}, {
        tenantId: params.tenantId,
        actor: params.callerActor,
        isAdmin: params.callerIsAdmin,
        correlationId,
        signal: controller.signal,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`TOOL_TIMEOUT: Tool "${tool.id}" exceeded execution timeout of ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);

    const serializedSize = Buffer.byteLength(JSON.stringify(output ?? null), 'utf8');
    if (serializedSize > tool.maxOutputBytes) {
      throw new Error(
        `TOOL_RESOURCE_LIMIT: Output size (${serializedSize} bytes) exceeded tool limit (${tool.maxOutputBytes} bytes).`
      );
    }

    const durationMs = Date.now() - startedMs;
    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId: tool.id,
      actionClass: tool.actionClass,
      permissionRequired: tool.requiredPermission,
      permissionDecision: 'allow',
      decisionReason: authz.reason,
      approvalId: authz.approvalId ?? null,
      inputSummary: validation.sanitized || {},
      status: 'succeeded',
      durationMs,
      resultSummary: `Succeeded (${serializedSize} bytes).`,
    });

    await recordDigitalCoreAudit({
      category: 'tool',
      eventType: 'TOOL_INVOKED',
      severity: tool.actionClass === 'read_only' ? 'info' : 'warning',
      tenantId: params.tenantId,
      actor: params.requestingAgentId,
      actorType: params.principalType === 'device' ? 'device' : 'agent',
      target: `tool:${tool.id}`,
      correlationId,
      outcome: 'allow',
      detail: `Executed ${tool.id} (${tool.actionClass}) in ${durationMs}ms (output=${serializedSize}B${authz.approvalId ? `, approval=${authz.approvalId}` : ''}).`,
    });

    return {
      ok: true,
      executionId,
      correlationId,
      status: 'succeeded',
      permissionDecision: 'allow',
      reason: authz.reason,
      durationMs,
      output,
    };
  } catch (err) {
    const durationMs = Date.now() - startedMs;
    const msg = err instanceof Error ? err.message : 'Tool execution failed.';
    const isTimeout = msg.startsWith('TOOL_TIMEOUT:');
    const status = isTimeout ? 'timed_out' : 'failed';

    await persistToolExecutionRecord({
      id: executionId,
      correlationId,
      tenantId: params.tenantId,
      principalType: params.principalType,
      requestingAgentId: params.requestingAgentId,
      toolId: tool.id,
      actionClass: tool.actionClass,
      permissionRequired: tool.requiredPermission,
      permissionDecision: 'allow',
      decisionReason: authz.reason,
      approvalId: authz.approvalId ?? null,
      inputSummary: validation.sanitized || {},
      status,
      durationMs,
      resultSummary: msg,
    });

    await recordDigitalCoreAudit({
      category: 'tool',
      eventType: isTimeout ? 'TOOL_TIMEOUT' : 'TOOL_FAILED',
      severity: 'warning',
      tenantId: params.tenantId,
      actor: params.requestingAgentId,
      actorType: params.principalType === 'device' ? 'device' : 'agent',
      target: `tool:${tool.id}`,
      correlationId,
      outcome: 'error',
      detail: msg,
    });

    return {
      ok: false,
      executionId,
      correlationId,
      status,
      permissionDecision: 'allow',
      reason: msg,
      durationMs,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function listToolExecutionsForTenant(
  tenantId: string,
  limit = 50
): Promise<ToolExecutionAuditRecord[]> {
  const rows = await db
    .select()
    .from(digitalCoreToolExecutions)
    .where(eq(digitalCoreToolExecutions.tenantId, tenantId))
    .orderBy(desc(digitalCoreToolExecutions.createdAt))
    .limit(Math.max(1, Math.min(200, limit)));

  return rows.map((row) => {
    let inputSummary: Record<string, unknown> = {};
    try {
      inputSummary = JSON.parse(row.inputSummaryJson || '{}') as Record<string, unknown>;
    } catch {
      inputSummary = {};
    }
    return {
      id: row.id,
      correlationId: row.correlationId,
      tenantId: row.tenantId,
      principalType: row.principalType as PrincipalType,
      requestingAgentId: row.requestingAgentId,
      toolId: row.toolId,
      actionClass: row.actionClass as ActionClass,
      permissionRequired: row.permissionRequired,
      permissionDecision: row.permissionDecision as 'allow' | 'deny' | 'approval_required',
      decisionReason: row.decisionReason,
      approvalId: row.approvalId,
      inputSummary,
      status: row.status as ToolExecutionAuditRecord['status'],
      durationMs: row.durationMs,
      resultSummary: row.resultSummary,
      createdAt: row.createdAt.toISOString(),
    };
  });
}
