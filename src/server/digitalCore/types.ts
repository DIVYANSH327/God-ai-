// ============================================================================
// GOD-X Phase 5 — Secure Digital Core Canonical Types & Policy Constants
// ============================================================================

export type PrincipalType = 'agent' | 'integration' | 'device';

export type ActionClass = 'read_only' | 'state_changing' | 'destructive' | 'sensitive';

export type RiskLevel = 'medium' | 'high' | 'critical';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

export type AuditCategory =
  | 'auth'
  | 'permission'
  | 'device'
  | 'agent'
  | 'tool'
  | 'sensitive_data'
  | 'admin'
  | 'emergency_stop'
  | 'privacy';

export type AuditSeverity = 'info' | 'warning' | 'critical';

export type AuditActorType = 'user' | 'admin' | 'agent' | 'device' | 'system' | 'anonymous';

export type AuditOutcome = 'allow' | 'deny' | 'error' | 'info';

export type DigitalCoreDeviceType =
  | 'personal_computer'
  | 'mobile_device'
  | 'esp32'
  | 'raspberry_pi'
  | 'camera_sensor'
  | 'printer_3d'
  | 'robotics_hardware';

export const SUPPORTED_DEVICE_TYPES: ReadonlySet<DigitalCoreDeviceType> = new Set([
  'personal_computer',
  'mobile_device',
  'esp32',
  'raspberry_pi',
  'camera_sensor',
  'printer_3d',
  'robotics_hardware',
]);

export type DeviceConnectionStatus = 'registered' | 'online' | 'offline' | 'suspended' | 'revoked';

export type DeviceRegistrationStatus = 'pending_authorization' | 'active' | 'revoked' | 'removed';

export type DeviceAuthMethod = 'device_token_sha256' | 'mtls_cert_sha256';

/**
 * Explicit canonical permissions enforced by the centralized Identity & Permission Core.
 * Wildcards (`*`) and unrestricted shell/hardware permissions are permanently disallowed.
 */
export const CANONICAL_PERMISSIONS = [
  'tool:web_research:read',
  'tool:public_cve:read',
  'tool:sentinel_fleet:read',
  'tool:passive_dns:read',
  'tool:robots_compliance:read',
  'tool:device_registry:read',
  'tool:device_registry:write',
  'tool:device_registry:revoke',
  'tool:sensitive_audit:export',
  'tool:external_egress:send',
  'agent:mission:execute',
  'agent:handoff:dispatch',
  'device:telemetry:submit',
  'device:heartbeat:send',
  'device:metadata:read',
] as const;

export type CanonicalPermission = (typeof CANONICAL_PERMISSIONS)[number];

export const CANONICAL_PERMISSION_SET: ReadonlySet<string> = new Set(CANONICAL_PERMISSIONS);

/**
 * Device-safe least-privilege scopes permitted during explicit enrollment.
 * Automatic access to personal files, cameras, microphones, networks, or physical hardware
 * actuation is strictly prohibited in Phase 5.
 */
export const ALLOWED_DEVICE_PERMISSION_SCOPES: ReadonlySet<string> = new Set([
  'device:heartbeat:send',
  'device:telemetry:submit',
  'device:metadata:read',
]);

export const PROHIBITED_PERMISSION_PATTERNS: ReadonlyArray<RegExp> = [
  /\*/,
  /^admin:/i,
  /^root:/i,
  /^shell:/i,
  /^exec:/i,
  /^fs:all/i,
  /^hardware:actuate/i,
  /^personal_files:auto/i,
  /^camera:auto/i,
  /^microphone:auto/i,
];

export interface PermissionGrantRecord {
  id: string;
  tenantId: string;
  principalType: PrincipalType;
  principalId: string;
  permission: CanonicalPermission | string;
  actionClass: ActionClass;
  requiresHumanApproval: boolean;
  constraints: Record<string, unknown>;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revocationReason: string | null;
  isActive: boolean;
}

export interface HumanApprovalRecord {
  id: string;
  tenantId: string;
  principalType: PrincipalType | 'user';
  principalId: string;
  operation: string;
  resourceTarget: string;
  riskLevel: RiskLevel;
  rationale: string;
  correlationId: string;
  status: ApprovalStatus;
  requestedBy: string;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  consumedAt: string | null;
}

export interface AuthorizedDeviceRecord {
  id: string;
  tenantId: string;
  displayName: string;
  deviceType: DigitalCoreDeviceType;
  capabilities: string[];
  connectionStatus: DeviceConnectionStatus;
  registrationStatus: DeviceRegistrationStatus;
  permissionScope: string[];
  authMethod: DeviceAuthMethod;
  credentialPrefix: string;
  certificateRef: string | null;
  credentialExpiresAt: string;
  enrolledBy: string;
  enrolledAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revocationReason: string | null;
  lastSeenAt: string | null;
  metadata: Record<string, unknown>;
}

export interface ToolExecutionAuditRecord {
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
  approvalId: string | null;
  inputSummary: Record<string, unknown>;
  status: 'succeeded' | 'denied' | 'timed_out' | 'failed' | 'blocked_emergency_stop';
  durationMs: number;
  resultSummary: string;
  createdAt: string;
}

export interface DigitalCoreAuditEventRecord {
  id: string;
  timestamp: string;
  category: AuditCategory;
  eventType: string;
  severity: AuditSeverity;
  tenantId: string | null;
  actor: string;
  actorType: AuditActorType;
  target: string;
  correlationId: string | null;
  outcome: AuditOutcome;
  detail: string;
  prevHash: string;
  entryHash: string;
}

export interface AgentMessageEnvelope {
  messageId: string;
  correlationId: string;
  missionId: string;
  taskId: string;
  tenantId: string;
  senderAgentId: string;
  recipientAgentId: string;
  messageType: 'task_dispatch' | 'task_result' | 'handoff_request' | 'tool_request';
  payload: Record<string, unknown>;
  issuedAt: string;
  expiresAt: string;
  signatureKeyId?: string;
  signatureB64?: string;
}

export type DataClassification =
  | 'public_reference'
  | 'workspace_general'
  | 'operational_telemetry'
  | 'personal_device_private'
  | 'restricted_secret';
