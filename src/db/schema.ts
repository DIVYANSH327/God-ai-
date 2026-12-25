import { relations } from 'drizzle-orm';
import { boolean, index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

// Linked to Firebase Auth UID directly as primary key for type-safe foreign keys
export const users = pgTable('users', {
  uid: text('uid').primaryKey(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Authorized enrolled servers running GOD Sentinel Micro Agent
export const sentinelAgents = pgTable('sentinel_agents', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  hostname: text('hostname').notNull(),
  region: text('region').notNull(),
  ipAddress: text('ip_address').notNull(),
  osType: text('os_type').notNull(), // 'linux' | 'windows'
  osVersion: text('os_version').notNull(),
  agentVersion: text('agent_version').notNull(),
  targetVersion: text('target_version').notNull(),
  status: text('status').notNull(), // 'online' | 'degraded' | 'offline' | 'isolated' | 'revoked'
  deviceTokenHash: text('device_token_hash').notNull(),
  cpuPercent: integer('cpu_percent').default(0).notNull(),
  ramPercent: integer('ram_percent').default(0).notNull(),
  diskPercent: integer('disk_percent').default(0).notNull(),
  uptimeSec: integer('uptime_sec').default(0).notNull(),
  servicesJson: text('services_json').default('[]').notNull(),
  resourceLimitsJson: text('resource_limits_json').notNull(),
  tagsJson: text('tags_json').default('[]').notNull(),
  lastHeartbeatAt: timestamp('last_heartbeat_at'),
  enrolledAt: timestamp('enrolled_at').defaultNow().notNull(),
  revokedAt: timestamp('revoked_at'),
});

// Single-use enrollment tokens (only SHA-256 hash is persisted)
export const sentinelEnrollmentTokens = pgTable('sentinel_enrollment_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  label: text('label').notNull(),
  region: text('region').notNull(),
  osType: text('os_type').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  usedByAgentId: text('used_by_agent_id'),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Normalized, deduplicated security telemetry with provenance
export const sentinelEvents = pgTable('sentinel_events', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  agentId: text('agent_id')
    .references(() => sentinelAgents.id, { onDelete: 'cascade' })
    .notNull(),
  region: text('region').notNull(),
  hostname: text('hostname').notNull(),
  eventType: text('event_type').notNull(), // 'process' | 'auth' | 'network' | 'fim' | 'log' | 'heartbeat'
  severity: text('severity').notNull(), // 'info' | 'low' | 'medium' | 'high' | 'critical'
  fingerprint: text('fingerprint').notNull(),
  occurrenceCount: integer('occurrence_count').default(1).notNull(),
  summary: text('summary').notNull(),
  payloadJson: text('payload_json').notNull(),
  provenanceJson: text('provenance_json').notNull(),
  observedAt: timestamp('observed_at').notNull(),
  ingestedAt: timestamp('ingested_at').defaultNow().notNull(),
});

// Correlated incidents and Gemini Central Brain investigation reports
export const sentinelIncidents = pgTable('sentinel_incidents', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  title: text('title').notNull(),
  severity: text('severity').notNull(), // 'low' | 'medium' | 'high' | 'critical'
  status: text('status').notNull(), // 'open' | 'investigating' | 'contained' | 'resolved'
  region: text('region').notNull(),
  correlationType: text('correlation_type').notNull(),
  affectedAgentIdsJson: text('affected_agent_ids_json').notNull(),
  evidenceEventIdsJson: text('evidence_event_ids_json').notNull(),
  mitreTechniquesJson: text('mitre_techniques_json').notNull(),
  hypothesesJson: text('hypotheses_json').notNull(),
  timelineJson: text('timeline_json').notNull(),
  investigationReport: text('investigation_report').notNull(),
  confidenceScore: integer('confidence_score').default(0).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Human-in-the-loop defensive remediation queue (never auto-executed)
export const sentinelApprovalActions = pgTable('sentinel_approval_actions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  agentId: text('agent_id')
    .references(() => sentinelAgents.id, { onDelete: 'cascade' })
    .notNull(),
  incidentId: text('incident_id'),
  actionType: text('action_type').notNull(), // 'isolate_server' | 'terminate_process' | 'firewall_policy'
  targetDetail: text('target_detail').notNull(),
  rationale: text('rationale').notNull(),
  status: text('status').notNull(), // 'pending_approval' | 'approved' | 'rejected' | 'executed'
  requestedBy: text('requested_by').notNull(),
  decidedBy: text('decided_by'),
  decisionNote: text('decision_note'),
  requestedAt: timestamp('requested_at').defaultNow().notNull(),
  decidedAt: timestamp('decided_at'),
});

// Immutable administrative audit log for all Sentinel governance actions
export const sentinelAuditLogs = pgTable('sentinel_audit_logs', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .references(() => users.uid, { onDelete: 'cascade' })
    .notNull(),
  action: text('action').notNull(),
  actor: text('actor').notNull(),
  targetId: text('target_id').notNull(),
  severity: text('severity').default('info').notNull(),
  details: text('details').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  agents: many(sentinelAgents),
  enrollmentTokens: many(sentinelEnrollmentTokens),
  events: many(sentinelEvents),
  incidents: many(sentinelIncidents),
  approvalActions: many(sentinelApprovalActions),
  auditLogs: many(sentinelAuditLogs),
}));

export const sentinelAgentsRelations = relations(sentinelAgents, ({ one, many }) => ({
  owner: one(users, {
    fields: [sentinelAgents.userId],
    references: [users.uid],
  }),
  events: many(sentinelEvents),
  approvalActions: many(sentinelApprovalActions),
}));

export const sentinelEventsRelations = relations(sentinelEvents, ({ one }) => ({
  owner: one(users, {
    fields: [sentinelEvents.userId],
    references: [users.uid],
  }),
  agent: one(sentinelAgents, {
    fields: [sentinelEvents.agentId],
    references: [sentinelAgents.id],
  }),
}));

export const sentinelApprovalActionsRelations = relations(sentinelApprovalActions, ({ one }) => ({
  owner: one(users, {
    fields: [sentinelApprovalActions.userId],
    references: [users.uid],
  }),
  agent: one(sentinelAgents, {
    fields: [sentinelApprovalActions.agentId],
    references: [sentinelAgents.id],
  }),
}));

// ============================================================================
// GOD Quantum Shield v1.0 — Durable Multi-Instance Security State Tables (V-04)
// Strictly stores metadata, public keys, nonces, and rate windows ONLY.
// NEVER stores plaintext private keys, DEKs, KEKs, or master seeds.
// ============================================================================

export const qsKeyVersions = pgTable('qs_key_versions', {
  version: integer('version').primaryKey(),
  keyId: text('key_id').notNull().unique(),
  algorithm: text('algorithm').notNull(),
  kdf: text('kdf').notNull(),
  kmsMode: text('kms_mode').notNull(),
  kmsResourceRef: text('kms_resource_ref'),
  kmsCryptoKeyVersionName: text('kms_crypto_key_version_name'),
  kmsVersionState: text('kms_version_state').default('LOCAL_EPHEMERAL').notNull(),
  status: text('status').notNull(), // 'active' | 'decrypt_only' | 'revoked'
  fingerprintSha384: text('fingerprint_sha384').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  rotatedAt: timestamp('rotated_at'),
  revokedAt: timestamp('revoked_at'),
  revocationReason: text('revocation_reason'),
  metadataJson: text('metadata_json').default('{}').notNull(),
});

export const qsKeyRevocations = pgTable('qs_key_revocations', {
  id: text('id').primaryKey(),
  keyId: text('key_id').notNull(),
  versionId: integer('version_id').notNull(),
  kmsCryptoKeyVersionName: text('kms_crypto_key_version_name'),
  reason: text('reason').notNull(),
  revokedAt: timestamp('revoked_at').defaultNow().notNull(),
  authorizedAdmin: text('authorized_admin').notNull(),
  auditEventId: text('audit_event_id').notNull(),
  kmsActionTaken: text('kms_action_taken').notNull(),
});

export const qsKeyRotationEvents = pgTable('qs_key_rotation_events', {
  id: text('id').primaryKey(),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
  action: text('action').notNull(), // 'initial_provision' | 'rotation' | 'emergency_revocation'
  fromVersion: integer('from_version'),
  toVersion: integer('to_version'),
  actor: text('actor').notNull(),
  reason: text('reason').notNull(),
  kmsCryptoKeyVersionName: text('kms_crypto_key_version_name'),
});

export const qsAgentIdentities = pgTable('qs_agent_identities', {
  agentId: text('agent_id').primaryKey(),
  agentName: text('agent_name').notNull(),
  algorithm: text('algorithm').notNull(),
  standard: text('standard').notNull(),
  currentKeyId: text('current_key_id').notNull(),
  currentKeyVersion: integer('current_key_version').default(1).notNull(),
  publicKeyB64: text('public_key_b64').notNull(),
  publicKeyFingerprintSha384: text('public_key_fingerprint_sha384').notNull(),
  publicKeyBytes: integer('public_key_bytes').notNull(),
  status: text('status').notNull(), // 'active' | 'revoked'
  credentialTtlSeconds: integer('credential_ttl_seconds').notNull(),
  issuedAt: timestamp('issued_at').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  revocationReason: text('revocation_reason'),
  permissionsJson: text('permissions_json').default('[]').notNull(),
  messagesSigned: integer('messages_signed').default(0).notNull(),
  verificationsPassed: integer('verifications_passed').default(0).notNull(),
  verificationsFailed: integer('verifications_failed').default(0).notNull(),
  rotationHistoryJson: text('rotation_history_json').default('[]').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const qsAgentKeyHistory = pgTable('qs_agent_key_history', {
  keyId: text('key_id').primaryKey(),
  agentId: text('agent_id').notNull(),
  keyVersion: integer('key_version').notNull(),
  algorithm: text('algorithm').notNull(),
  publicKeyB64: text('public_key_b64').notNull(),
  publicKeyFingerprintSha384: text('public_key_fingerprint_sha384').notNull(),
  publicKeyBytes: integer('public_key_bytes').notNull(),
  status: text('status').notNull(), // 'active' | 'rotated' | 'revoked'
  issuedAt: timestamp('issued_at').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  actor: text('actor').notNull(),
});

export const qsReplayNonces = pgTable('qs_replay_nonces', {
  replayKey: text('replay_key').primaryKey(),
  scope: text('scope').notNull(), // 'agent_message' | 'kaggle_api'
  nonce: text('nonce').notNull(),
  agentId: text('agent_id'),
  requestId: text('request_id'),
  observedTimestamp: timestamp('observed_timestamp').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const qsRateLimits = pgTable('qs_rate_limits', {
  bucketKey: text('bucket_key').primaryKey(),
  principalId: text('principal_id').notNull(),
  operation: text('operation').notNull(),
  requestCount: integer('request_count').default(0).notNull(),
  windowStartMs: text('window_start_ms').notNull(),
  windowMs: integer('window_ms').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const qsAuditEvents = pgTable('qs_audit_events', {
  id: text('id').primaryKey(),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
  eventType: text('event_type').notNull(),
  severity: text('severity').notNull(),
  actor: text('actor').notNull(),
  target: text('target').notNull(),
  detail: text('detail').notNull(),
  verified: text('verified').notNull(), // 'true' | 'false'
});

// ============================================================================
// GOD-X Phase 2 — Authoritative Server-Backed Emergency Stop Policy Store
// Supports per-tenant ('user:<uid>') and admin-controlled ('global') kill switch.
// ============================================================================

export const godSecurityPolicies = pgTable(
  'god_security_policies',
  {
    scopeKey: text('scope_key').primaryKey(), // 'global' | 'user:<uid>'
    userId: text('user_id'),
    emergencyStop: boolean('emergency_stop').default(false).notNull(),
    reason: text('reason').default('').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [index('god_security_policies_user_id_idx').on(table.userId)]
);

// ============================================================================
// GOD-X Phase 2 — Durable Kaggle Staging & Deduplication Tables
// Survives restarts; PRIMARY KEY on run_id enforces atomic deduplication even
// after acknowledgment (status transitions 'staged' -> 'acknowledged').
// ============================================================================

export const kaggleStagedRuns = pgTable(
  'kaggle_staged_runs',
  {
    runId: text('run_id').primaryKey(),
    tenantScope: text('tenant_scope').default('global').notNull(),
    status: text('status').default('staged').notNull(), // 'staged' | 'acknowledged'
    experimentName: text('experiment_name').notNull(),
    notebookSlug: text('notebook_slug').notNull(),
    modelName: text('model_name').notNull(),
    framework: text('framework').notNull(),
    runStatus: text('run_status').notNull(),
    payloadJson: text('payload_json').notNull(),
    callerIp: text('caller_ip').notNull(),
    ingestedAt: timestamp('ingested_at').defaultNow().notNull(),
    acknowledgedAt: timestamp('acknowledged_at'),
    acknowledgedBy: text('acknowledged_by'),
  },
  (table) => [
    index('kaggle_staged_runs_status_tenant_idx').on(table.status, table.tenantScope),
    index('kaggle_staged_runs_ingested_at_idx').on(table.ingestedAt),
  ]
);

export const kaggleAuditEvents = pgTable(
  'kaggle_audit_events',
  {
    id: text('id').primaryKey(),
    tenantScope: text('tenant_scope').default('global').notNull(),
    event: text('event').notNull(),
    runId: text('run_id'),
    statusCode: integer('status_code').notNull(),
    callerIp: text('caller_ip').notNull(),
    detail: text('detail').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('kaggle_audit_events_tenant_created_idx').on(table.tenantScope, table.createdAt),
  ]
);

// ============================================================================
// GOD-X Phase 5 — Secure Digital Core Tables
// Centralized least-privilege permissions, single-use human approvals,
// generalized authorized device registry, controlled tool execution ledger,
// and append-only tamper-evident operational audit log.
// NEVER stores plaintext tokens, passwords, private keys, or raw secrets.
// ============================================================================

export const digitalCorePermissionGrants = pgTable(
  'dc_permission_grants',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    principalType: text('principal_type').notNull(), // 'agent' | 'integration' | 'device'
    principalId: text('principal_id').notNull(),
    permission: text('permission').notNull(),
    actionClass: text('action_class').notNull(), // 'read_only' | 'state_changing' | 'destructive' | 'sensitive'
    requiresHumanApproval: boolean('requires_human_approval').default(false).notNull(),
    constraintsJson: text('constraints_json').default('{}').notNull(),
    grantedBy: text('granted_by').notNull(),
    grantedAt: timestamp('granted_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    revokedAt: timestamp('revoked_at'),
    revokedBy: text('revoked_by'),
    revocationReason: text('revocation_reason'),
  },
  (table) => [
    index('dc_perm_grants_tenant_principal_idx').on(
      table.tenantId,
      table.principalType,
      table.principalId
    ),
    index('dc_perm_grants_permission_idx').on(table.permission),
  ]
);

export const digitalCoreHumanApprovals = pgTable(
  'dc_human_approvals',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    principalType: text('principal_type').notNull(), // 'agent' | 'integration' | 'device' | 'user'
    principalId: text('principal_id').notNull(),
    operation: text('operation').notNull(),
    resourceTarget: text('resource_target').notNull(),
    riskLevel: text('risk_level').notNull(), // 'medium' | 'high' | 'critical'
    rationale: text('rationale').notNull(),
    correlationId: text('correlation_id').notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired'
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    decisionNote: text('decision_note'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    decidedAt: timestamp('decided_at'),
    consumedAt: timestamp('consumed_at'),
  },
  (table) => [
    index('dc_human_approvals_tenant_status_idx').on(table.tenantId, table.status),
    index('dc_human_approvals_principal_op_idx').on(table.principalId, table.operation),
  ]
);

export const digitalCoreDeviceEnrollmentTokens = pgTable(
  'dc_device_enrollment_tokens',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    displayName: text('display_name').notNull(),
    deviceType: text('device_type').notNull(), // 'personal_computer' | 'mobile_device' | 'esp32' | 'raspberry_pi' | 'camera_sensor' | 'printer_3d' | 'robotics_hardware'
    capabilitiesJson: text('capabilities_json').default('[]').notNull(),
    permissionScopeJson: text('permission_scope_json').default('[]').notNull(),
    authMethod: text('auth_method').default('device_token_sha256').notNull(),
    credentialTtlHours: integer('credential_ttl_hours').default(720).notNull(),
    authorizedBy: text('authorized_by').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    usedByDeviceId: text('used_by_device_id'),
    revokedAt: timestamp('revoked_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('dc_dev_enroll_tokens_tenant_idx').on(table.tenantId),
  ]
);

export const digitalCoreDevices = pgTable(
  'dc_authorized_devices',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    displayName: text('display_name').notNull(),
    deviceType: text('device_type').notNull(),
    capabilitiesJson: text('capabilities_json').default('[]').notNull(),
    connectionStatus: text('connection_status').default('registered').notNull(), // 'registered' | 'online' | 'offline' | 'suspended' | 'revoked'
    registrationStatus: text('registration_status').default('active').notNull(), // 'pending_authorization' | 'active' | 'revoked' | 'removed'
    permissionScopeJson: text('permission_scope_json').default('[]').notNull(),
    authMethod: text('auth_method').default('device_token_sha256').notNull(), // 'device_token_sha256' | 'mtls_cert_sha256'
    credentialHash: text('credential_hash').notNull(),
    credentialPrefix: text('credential_prefix').notNull(),
    certificateRef: text('certificate_ref'),
    credentialExpiresAt: timestamp('credential_expires_at').notNull(),
    enrolledBy: text('enrolled_by').notNull(),
    enrolledAt: timestamp('enrolled_at').defaultNow().notNull(),
    revokedAt: timestamp('revoked_at'),
    revokedBy: text('revoked_by'),
    revocationReason: text('revocation_reason'),
    lastSeenAt: timestamp('last_seen_at'),
    metadataJson: text('metadata_json').default('{}').notNull(),
  },
  (table) => [
    index('dc_authorized_devices_tenant_idx').on(table.tenantId),
    index('dc_authorized_devices_status_idx').on(table.registrationStatus, table.connectionStatus),
  ]
);

export const digitalCoreToolExecutions = pgTable(
  'dc_tool_executions',
  {
    id: text('id').primaryKey(),
    correlationId: text('correlation_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    principalType: text('principal_type').notNull(),
    requestingAgentId: text('requesting_agent_id').notNull(),
    toolId: text('tool_id').notNull(),
    actionClass: text('action_class').notNull(),
    permissionRequired: text('permission_required').notNull(),
    permissionDecision: text('permission_decision').notNull(), // 'allow' | 'deny' | 'approval_required'
    decisionReason: text('decision_reason').notNull(),
    approvalId: text('approval_id'),
    inputSummaryJson: text('input_summary_json').default('{}').notNull(),
    status: text('status').notNull(), // 'succeeded' | 'denied' | 'timed_out' | 'failed' | 'blocked_emergency_stop'
    durationMs: integer('duration_ms').default(0).notNull(),
    resultSummary: text('result_summary').default('').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('dc_tool_exec_tenant_created_idx').on(table.tenantId, table.createdAt),
    index('dc_tool_exec_correlation_idx').on(table.correlationId),
  ]
);

export const digitalCoreAuditEvents = pgTable(
  'dc_audit_events',
  {
    id: text('id').primaryKey(),
    timestamp: timestamp('timestamp').defaultNow().notNull(),
    category: text('category').notNull(),
    eventType: text('event_type').notNull(),
    severity: text('severity').notNull(), // 'info' | 'warning' | 'critical'
    tenantId: text('tenant_id'),
    actor: text('actor').notNull(),
    actorType: text('actor_type').notNull(), // 'user' | 'admin' | 'agent' | 'device' | 'system' | 'anonymous'
    target: text('target').notNull(),
    correlationId: text('correlation_id'),
    outcome: text('outcome').notNull(), // 'allow' | 'deny' | 'error' | 'info'
    detail: text('detail').notNull(),
    prevHash: text('prev_hash').notNull(),
    entryHash: text('entry_hash').notNull(),
  },
  (table) => [
    index('dc_audit_events_tenant_ts_idx').on(table.tenantId, table.timestamp),
    index('dc_audit_events_category_ts_idx').on(table.category, table.timestamp),
    index('dc_audit_events_correlation_idx').on(table.correlationId),
  ]
);





// ============================================================================
// VisionLearn Milestone 1 — tenant-scoped media source registry.
// Ingestion is not started by registration; rights are recorded explicitly.
// ============================================================================
export const visionlearnMediaSources = pgTable(
  'visionlearn_media_sources',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .references(() => users.uid, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    sourceType: text('source_type').notNull(), // 'documentary' | 'educational_video' | 'movie' | 'youtube' | 'lecture' | 'document'
    sourceUri: text('source_uri'),
    publisher: text('publisher'),
    licence: text('licence').notNull(),
    ragAllowed: boolean('rag_allowed').default(false).notNull(),
    trainingAllowed: boolean('training_allowed').default(false).notNull(),
    status: text('status').default('registered').notNull(), // 'registered' | 'review_required' | 'revoked'
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('visionlearn_media_sources_user_created_idx').on(table.userId, table.createdAt),
    index('visionlearn_media_sources_user_status_idx').on(table.userId, table.status),
  ]
);
