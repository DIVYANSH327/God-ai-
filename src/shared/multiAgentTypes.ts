export const MULTI_AGENT_ENGINE_VERSION = '0.8.0';

export type NativeSpecialistId =
  | 'research_agent'
  | 'recon_agent'
  | 'security_agent'
  | 'code_agent'
  | 'network_agent'
  | 'evidence_agent'
  | 'planning_agent'
  | 'reporting_agent';

export type SpecialistCategory =
  | 'intelligence'
  | 'defense'
  | 'engineering'
  | 'governance';

export type AgentRuntimeState =
  | 'idle'
  | 'running'
  | 'completed'
  | 'failed'
  | 'disabled';

export type MissionExecutionStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type AgentTaskExecutionStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

export type ExternalConnectorId =
  | 'kali_linux_connector'
  | 'artex_connector'
  | 'cloud_research_nodes';

export type ExternalConnectorStatus = 'NOT_CONNECTED' | 'REVOKED';

export interface SpecialistAgentSpec {
  id: string;
  name: string;
  role: string;
  category: SpecialistCategory;
  milestoneTier: 'core_milestone_1' | 'extended_v08' | 'custom_registered';
  description: string;
  systemInstructions: string;
  toolPermissions: string[];
  inputSchemaSummary: string;
  outputSchemaSummary: string;
  requiresScopeAuthorization: boolean;
  requiresHumanApprovalForIntrusive: boolean;
  defaultEnabled: boolean;
  defaultTokenBudget: number;
  defaultTimeoutMs: number;
}

export interface AgentMarketplaceConfigRecord {
  id: string;
  userId: string;
  agentId: string;
  name: string;
  role: string;
  category: SpecialistCategory;
  enabled: boolean;
  tokenBudget: number;
  timeoutMs: number;
  toolPermissions: string[];
  systemInstructions: string;
  isCustom: boolean;
  updatedAtMs: number;
}

export interface ExecutionBudget {
  maxTotalTokens: number;
  maxDurationMs: number;
  maxSteps: number;
  maxDelegationDepth: number;
  maxConcurrentAgents: number;
}

export interface BudgetConsumption {
  estimatedTokensUsed: number;
  elapsedMs: number;
  stepsExecuted: number;
  maxDepthReached: number;
}

export interface EvidenceReference {
  id: string;
  sourceLabel: string;
  sourceType:
    | 'google_search_grounding'
    | 'public_dns_ct'
    | 'public_http_headers'
    | 'cisa_kev_nvd'
    | 'sentinel_telemetry'
    | 'user_supplied_artifact'
    | 'agent_cross_check';
  uri?: string;
  observedFact: string;
  verified: boolean;
  timestamp: string;
}

export interface SpecialistTaskOutput {
  id: string;
  missionId: string;
  taskId: string;
  agentId: string;
  agentName: string;
  objective: string;
  status: AgentTaskExecutionStatus;
  parallelGroup: number;
  delegatedBy: string;
  delegationDepth: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  estimatedTokens: number;
  summary: string;
  verifiedEvidence: EvidenceReference[];
  hypotheses: string[];
  contradictions: string[];
  uncertainties: string[];
  recommendedNextSteps: string[];
  confidenceScore: number;
  toolsUsed: string[];
  handoffRequest?: {
    targetAgentId: string;
    reason: string;
    objective: string;
  } | null;
  errorMessage?: string;
}

export interface MissionTimelineEvent {
  id: string;
  timestamp: string;
  actor: string;
  eventType:
    | 'mission_started'
    | 'plan_created'
    | 'task_dispatched'
    | 'task_completed'
    | 'task_failed'
    | 'handoff_triggered'
    | 'handoff_blocked'
    | 'approval_required'
    | 'mission_paused'
    | 'mission_resumed'
    | 'mission_cancelled'
    | 'mission_completed'
    | 'budget_warning';
  message: string;
}

export interface KnowledgeRelationshipDraft {
  sourceEntity: string;
  relation: string;
  targetEntity: string;
  evidenceBacked: boolean;
  confidence: number;
}

export interface CommanderPlanStep {
  taskId: string;
  agentId: string;
  objective: string;
  parallelGroup: number;
  rationale: string;
  requiresApproval: boolean;
}

export interface AgentMissionRecord {
  id: string;
  userId: string;
  objective: string;
  targetScope: string;
  authorizedScopeConfirmed: boolean;
  status: MissionExecutionStatus;
  selectedAgents: string[];
  planSteps: CommanderPlanStep[];
  unifiedAnswer: string;
  executiveSummary: string;
  verifiedFactsCount: number;
  hypothesesCount: number;
  contradictionsCount: number;
  overallConfidence: number;
  budget: ExecutionBudget;
  consumption: BudgetConsumption;
  outputs: SpecialistTaskOutput[];
  timeline: MissionTimelineEvent[];
  knowledgeRelationships: KnowledgeRelationshipDraft[];
  modelUsed: string;
  createdAtMs: number;
  updatedAtMs: number;
  errorMessage?: string;
}

export interface AgentApprovalRecord {
  id: string;
  userId: string;
  missionId: string;
  agentId: string;
  operationSummary: string;
  targetScope: string;
  status: ApprovalStatus;
  riskLevel: 'medium' | 'high';
  createdAtMs: number;
  decidedAtMs?: number;
}

export interface ExternalConnectorSpec {
  id: ExternalConnectorId;
  name: string;
  subtitle: string;
  description: string;
  defaultStatus: ExternalConnectorStatus;
  authProtocol: string;
  authFields: ReadonlyArray<{
    key: string;
    label: string;
    placeholder: string;
    required: boolean;
  }>;
  capabilityRegistry: string[];
  permissionPolicy: {
    allowUnrestrictedShell: false;
    requireExplicitScope: true;
    requireHumanApproval: true;
    readOnlyByDefault: boolean;
    allowedOperations: string[];
  };
  deploymentReadinessNote: string;
}

export interface ExternalConnectorConfigRecord {
  id: ExternalConnectorId;
  userId: string;
  connectorId: ExternalConnectorId;
  status: ExternalConnectorStatus;
  endpointUrl: string;
  authMode: string;
  scopeAllowlist: string[];
  humanApprovalRequired: boolean;
  lastHealthCheckAt: string;
  lastHealthSummary: string;
  updatedAtMs: number;
}
