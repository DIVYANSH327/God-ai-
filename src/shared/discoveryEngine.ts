export const DISCOVERY_VERSION = '0.7.0';

export type DiscoveryAssetCategory =
  | 'server'
  | 'endpoint'
  | 'database'
  | 'web_server'
  | 'cloud_workload'
  | 'network_device';

export type AssetLifecycleState =
  | 'DISCOVERED'
  | 'RESEARCHING'
  | 'OWNERSHIP_UNVERIFIED'
  | 'AUTHORIZATION_REQUIRED'
  | 'ELIGIBLE_FOR_ENROLLMENT'
  | 'ENROLLMENT_PENDING'
  | 'ENROLLED'
  | 'MONITORING'
  | 'OFFLINE'
  | 'REVOKED';

export const ASSET_LIFECYCLE_STATES: readonly AssetLifecycleState[] = [
  'DISCOVERED',
  'RESEARCHING',
  'OWNERSHIP_UNVERIFIED',
  'AUTHORIZATION_REQUIRED',
  'ELIGIBLE_FOR_ENROLLMENT',
  'ENROLLMENT_PENDING',
  'ENROLLED',
  'MONITORING',
  'OFFLINE',
  'REVOKED',
];

export type DiscoverySourceType =
  | 'public_dns_ct'
  | 'public_http_fingerprint'
  | 'authorized_gcp_connector'
  | 'authorized_private_connector';

export interface DiscoveryHistoryEntry {
  timestamp: string;
  source: DiscoverySourceType;
  state: AssetLifecycleState;
  note: string;
}

export interface DiscoveredAssetRecord {
  id: string;
  userId: string;
  hostname: string;
  domain: string;
  category: DiscoveryAssetCategory;
  lifecycleState: AssetLifecycleState;
  publicDnsRecords: string[];
  observedTechnologies: string[];
  source: DiscoverySourceType;
  sourceProvenance: string;
  confidenceScore: number;
  confidenceExplanation: string;
  ownershipVerified: boolean;
  deploymentAuthorized: boolean;
  enrolledAgentId: string;
  heartbeatVerified: boolean;
  relationships: string[];
  riskNotes: string[];
  firstDiscoveredAt: string;
  lastSeenAt: string;
  history: DiscoveryHistoryEntry[];
}

export interface DiscoveryRunRecord {
  id: string;
  userId: string;
  scopeTarget: string;
  scopeType: 'public_domain' | 'gcp_project' | 'private_connector';
  status: 'completed' | 'authorization_required' | 'failed';
  assetsDiscovered: number;
  assetsDeduplicated: number;
  summary: string;
  startedAt: string;
  completedAt: string;
}

export interface DiscoveryPrioritizationPlan {
  prioritizedTasks: Array<{
    assetHostname: string;
    priority: 'high' | 'medium' | 'low';
    recommendedAction: string;
    evidenceBasis: string;
    confidenceScore: number;
  }>;
  inferredRelationships: Array<{
    fromHostname: string;
    toHostname: string;
    relation: string;
    evidence: string;
  }>;
  securityRisks: Array<{
    hostname: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    finding: string;
    evidence: string;
  }>;
  recommendedCadence: string;
  summary: string;
}

export function classifyDiscoveredAsset(input: {
  hostname: string;
  dnsRecords?: string[];
  technologies?: string[];
  source: DiscoverySourceType;
}): {
  category: DiscoveryAssetCategory;
  confidenceScore: number;
  confidenceExplanation: string;
} {
  const host = input.hostname.toLowerCase();
  const techs = (input.technologies || []).map((t) => t.toLowerCase()).join(' ');
  const dnsText = (input.dnsRecords || []).map((r) => r.toLowerCase()).join(' ');

  if (
    /\b(db|postgres|mysql|mongo|redis|sql|rds|spanner|firestore|elastic)\b/.test(host) ||
    /\b(postgres|mysql|redis|mongodb|mariadb)\b/.test(techs)
  ) {
    return {
      category: 'database',
      confidenceScore: 84,
      confidenceExplanation: `Hostname/fingerprint indicators match database infrastructure (${input.source}).`,
    };
  }

  if (
    input.source === 'authorized_gcp_connector' ||
    /\b(gke|k8s|cluster|run\.app|cloudfunctions|lambda|ecs|aks|compute|workload|container)\b/.test(host) ||
    /\b(kubernetes|cloud run|gke|docker|envoy)\b/.test(techs)
  ) {
    return {
      category: 'cloud_workload',
      confidenceScore: 88,
      confidenceExplanation: `Cloud workload patterns matched from ${input.source}.`,
    };
  }

  if (
    /\b(vpn|gw|gateway|fw|firewall|router|switch|edge|dns|ns\d|mx\d|cdn|lb|proxy)\b/.test(host) ||
    /\b(cloudflare|fastly|akamai|cloudfront)\b/.test(techs) ||
    dnsText.includes('ns:')
  ) {
    return {
      category: 'network_device',
      confidenceScore: 80,
      confidenceExplanation: `Network edge/DNS/gateway pattern matched via public DNS and headers.`,
    };
  }

  if (
    /\b(www|web|app|portal|docs|blog|shop|status|api)\b/.test(host) ||
    /\b(nginx|apache|caddy|next\.js|react|vite|iis|express|http)\b/.test(techs)
  ) {
    return {
      category: 'web_server',
      confidenceScore: 86,
      confidenceExplanation: `Web service or HTTP application stack observed from public endpoints.`,
    };
  }

  if (/\b(workstation|laptop|desktop|client|endpoint|macbook|win11)\b/.test(host)) {
    return {
      category: 'endpoint',
      confidenceScore: 78,
      confidenceExplanation: `Endpoint naming pattern observed within authorized scope.`,
    };
  }

  return {
    category: 'server',
    confidenceScore: 72,
    confidenceExplanation: `General host record discovered via ${input.source}; further public fingerprinting recommended.`,
  };
}

export function canTransitionLifecycleState(params: {
  from: AssetLifecycleState;
  to: AssetLifecycleState;
  ownershipVerified: boolean;
  deploymentAuthorized: boolean;
  enrolledAgentId?: string;
  heartbeatVerified?: boolean;
}): { allowed: boolean; reason?: string } {
  const { from, to, ownershipVerified, deploymentAuthorized, enrolledAgentId, heartbeatVerified } = params;

  if (from === to) {
    return { allowed: true };
  }

  if (to === 'REVOKED') {
    return { allowed: true };
  }

  if (from === 'REVOKED' && to !== 'DISCOVERED' && to !== 'OWNERSHIP_UNVERIFIED') {
    return {
      allowed: false,
      reason: 'Revoked assets must be re-discovered and re-verified before enrollment.',
    };
  }

  if (to === 'ELIGIBLE_FOR_ENROLLMENT' || to === 'ENROLLMENT_PENDING') {
    if (!ownershipVerified) {
      return {
        allowed: false,
        reason: 'Ownership must be explicitly verified before marking an asset eligible for Sentinel enrollment.',
      };
    }
    if (!deploymentAuthorized) {
      return {
        allowed: false,
        reason: 'Prior deployment authorization is required before Sentinel auto-enrollment.',
      };
    }
  }

  if (to === 'ENROLLED' || to === 'MONITORING') {
    if (!ownershipVerified || !deploymentAuthorized) {
      return {
        allowed: false,
        reason: 'Cannot mark asset as enrolled without verified ownership and deployment authorization.',
      };
    }
    if (!enrolledAgentId || !heartbeatVerified) {
      return {
        allowed: false,
        reason:
          'Asset cannot transition to ENROLLED or MONITORING until cryptographic Sentinel enrollment AND a verified heartbeat succeed.',
      };
    }
  }

  return { allowed: true };
}

export function deduplicateDiscoveredAssets(
  existingAssets: readonly DiscoveredAssetRecord[],
  incomingAssets: readonly DiscoveredAssetRecord[]
): {
  merged: DiscoveredAssetRecord[];
  addedCount: number;
  deduplicatedCount: number;
} {
  const byKey = new Map<string, DiscoveredAssetRecord>();
  for (const asset of existingAssets) {
    byKey.set(asset.hostname.toLowerCase(), asset);
  }

  let addedCount = 0;
  let deduplicatedCount = 0;

  for (const inc of incomingAssets) {
    const key = inc.hostname.toLowerCase();
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, inc);
      addedCount += 1;
    } else {
      deduplicatedCount += 1;
      const dnsSet = Array.from(new Set([...prev.publicDnsRecords, ...inc.publicDnsRecords])).slice(0, 12);
      const techSet = Array.from(
        new Set([...prev.observedTechnologies, ...inc.observedTechnologies])
      ).slice(0, 12);
      const relSet = Array.from(new Set([...prev.relationships, ...inc.relationships])).slice(0, 12);
      const combinedHistory = [...prev.history, ...inc.history].slice(-12);

      byKey.set(key, {
        ...prev,
        publicDnsRecords: dnsSet,
        observedTechnologies: techSet,
        relationships: relSet,
        confidenceScore: Math.max(prev.confidenceScore, inc.confidenceScore),
        lastSeenAt: inc.lastSeenAt,
        history: combinedHistory,
      });
    }
  }

  return {
    merged: Array.from(byKey.values()).sort(
      (a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime()
    ),
    addedCount,
    deduplicatedCount,
  };
}
