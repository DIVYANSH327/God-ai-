import { recordDigitalCoreAudit } from './auditLedger.ts';
import type { DataClassification } from './types.ts';

export interface ExternalEgressEvaluationInput {
  tenantId: string;
  actor: string;
  destinationService: 'gemini_api' | 'nvd_cisa_public' | 'public_dns_ct' | 'external_webhook';
  classification: DataClassification;
  explicitUserAuthorization: boolean;
  externalServiceConfigured: boolean;
  correlationId?: string;
}

export interface ExternalEgressDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Enforces GOD-X Phase 5 Privacy & External Data Boundaries:
 * - `restricted_secret`: NEVER permitted for external transmission.
 * - `personal_device_private`: Blocked by default unless explicit owner authorization AND
 *   service configuration are both verified.
 * - All external services require active configuration before egress is permitted.
 */
export async function evaluateExternalEgressPolicy(
  input: ExternalEgressEvaluationInput
): Promise<ExternalEgressDecision> {
  if (input.classification === 'restricted_secret') {
    await recordDigitalCoreAudit({
      category: 'privacy',
      eventType: 'PRIVACY_EGRESS_BLOCKED',
      severity: 'critical',
      tenantId: input.tenantId,
      actor: input.actor,
      actorType: 'system',
      target: input.destinationService,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: `Blocked external transmission of restricted_secret payload to ${input.destinationService}.`,
    });
    return {
      allowed: false,
      reason: 'Restricted secrets and credentials are strictly prohibited from external transmission.',
    };
  }

  if (!input.externalServiceConfigured) {
    await recordDigitalCoreAudit({
      category: 'privacy',
      eventType: 'PRIVACY_EGRESS_BLOCKED',
      severity: 'warning',
      tenantId: input.tenantId,
      actor: input.actor,
      actorType: 'system',
      target: input.destinationService,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: `Blocked external egress to unconfigured service ${input.destinationService}.`,
    });
    return {
      allowed: false,
      reason: `External service "${input.destinationService}" is not configured for outbound transmission.`,
    };
  }

  if (
    (input.classification === 'personal_device_private' ||
      input.classification === 'workspace_general') &&
    !input.explicitUserAuthorization
  ) {
    await recordDigitalCoreAudit({
      category: 'privacy',
      eventType: 'PRIVACY_EGRESS_BLOCKED',
      severity: 'warning',
      tenantId: input.tenantId,
      actor: input.actor,
      actorType: 'system',
      target: input.destinationService,
      correlationId: input.correlationId ?? null,
      outcome: 'deny',
      detail: `Blocked external transmission of ${input.classification} data to ${input.destinationService} without explicit owner authorization.`,
    });
    return {
      allowed: false,
      reason: `Explicit owner authorization is required before transmitting ${input.classification} data to ${input.destinationService}.`,
    };
  }

  return {
    allowed: true,
    reason: `Authorized external egress (${input.classification}) to configured service ${input.destinationService}.`,
  };
}

export function getPrivacyAndDataBoundaryPolicy() {
  return {
    policyVersion: '5.0.0',
    storageBoundaries: {
      localBrowser: {
        description:
          'Transient UI preferences, preview-workspace local tour state, and ephemeral React session state. Never stores private API keys, server secrets, or raw credentials.',
        retention: 'Cleared on logout or browser storage clear.',
      },
      cloudFirestore: {
        description:
          'User-owned workspace documents across 22 entities (profiles, split PrivateAccount PII, conversations, messages, tasks, immutable user audit logs, knowledge graph, agent configs/missions/approvals, connector metadata).',
        isolation: 'Strict UID isolation enforced by firestore.rules; zero cross-tenant admin PII backdoor.',
        retention: 'Retained until user deletion or explicit account purge; immutable audit collections cannot be modified by clients.',
      },
      cloudSqlPostgres: {
        description:
          'Server-authoritative operational and security governance tables: Sentinel hosts/incidents/tokens, Quantum Shield public key metadata/nonces/rate windows, server-backed Emergency Stop policy, Kaggle deduplication, Phase 5 permission grants, human approvals, authorized device registry, tool execution logs, and hash-chained operational audit ledger.',
        isolation: 'Tenant-scoped queries by verified Firebase UID; credential/token fields store SHA-256 hashes only.',
        retention:
          'Active operational state retained while enrolled/active; expired nonces/rate buckets pruned; audit and tool execution records retained for security accountability and reviewed on tenant offboarding.',
      },
    },
    externalAiAndThirdPartyServices: [
      {
        service: 'Google Gemini API (Server-side @google/genai)',
        dataSent: 'User-submitted chat prompts, voice transcripts/audio, VisionBench PNGs + questions (zero metadata leakage), and authorized research/agent briefs.',
        authorizationRequired: 'Verified Firebase user session + server GEMINI_API_KEY + Emergency Stop not engaged.',
        excludedData: 'Never sends PrivateAccount PII, Firebase Auth tokens, PostgreSQL credentials, KMS keys, or unapproved personal device data.',
      },
      {
        service: 'Public NVD CVE 2.0, CISA KEV, DNS-over-HTTPS, Certificate Transparency (GRI/GIN)',
        dataSent: 'Public CVE keywords, explicitly submitted public hostnames/URLs (SSRF-hardened against private/internal IPs).',
        authorizationRequired: 'Verified Firebase user session + explicit scope authorization for recon workflows.',
        excludedData: 'No private user records or internal network addresses.',
      },
      {
        service: 'Optional Read-Only GCP Cloud Asset API (Autonomous Discovery)',
        dataSent: 'Operator-supplied project scope query only when operator explicitly provides GCP_CLOUD_ASSET_ACCESS_TOKEN.',
        authorizationRequired: 'Verified Firebase user session + explicit server environment token.',
        excludedData: 'Disabled by default when token is unset.',
      },
    ],
    personalDeviceDataPolicy: {
      automaticAccessPermitted: false,
      hardwareActuationPermittedInPhase5: false,
      requirements: [
        'Explicit owner-issued, time-bounded, single-use enrollment token redeemed atomically.',
        'Least-privilege device permission scope (default empty; only metadata/heartbeat/telemetry scopes permitted in Phase 5).',
        'No automatic access to personal files, cameras, microphones, or local networks.',
        'Immediate credential and permission invalidation upon device revocation or removal.',
      ],
    },
    retentionAndDeletionPolicy: {
      userWorkspaceDeletion: 'Users can delete mutable workspace records (conversations, tasks, custom agents) within Firestore rules; immutable security audit logs are preserved against client tampering.',
      deviceOffboarding: 'Revoking or removing a device immediately invalidates its credential hash, revokes associated dc_permission_grants, and records an immutable DEVICE_REVOKED / DEVICE_REMOVED audit entry.',
      externalTransmissionOptIn: 'Private or personal-device data is blocked from external AI transmission unless explicit owner authorization and service configuration are both present.',
    },
  };
}
