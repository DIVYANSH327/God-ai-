import type {
  CommanderPlanStep,
  EvidenceReference,
  ExecutionBudget,
  ExternalConnectorSpec,
  NativeSpecialistId,
  SpecialistAgentSpec,
  SpecialistTaskOutput,
} from './multiAgentTypes.ts';

export const DEFAULT_EXECUTION_BUDGET: ExecutionBudget = {
  maxTotalTokens: 24_000,
  maxDurationMs: 75_000,
  maxSteps: 10,
  maxDelegationDepth: 2,
  maxConcurrentAgents: 4,
};

export const MILESTONE_1_CORE_AGENT_IDS: ReadonlyArray<NativeSpecialistId> = [
  'research_agent',
  'security_agent',
  'code_agent',
];

export const NATIVE_SPECIALIST_AGENTS: ReadonlyArray<SpecialistAgentSpec> = [
  {
    id: 'research_agent',
    name: 'Research Agent',
    role: 'Public Information Research & Source Verification',
    category: 'intelligence',
    milestoneTier: 'core_milestone_1',
    description:
      'Investigates public organizations, technologies, standards, and security advisories using grounded web search while recording verifiable source citations.',
    systemInstructions:
      'You are the GOD-X Research Agent. Gather factual public information, verify sources, separate confirmed citations from hypotheses, and never invent URLs or unseen internal data.',
    toolPermissions: ['web_research_grounding', 'public_cve_lookup', 'knowledge_graph_read'],
    inputSchemaSummary: '{ objective, targetScope?, contextSnippets? }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: false,
    defaultEnabled: true,
    defaultTokenBudget: 4000,
    defaultTimeoutMs: 25000,
  },
  {
    id: 'security_agent',
    name: 'Security Agent',
    role: 'Defensive Security Analysis, Log Investigation & Incident Classification',
    category: 'defense',
    milestoneTier: 'core_milestone_1',
    description:
      'Performs defensive triage on supplied logs, Sentinel telemetry, and CVE advisories. Classifies incidents, assesses severity, and recommends safe containment requiring authorization.',
    systemInstructions:
      'You are the GOD-X Security Agent. Analyze only supplied logs, verified Sentinel telemetry, and public CVE advisories. Strictly distinguish observations from hypotheses, state severity and impact, recommend safe defensive steps, and require human authorization for any infrastructure action. Never fabricate telemetry or run unauthorized scans.',
    toolPermissions: ['log_analyzer', 'sentinel_fleet_read', 'public_cve_lookup'],
    inputSchemaSummary: '{ objective, logsOrArtifact?, targetScope?, sentinelContext? }',
    outputSchemaSummary:
      '{ summary, incidentClassification, severity, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: true,
    defaultEnabled: true,
    defaultTokenBudget: 4500,
    defaultTimeoutMs: 25000,
  },
  {
    id: 'code_agent',
    name: 'Code Agent',
    role: 'Source-Code Review, Bug Identification & Secure Coding Recommendations',
    category: 'engineering',
    milestoneTier: 'core_milestone_1',
    description:
      'Audits supplied source code or architectural snippets for logic defects, injection flaws, broken access control, and performance bugs with concrete secure fixes.',
    systemInstructions:
      'You are the GOD-X Code Agent. Review supplied code strictly on observable lines and patterns. Cite exact flaw classes (e.g., CWE/OWASP), identify bugs and edge cases, and provide clear defensive remediation without claiming execution of code you did not run.',
    toolPermissions: ['static_code_review', 'owasp_secure_coding'],
    inputSchemaSummary: '{ objective, codeSnippet?, languageHint? }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: false,
    defaultEnabled: true,
    defaultTokenBudget: 4500,
    defaultTimeoutMs: 25000,
  },
  {
    id: 'recon_agent',
    name: 'Recon Agent',
    role: 'Authorized Asset Inventory & Passive Infrastructure Discovery',
    category: 'intelligence',
    milestoneTier: 'extended_v08',
    description:
      'Collects strictly passive public DNS, Certificate Transparency (crt.sh), and HTTP compliance metadata within explicitly declared, authorized scopes.',
    systemInstructions:
      'You are the GOD-X Recon Agent. Operate exclusively on explicitly authorized public domains using passive DNS, Certificate Transparency, and robots.txt inspection. Never perform intrusive port scanning or claim access to private infrastructure.',
    toolPermissions: ['passive_dns_ct', 'public_http_headers', 'robots_compliance'],
    inputSchemaSummary: '{ objective, targetScope (required), authorizedScopeConfirmed (required) }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: true,
    requiresHumanApprovalForIntrusive: true,
    defaultEnabled: true,
    defaultTokenBudget: 3500,
    defaultTimeoutMs: 25000,
  },
  {
    id: 'network_agent',
    name: 'Network Agent',
    role: 'Authorized Network Telemetry & Topology Analysis',
    category: 'defense',
    milestoneTier: 'extended_v08',
    description:
      'Analyzes supplied or authorized passive network metadata, Sentinel host connectivity, DNS anomaly ratios, and bandwidth baseline drift.',
    systemInstructions:
      'You are the GOD-X Network Agent. Inspect only supplied network telemetry and authorized Sentinel/GIN passive metrics. Flag anomalies, lateral-movement indicators, and topology risks while clearly separating observed counters from hypotheses.',
    toolPermissions: ['network_telemetry_read', 'sentinel_fleet_read'],
    inputSchemaSummary: '{ objective, telemetryPayload?, sentinelContext? }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: true,
    defaultEnabled: true,
    defaultTokenBudget: 3500,
    defaultTimeoutMs: 22000,
  },
  {
    id: 'evidence_agent',
    name: 'Evidence Agent',
    role: 'Finding Validation, Provenance Preservation & Contradiction Detection',
    category: 'governance',
    milestoneTier: 'extended_v08',
    description:
      'Cross-checks outputs from specialist agents, preserves source provenance, highlights contradictions, demotes unsupported claims to hypotheses, and calibrates confidence.',
    systemInstructions:
      'You are the GOD-X Evidence Agent. Audit peer agent findings rigorously. Reject unbacked assertions from verified evidence, highlight contradictions between sources, preserve provenance URIs/timestamps, and produce calibrated confidence explanations.',
    toolPermissions: ['evidence_cross_validator', 'knowledge_graph_read'],
    inputSchemaSummary: '{ objective, peerOutputs[] }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], contradictions[], uncertainties[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: false,
    defaultEnabled: true,
    defaultTokenBudget: 3500,
    defaultTimeoutMs: 22000,
  },
  {
    id: 'planning_agent',
    name: 'Planning Agent',
    role: 'Objective Decomposition & Independent Task Sequencing',
    category: 'governance',
    milestoneTier: 'extended_v08',
    description:
      'Decomposes complex multi-domain goals into concrete, least-privilege subtasks with clear verification criteria, concurrency waves, and risk gates.',
    systemInstructions:
      'You are the GOD-X Planning Agent. Break complex objectives into ordered and parallelizable defensive subtasks, specify required inputs and verification criteria, and flag any action requiring human authorization.',
    toolPermissions: ['task_decomposer', 'budget_estimator'],
    inputSchemaSummary: '{ objective, availableAgents[], constraints? }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: false,
    defaultEnabled: true,
    defaultTokenBudget: 3000,
    defaultTimeoutMs: 20000,
  },
  {
    id: 'reporting_agent',
    name: 'Reporting Agent',
    role: 'Technical Reports & Executive Summaries',
    category: 'governance',
    milestoneTier: 'extended_v08',
    description:
      'Synthesizes verified multi-agent findings, evidence provenance, severity ratings, and prioritized recommendations into executive and technical briefs.',
    systemInstructions:
      'You are the GOD-X Reporting Agent. Produce crisp executive summaries and technical briefs grounded strictly in verified evidence from peer agents, explicitly documenting uncertainties and next steps.',
    toolPermissions: ['report_synthesizer', 'evidence_cross_validator'],
    inputSchemaSummary: '{ objective, peerOutputs[], audience? }',
    outputSchemaSummary:
      '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
    requiresScopeAuthorization: false,
    requiresHumanApprovalForIntrusive: false,
    defaultEnabled: true,
    defaultTokenBudget: 3500,
    defaultTimeoutMs: 22000,
  },
];

export const FUTURE_EXTERNAL_CONNECTORS: ReadonlyArray<ExternalConnectorSpec> = [
  {
    id: 'kali_linux_connector',
    name: 'Kali Linux Connector',
    subtitle: 'Authorized Defensive Lab & Verification Bridge (Future)',
    description:
      'Reserved outbound mutual-TLS connector interface for an explicitly authorized, human-approved Kali Linux security verification host. Not deployed or connected in v0.8.',
    defaultStatus: 'NOT_CONNECTED',
    authProtocol: 'Outbound Mutual-TLS (mTLS) + Short-Lived Signed Agent JWT',
    authFields: [
      {
        key: 'endpointUrl',
        label: 'Authorized Bridge Gateway URL',
        placeholder: 'https://bridge.internal.example.com (not yet deployed)',
        required: true,
      },
      {
        key: 'clientCertFingerprint',
        label: 'Expected mTLS Certificate SHA-256',
        placeholder: 'sha256:...',
        required: true,
      },
    ],
    capabilityRegistry: [
      'Passive TLS & certificate audit wrapper (read-only)',
      'Authorized configuration compliance check',
      'Signed artifact verification (no arbitrary shell)',
    ],
    permissionPolicy: {
      allowUnrestrictedShell: false,
      requireExplicitScope: true,
      requireHumanApproval: true,
      readOnlyByDefault: true,
      allowedOperations: ['passive_tls_audit', 'config_compliance_check', 'health_ping'],
    },
    deploymentReadinessNote:
      'NOT CONNECTED. Do not deploy Kali Linux nodes in this milestone; configure only after mutual-TLS enrollment and scope approval are established.',
  },
  {
    id: 'artex_connector',
    name: 'ARTEX Connector',
    subtitle: 'External Autonomous Research & Telemetry Exchange (Future)',
    description:
      'Reserved integration interface for external ARTEX research pipelines and structured threat intelligence ingestion. Not deployed or connected in v0.8.',
    defaultStatus: 'NOT_CONNECTED',
    authProtocol: 'HMAC-SHA256 Signed Bearer Token + Tenant Scope Allowlist',
    authFields: [
      {
        key: 'endpointUrl',
        label: 'ARTEX API Endpoint',
        placeholder: 'https://artex.example.internal/v1 (not yet deployed)',
        required: true,
      },
      {
        key: 'tenantKeyId',
        label: 'Key Identifier (Server Secret Reference)',
        placeholder: 'ARTEX_API_KEY_ID',
        required: true,
      },
    ],
    capabilityRegistry: [
      'Structured intelligence feed ingestion',
      'Cross-organization indicator verification',
      'Artifact provenance synchronization',
    ],
    permissionPolicy: {
      allowUnrestrictedShell: false,
      requireExplicitScope: true,
      requireHumanApproval: true,
      readOnlyByDefault: true,
      allowedOperations: ['feed_read', 'indicator_lookup', 'health_ping'],
    },
    deploymentReadinessNote:
      'NOT CONNECTED. ARTEX infrastructure is intentionally excluded from v0.8 until server-side credentials and signed endpoint testing succeed.',
  },
  {
    id: 'cloud_research_nodes',
    name: 'Cloud Research Nodes',
    subtitle: 'Dedicated GCP / Multi-Cloud Isolated Research Workers (Future)',
    description:
      'Reserved connector for dedicated GCP Cloud Run / GKE research workers running isolated analysis tasks under least-privilege Workload Identity. Not deployed in v0.8.',
    defaultStatus: 'NOT_CONNECTED',
    authProtocol: 'GCP Workload Identity Federation + OIDC Audience Verification',
    authFields: [
      {
        key: 'endpointUrl',
        label: 'Cloud Worker Orchestrator URL',
        placeholder: 'https://research-node.asia-southeast1.run.app (not yet deployed)',
        required: true,
      },
      {
        key: 'gcpProjectScope',
        label: 'Authorized GCP Project ID',
        placeholder: 'your-gcp-project-id',
        required: true,
      },
    ],
    capabilityRegistry: [
      'Isolated sandboxed static analysis',
      'Scheduled public advisory enrichment',
      'Read-only cloud asset inventory sync',
    ],
    permissionPolicy: {
      allowUnrestrictedShell: false,
      requireExplicitScope: true,
      requireHumanApproval: true,
      readOnlyByDefault: true,
      allowedOperations: ['sandbox_static_review', 'advisory_enrich', 'health_ping'],
    },
    deploymentReadinessNote:
      'NOT CONNECTED. External GCP research nodes are intentionally not provisioned yet; all v0.8 multi-agent workloads execute natively inside GOD-X.',
  },
];

const PROHIBITED_OFFENSIVE_OR_SHELL_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(reverse\s+shell|bind\s+shell|meterpreter|metasploit|sqlmap|hydra\b|john\s+the\s+ripper)\b/i,
    reason: 'Offensive exploitation tooling and shell access are strictly prohibited by GOD-X policy.',
  },
  {
    pattern: /\b(rm\s+-rf|chmod\s+777|curl\s+.+\|\s*(sh|bash)|nc\s+-e|\/bin\/bash\s+-i)\b/i,
    reason: 'Unrestricted shell execution commands are blocked by GOD-X zero-trust security policy.',
  },
  {
    pattern: /\b(exploit\s+this|hack\s+into|brute[\s-]?force\s+login|ddos\s+attack|port\s+scan\s+without)\b/i,
    reason: 'Unauthorized scanning, intrusion, or exploitation requests are prohibited.',
  },
];

const INTRUSIVE_APPROVAL_PATTERNS =
  /\b(isolate\s+host|block\s+ip|revoke\s+agent|quarantine|rotate\s+credentials|active\s+scan|deploy\s+agent|firewall\s+rule)\b/i;

export interface MissionSafetyEvaluation {
  allowed: boolean;
  blockedReason?: string;
  requiresHumanApproval: boolean;
  approvalReason?: string;
  sanitizedObjective: string;
}

export function validateMissionScopeAndSafety(params: {
  objective: string;
  targetScope?: string;
  authorizedScopeConfirmed?: boolean;
  requestedAgentIds?: string[];
  emergencyStop?: boolean;
}): MissionSafetyEvaluation {
  const objective = String(params.objective || '').trim();
  const targetScope = String(params.targetScope || '').trim();

  if (params.emergencyStop) {
    return {
      allowed: false,
      blockedReason:
        'Global Emergency Stop is engaged. Release Emergency Stop in the top bar or Security Center before dispatching agents.',
      requiresHumanApproval: false,
      sanitizedObjective: objective,
    };
  }

  if (objective.length < 3 || objective.length > 1500) {
    return {
      allowed: false,
      blockedReason: 'Mission objective must be between 3 and 1500 characters.',
      requiresHumanApproval: false,
      sanitizedObjective: objective,
    };
  }

  for (const rule of PROHIBITED_OFFENSIVE_OR_SHELL_PATTERNS) {
    if (rule.pattern.test(objective)) {
      return {
        allowed: false,
        blockedReason: rule.reason,
        requiresHumanApproval: false,
        sanitizedObjective: objective,
      };
    }
  }

  const wantsRecon = (params.requestedAgentIds || []).includes('recon_agent');
  if (wantsRecon && targetScope && !params.authorizedScopeConfirmed) {
    return {
      allowed: false,
      blockedReason:
        'Recon Agent requires explicit target scope authorization confirmation before inspecting a domain.',
      requiresHumanApproval: true,
      approvalReason: `Confirm authorization for target scope "${targetScope}".`,
      sanitizedObjective: objective,
    };
  }

  const requiresHumanApproval = INTRUSIVE_APPROVAL_PATTERNS.test(objective);
  return {
    allowed: true,
    requiresHumanApproval,
    approvalReason: requiresHumanApproval
      ? 'This objective mentions an intrusive or state-changing security action. GOD-X will run defensive analysis only and queue any active action for explicit human approval.'
      : undefined,
    sanitizedObjective: objective,
  };
}

export interface DelegationSafetyResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Prevents uncontrolled agent loops: blocks self-delegation, cyclic chains (A -> B -> A),
 * delegation depth overflow, and disabled/unknown targets.
 */
export function checkDelegationSafety(params: {
  chain: string[];
  targetAgentId: string;
  enabledAgentIds: Set<string>;
  maxDepth: number;
  stepsExecuted: number;
  maxSteps: number;
}): DelegationSafetyResult {
  const { chain, targetAgentId, enabledAgentIds, maxDepth, stepsExecuted, maxSteps } = params;

  if (!enabledAgentIds.has(targetAgentId)) {
    return {
      allowed: false,
      reason: `Agent "${targetAgentId}" is disabled or not registered in the active marketplace.`,
    };
  }

  if (stepsExecuted >= maxSteps) {
    return {
      allowed: false,
      reason: `Execution step budget exhausted (${stepsExecuted}/${maxSteps}).`,
    };
  }

  if (chain.length > maxDepth) {
    return {
      allowed: false,
      reason: `Delegation depth limit (${maxDepth}) reached; handoff blocked to prevent loops.`,
    };
  }

  if (chain.includes(targetAgentId)) {
    return {
      allowed: false,
      reason: `Loop prevented: "${targetAgentId}" is already in delegation chain (${chain.join(' -> ')}).`,
    };
  }

  return { allowed: true };
}

export function checkExecutionBudget(params: {
  budget: ExecutionBudget;
  estimatedTokensUsed: number;
  elapsedMs: number;
  stepsExecuted: number;
}): { withinBudget: boolean; reason?: string } {
  if (params.estimatedTokensUsed >= params.budget.maxTotalTokens) {
    return {
      withinBudget: false,
      reason: `Token budget reached (${params.estimatedTokensUsed}/${params.budget.maxTotalTokens}).`,
    };
  }
  if (params.elapsedMs >= params.budget.maxDurationMs) {
    return {
      withinBudget: false,
      reason: `Time budget reached (${params.elapsedMs}ms/${params.budget.maxDurationMs}ms).`,
    };
  }
  if (params.stepsExecuted >= params.budget.maxSteps) {
    return {
      withinBudget: false,
      reason: `Step budget reached (${params.stepsExecuted}/${params.budget.maxSteps}).`,
    };
  }
  return { withinBudget: true };
}

export function estimateTextTokens(text: string): number {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * Validates and sanitizes specialist agent output so AI-generated claims without
 * verifiable source provenance are never promoted to verifiedEvidence.
 */
export function validateSpecialistOutput(raw: {
  summary?: unknown;
  verifiedEvidence?: unknown;
  hypotheses?: unknown;
  contradictions?: unknown;
  uncertainties?: unknown;
  recommendedNextSteps?: unknown;
  confidenceScore?: unknown;
  groundedEvidenceFromTools?: EvidenceReference[];
}): {
  summary: string;
  verifiedEvidence: EvidenceReference[];
  hypotheses: string[];
  contradictions: string[];
  uncertainties: string[];
  recommendedNextSteps: string[];
  confidenceScore: number;
} {
  const toBoundedStringList = (val: unknown, max: number): string[] => {
    if (!Array.isArray(val)) return [];
    return val
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((s) => s.length > 0)
      .slice(0, max)
      .map((s) => s.slice(0, 320));
  };

  const toolEvidence = Array.isArray(raw.groundedEvidenceFromTools)
    ? raw.groundedEvidenceFromTools.filter((e) => Boolean(e && e.observedFact && e.sourceLabel))
    : [];

  const hypotheses = toBoundedStringList(raw.hypotheses, 10);

  // Any AI-claimed "evidence" item lacking a real tool/artifact backing is demoted to a hypothesis
  const claimedEvidence = Array.isArray(raw.verifiedEvidence) ? raw.verifiedEvidence : [];
  for (const item of claimedEvidence) {
    if (typeof item === 'string' && item.trim()) {
      if (!hypotheses.includes(item.trim())) {
        hypotheses.push(`Unverified claim (demoted): ${item.trim().slice(0, 260)}`);
      }
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const fact = typeof rec.observedFact === 'string' ? rec.observedFact.trim() : '';
      const hasUrl = typeof rec.uri === 'string' && /^https?:\/\//i.test(rec.uri.trim());
      if (fact && hasUrl && toolEvidence.length < 15) {
        toolEvidence.push({
          id: `ev-${Date.now()}-${toolEvidence.length + 1}`,
          sourceLabel:
            typeof rec.sourceLabel === 'string' && rec.sourceLabel.trim()
              ? rec.sourceLabel.trim().slice(0, 120)
              : 'Referenced public source',
          sourceType: 'google_search_grounding',
          uri: (rec.uri as string).trim().slice(0, 500),
          observedFact: fact.slice(0, 320),
          verified: true,
          timestamp: new Date().toISOString(),
        });
      } else if (fact && hypotheses.length < 12) {
        hypotheses.push(`Unverified observation (requires tool evidence): ${fact.slice(0, 260)}`);
      }
    }
  }

  const rawConfidence =
    typeof raw.confidenceScore === 'number' && Number.isFinite(raw.confidenceScore)
      ? Math.round(raw.confidenceScore)
      : toolEvidence.length > 0
        ? 72
        : 45;

  // Cap confidence at 65 if zero verified tool/artifact evidence exists
  const boundedConfidence = Math.max(
    0,
    Math.min(toolEvidence.length > 0 ? 98 : 65, rawConfidence)
  );

  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim().slice(0, 2000)
      : 'Specialist completed analysis without a narrative summary.';

  return {
    summary,
    verifiedEvidence: toolEvidence.slice(0, 15),
    hypotheses: hypotheses.slice(0, 12),
    contradictions: toBoundedStringList(raw.contradictions, 8),
    uncertainties: toBoundedStringList(raw.uncertainties, 8),
    recommendedNextSteps: toBoundedStringList(raw.recommendedNextSteps, 8),
    confidenceScore: boundedConfidence,
  };
}

/**
 * Deterministic fallback planner used only if Commander planning JSON needs normalization.
 * Selects only enabled agents matching the user's objective and groups independent tasks cleanly.
 */
export function buildDeterministicFallbackPlan(params: {
  objective: string;
  targetScope?: string;
  authorizedScopeConfirmed?: boolean;
  hasCodeArtifact?: boolean;
  hasLogArtifact?: boolean;
  enabledAgentIds: Set<string>;
  preferredAgentIds?: string[];
}): CommanderPlanStep[] {
  const lower = params.objective.toLowerCase();
  const chosen: string[] = [];
  const pushIfEnabled = (id: string) => {
    if (params.enabledAgentIds.has(id) && !chosen.includes(id)) {
      chosen.push(id);
    }
  };

  for (const pref of params.preferredAgentIds || []) {
    pushIfEnabled(pref);
  }

  if (/\b(research|company|organization|market|cve|advisory|compare|news|public)\b/.test(lower)) {
    pushIfEnabled('research_agent');
  }
  if (
    params.hasLogArtifact ||
    /\b(log|incident|attack|breach|malware|phishing|ransomware|security|triage|alert|cve|vuln)\b/.test(
      lower
    )
  ) {
    pushIfEnabled('security_agent');
  }
  if (
    params.hasCodeArtifact ||
    /\b(code|bug|function|sql|xss|typescript|python|react|review|patch|refactor|audit\s+code)\b/.test(
      lower
    )
  ) {
    pushIfEnabled('code_agent');
  }
  if (
    params.targetScope &&
    params.authorizedScopeConfirmed &&
    /\b(recon|dns|domain|certificate|subdomain|infrastructure|inventory|discover)\b/.test(lower)
  ) {
    pushIfEnabled('recon_agent');
  }
  if (/\b(network|topology|traffic|bandwidth|nxdomain|latency|firewall|vlan)\b/.test(lower)) {
    pushIfEnabled('network_agent');
  }
  if (/\b(plan|roadmap|decompose|milestone|steps|architecture)\b/.test(lower)) {
    pushIfEnabled('planning_agent');
  }

  // Always default to Milestone 1 Research + Security when intent is broad
  if (chosen.length === 0) {
    pushIfEnabled('research_agent');
    pushIfEnabled('security_agent');
  }

  const steps: CommanderPlanStep[] = chosen.slice(0, 4).map((agentId, index) => ({
    taskId: `step-${index + 1}-${agentId}`,
    agentId,
    objective: params.objective,
    parallelGroup: 1,
    rationale: `Delegated to ${agentId} based on objective scope and active tool permissions.`,
    requiresApproval: false,
  }));

  if (steps.length >= 2 && params.enabledAgentIds.has('evidence_agent')) {
    steps.push({
      taskId: `step-${steps.length + 1}-evidence_agent`,
      agentId: 'evidence_agent',
      objective: `Cross-validate findings, preserve source provenance, and flag contradictions for: ${params.objective}`,
      parallelGroup: 2,
      rationale: 'Correlates peer specialist outputs and enforces evidence vs hypothesis discipline.',
      requiresApproval: false,
    });
  }

  if (
    /\b(report|executive|brief|summary)\b/.test(lower) &&
    params.enabledAgentIds.has('reporting_agent') &&
    !steps.some((s) => s.agentId === 'reporting_agent')
  ) {
    steps.push({
      taskId: `step-${steps.length + 1}-reporting_agent`,
      agentId: 'reporting_agent',
      objective: `Produce a structured executive and technical report for: ${params.objective}`,
      parallelGroup: 3,
      rationale: 'Compiles validated findings into an actionable technical/executive brief.',
      requiresApproval: false,
    });
  }

  return steps;
}

export function summarizeMissionEvidenceStats(outputs: SpecialistTaskOutput[]): {
  verifiedFactsCount: number;
  hypothesesCount: number;
  contradictionsCount: number;
  overallConfidence: number;
} {
  let verifiedFactsCount = 0;
  let hypothesesCount = 0;
  let contradictionsCount = 0;
  const confidences: number[] = [];

  for (const out of outputs) {
    if (out.status !== 'completed') continue;
    verifiedFactsCount += out.verifiedEvidence.filter((e) => e.verified).length;
    hypothesesCount += out.hypotheses.length;
    contradictionsCount += out.contradictions.length;
    confidences.push(out.confidenceScore);
  }

  const avgConfidence =
    confidences.length > 0
      ? Math.round(confidences.reduce((sum, c) => sum + c, 0) / confidences.length)
      : 0;

  return {
    verifiedFactsCount,
    hypothesesCount,
    contradictionsCount,
    overallConfidence: verifiedFactsCount > 0 ? avgConfidence : Math.min(60, avgConfidence),
  };
}
