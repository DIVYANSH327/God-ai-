import { Type } from '@google/genai';
import {
  getServerGeminiClient,
  resolveGeminiModel,
  withGeminiTimeoutAndRetry,
} from './geminiClient.ts';
import {
  DEFAULT_EXECUTION_BUDGET,
  NATIVE_SPECIALIST_AGENTS,
  buildDeterministicFallbackPlan,
  checkDelegationSafety,
  checkExecutionBudget,
  estimateTextTokens,
  summarizeMissionEvidenceStats,
  validateMissionScopeAndSafety,
  validateSpecialistOutput,
} from '../shared/multiAgentLogic.ts';
import {
  MULTI_AGENT_ENGINE_VERSION,
  type AgentMissionRecord,
  type CommanderPlanStep,
  type EvidenceReference,
  type ExecutionBudget,
  type KnowledgeRelationshipDraft,
  type MissionTimelineEvent,
  type SpecialistAgentSpec,
  type SpecialistTaskOutput,
} from '../shared/multiAgentTypes.ts';
import { executeGroundedWebResearch, inspectPublicRobotsTxt } from './ginBrain.ts';
import {
  analyzePublicServerInfrastructure,
  searchPublicCveIntelligence,
} from './griConnectors.ts';
import { getSentinelOverviewForUser } from '../db/sentinelRepository.ts';
import {
  claimTaskExecutionSlot,
  createCorrelationId,
  executeWithTimeoutAndRetry,
  markTaskSlotCompleted,
  signAndVerifyAgentEnvelope,
} from './digitalCore/agentCommunicationBus.ts';
import { recordDigitalCoreAudit } from './digitalCore/auditLedger.ts';
import type { AgentMessageEnvelope } from './digitalCore/types.ts';

const NATIVE_AGENT_ID_SET = new Set(NATIVE_SPECIALIST_AGENTS.map((s) => s.id));

export interface ExecuteMissionInput {
  userId: string;
  missionId?: string;
  correlationId?: string;
  objective: string;
  targetScope?: string;
  authorizedScopeConfirmed?: boolean;
  suppliedArtifact?: string;
  suppliedArtifactKind?: 'logs' | 'code' | 'telemetry' | 'notes';
  preferredAgentIds?: string[];
  enabledAgentIds?: string[];
  customAgentSpecs?: SpecialistAgentSpec[];
  conversationContext?: Array<{ role: 'user' | 'assistant'; text: string }>;
  budgetOverrides?: Partial<ExecutionBudget>;
  emergencyStop?: boolean;
  /** Optional internal hook for deterministic testing of timeout, retry, and Emergency Stop safe shutdown. */
  stepTimeoutMs?: number;
  customStepExecutor?: (params: {
    step: CommanderPlanStep;
    spec: SpecialistAgentSpec;
    signal: AbortSignal;
    correlationId: string;
  }) => Promise<Partial<SpecialistTaskOutput>>;
}

interface ActiveRunControl {
  missionId: string;
  correlationId: string;
  userId: string;
  status: AgentMissionRecord['status'];
  paused: boolean;
  cancelled: boolean;
  abortController: AbortController;
  resumeResolvers: Array<() => void>;
  snapshot: AgentMissionRecord;
}

const activeRunsById = new Map<string, ActiveRunControl>();
const recentMissionIdsByUser = new Map<string, string[]>();

function trackUserMission(userId: string, control: ActiveRunControl): void {
  activeRunsById.set(control.missionId, control);
  const existing = recentMissionIdsByUser.get(userId) || [];
  const next = [control.missionId, ...existing.filter((id) => id !== control.missionId)].slice(
    0,
    20
  );
  recentMissionIdsByUser.set(userId, next);
}

export function getActiveMissionsForUser(userId: string): AgentMissionRecord[] {
  const ids = recentMissionIdsByUser.get(userId) || [];
  const results: AgentMissionRecord[] = [];
  for (const id of ids) {
    const run = activeRunsById.get(id);
    if (run && run.userId === userId) {
      results.push(run.snapshot);
    }
  }
  return results;
}

export function controlMissionExecution(params: {
  userId: string;
  missionId: string;
  action: 'pause' | 'resume' | 'cancel';
}): { ok: boolean; status?: AgentMissionRecord['status']; message: string } {
  const run = activeRunsById.get(params.missionId);
  if (!run || run.userId !== params.userId) {
    return { ok: false, message: 'Mission not found or not owned by current user.' };
  }

  if (
    run.status === 'completed' ||
    run.status === 'failed' ||
    run.status === 'cancelled'
  ) {
    return {
      ok: false,
      status: run.status,
      message: `Mission is already in terminal state "${run.status}".`,
    };
  }

  const nowIso = new Date().toISOString();

  if (params.action === 'pause') {
    run.paused = true;
    run.status = 'paused';
    run.snapshot.status = 'paused';
    run.snapshot.updatedAtMs = Date.now();
    run.snapshot.timeline.push({
      id: `tl-pause-${Date.now()}`,
      timestamp: nowIso,
      actor: 'Operator',
      eventType: 'mission_paused',
      message: 'Operator paused mission execution before the next orchestration wave.',
    });
    return { ok: true, status: 'paused', message: 'Mission paused.' };
  }

  if (params.action === 'resume') {
    run.paused = false;
    run.status = 'running';
    run.snapshot.status = 'running';
    run.snapshot.updatedAtMs = Date.now();
    run.snapshot.timeline.push({
      id: `tl-resume-${Date.now()}`,
      timestamp: nowIso,
      actor: 'Operator',
      eventType: 'mission_resumed',
      message: 'Operator resumed mission execution.',
    });
    const resolvers = run.resumeResolvers.splice(0, run.resumeResolvers.length);
    for (const resolve of resolvers) resolve();
    return { ok: true, status: 'running', message: 'Mission resumed.' };
  }

  // Cancel
  run.cancelled = true;
  run.paused = false;
  run.status = 'cancelled';
  run.snapshot.status = 'cancelled';
  run.snapshot.updatedAtMs = Date.now();
  run.snapshot.timeline.push({
    id: `tl-cancel-${Date.now()}`,
    timestamp: nowIso,
    actor: 'Operator',
    eventType: 'mission_cancelled',
    message: 'Operator cancelled mission execution.',
  });
  run.abortController.abort();
  const resolvers = run.resumeResolvers.splice(0, run.resumeResolvers.length);
  for (const resolve of resolvers) resolve();
  return { ok: true, status: 'cancelled', message: 'Mission cancelled.' };
}

/**
 * Phase 5 Safe Shutdown Policy for Active Digital Tasks:
 * When Emergency Stop activates (user-scoped or global), immediately abort all
 * matching running or paused missions, release paused barriers, and record
 * safe-shutdown timeline entries.
 *
 * Note: Software safe shutdown halts digital GOD-X workflows only and does NOT
 * guarantee physical safety for robots or hardware.
 */
export function abortActiveMissionsForEmergencyStop(params: {
  scope: 'user' | 'global';
  userId: string;
  reason: string;
  actor: string;
}): { cancelledMissionIds: string[] } {
  const cancelledMissionIds: string[] = [];
  const nowIso = new Date().toISOString();

  for (const run of activeRunsById.values()) {
    if (run.status !== 'running' && run.status !== 'paused') continue;
    if (params.scope === 'user' && run.userId !== params.userId) continue;

    run.cancelled = true;
    run.paused = false;
    run.status = 'cancelled';
    run.snapshot.status = 'cancelled';
    run.snapshot.updatedAtMs = Date.now();
    run.snapshot.timeline.push({
      id: `tl-estop-${Date.now()}-${cancelledMissionIds.length}`,
      timestamp: nowIso,
      actor: 'Emergency Stop Safe Shutdown',
      eventType: 'mission_cancelled',
      message: `Aborted active mission under ${params.scope} Emergency Stop triggered by ${params.actor}.${params.reason ? ` Reason: ${params.reason}` : ''}`,
    });
    run.abortController.abort();
    const resolvers = run.resumeResolvers.splice(0, run.resumeResolvers.length);
    for (const resolve of resolvers) resolve();
    cancelledMissionIds.push(run.missionId);
  }

  return { cancelledMissionIds };
}

async function waitIfPaused(control: ActiveRunControl): Promise<void> {
  if (!control.paused || control.cancelled) return;
  await new Promise<void>((resolve) => {
    control.resumeResolvers.push(resolve);
  });
}

function buildRegistryMap(customSpecs?: SpecialistAgentSpec[]): Map<string, SpecialistAgentSpec> {
  const map = new Map<string, SpecialistAgentSpec>();
  for (const spec of NATIVE_SPECIALIST_AGENTS) {
    map.set(spec.id, spec);
  }
  for (const custom of customSpecs || []) {
    if (custom && typeof custom.id === 'string' && /^[a-zA-Z0-9_-]{2,64}$/.test(custom.id)) {
      map.set(custom.id, {
        ...custom,
        requiresHumanApprovalForIntrusive: true,
      });
    }
  }
  return map;
}

function safeParseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function createCommanderPlan(params: {
  signal: AbortSignal;
  objective: string;
  targetScope: string;
  authorizedScopeConfirmed: boolean;
  suppliedArtifact: string;
  suppliedArtifactKind?: string;
  enabledSpecs: SpecialistAgentSpec[];
  preferredAgentIds?: string[];
  conversationContext?: Array<{ role: 'user' | 'assistant'; text: string }>;
  maxSteps: number;
}): Promise<{ steps: CommanderPlanStep[]; tokensEstimated: number }> {
  const enabledIds = new Set(params.enabledSpecs.map((s) => s.id));
  const fallbackSteps = buildDeterministicFallbackPlan({
    objective: params.objective,
    targetScope: params.targetScope,
    authorizedScopeConfirmed: params.authorizedScopeConfirmed,
    hasCodeArtifact: params.suppliedArtifactKind === 'code' && params.suppliedArtifact.length > 0,
    hasLogArtifact: params.suppliedArtifactKind === 'logs' && params.suppliedArtifact.length > 0,
    enabledAgentIds: enabledIds,
    preferredAgentIds: params.preferredAgentIds,
  });

  try {
    const ai = getServerGeminiClient();
    const model = resolveGeminiModel();
    const agentCatalogText = params.enabledSpecs
      .map(
        (s) =>
          `- ${s.id} (${s.name}): ${s.role}. Tools: ${s.toolPermissions.join(', ')}. RequiresScopeAuth: ${s.requiresScopeAuthorization}`
      )
      .join('\n');

    const recentContext = (params.conversationContext || [])
      .slice(-4)
      .map((c) => `${c.role.toUpperCase()}: ${c.text.slice(0, 220)}`)
      .join('\n');

    const prompt = `Objective: ${params.objective}
Target Scope: ${params.targetScope || 'None declared'}
Scope Authorization Confirmed: ${params.authorizedScopeConfirmed ? 'YES' : 'NO'}
Supplied Artifact Kind: ${params.suppliedArtifactKind || 'none'} (${params.suppliedArtifact.length} chars)
Preferred Agents Requested: ${(params.preferredAgentIds || []).join(', ') || 'Auto-select'}
Recent Context:
${recentContext || 'None'}

Enabled Specialist Agents:
${agentCatalogText}

Create a tight, least-privilege execution plan (1 to ${Math.min(5, params.maxSteps)} tasks).
Rules:
- Put independent tasks in the same parallelGroup (1) so they run concurrently.
- If 2+ investigative specialists run in wave 1 and evidence_agent is enabled, put evidence_agent in parallelGroup 2 to cross-validate findings and catch contradictions.
- Never assign recon_agent unless Target Scope is non-empty AND Scope Authorization Confirmed is YES.
- Only select agent IDs from the Enabled Specialist Agents list.`;

    const resp = await withGeminiTimeoutAndRetry(
      (abortSignal) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            abortSignal,
            systemInstruction:
              'You are GOD Commander, the central multi-agent orchestrator inside GOD-X. Output valid JSON plans only.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                steps: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      taskId: { type: Type.STRING },
                      agentId: { type: Type.STRING },
                      objective: { type: Type.STRING },
                      parallelGroup: { type: Type.INTEGER },
                      rationale: { type: Type.STRING },
                      requiresApproval: { type: Type.BOOLEAN },
                    },
                    required: ['taskId', 'agentId', 'objective', 'parallelGroup', 'rationale'],
                  },
                },
              },
              required: ['steps'],
            },
          },
        }),
      { operationName: 'multi_agent_commander_plan', signal: params.signal }
    );

    const parsed = safeParseJson<{ steps?: CommanderPlanStep[] }>(resp.text, {});
    const validSteps: CommanderPlanStep[] = [];
    const seenPairs = new Set<string>();

    for (const step of parsed.steps || []) {
      if (!step || !enabledIds.has(step.agentId)) continue;
      if (step.agentId === 'recon_agent' && (!params.targetScope || !params.authorizedScopeConfirmed)) {
        continue;
      }
      const dedupeKey = `${step.agentId}:${step.parallelGroup}`;
      if (seenPairs.has(dedupeKey)) continue;
      seenPairs.add(dedupeKey);
      validSteps.push({
        taskId:
          typeof step.taskId === 'string' && step.taskId.trim()
            ? step.taskId.trim().slice(0, 64)
            : `task-${validSteps.length + 1}-${step.agentId}`,
        agentId: step.agentId,
        objective:
          typeof step.objective === 'string' && step.objective.trim()
            ? step.objective.trim().slice(0, 600)
            : params.objective,
        parallelGroup:
          typeof step.parallelGroup === 'number' && step.parallelGroup >= 1 && step.parallelGroup <= 4
            ? Math.round(step.parallelGroup)
            : 1,
        rationale:
          typeof step.rationale === 'string' && step.rationale.trim()
            ? step.rationale.trim().slice(0, 260)
            : 'Delegated by GOD Commander.',
        requiresApproval: Boolean(step.requiresApproval),
      });
    }

    const finalSteps =
      validSteps.length > 0 ? validSteps.slice(0, params.maxSteps) : fallbackSteps;
    const tokensEstimated =
      estimateTextTokens(prompt) + estimateTextTokens(resp.text || '');

    return { steps: finalSteps, tokensEstimated };
  } catch {
    return { steps: fallbackSteps, tokensEstimated: 350 };
  }
}

async function gatherLiveToolEvidenceForSpecialist(params: {
  spec: SpecialistAgentSpec;
  userId: string;
  stepObjective: string;
  targetScope: string;
  authorizedScopeConfirmed: boolean;
  suppliedArtifact: string;
  suppliedArtifactKind?: string;
}): Promise<{
  evidence: EvidenceReference[];
  toolsUsed: string[];
  rawToolBrief: string;
}> {
  const evidence: EvidenceReference[] = [];
  const toolsUsed: string[] = [];
  const briefParts: string[] = [];
  const nowIso = new Date().toISOString();

  // 1. User-supplied artifact (logs, source code, or telemetry) is observable user-provided evidence
  if (params.suppliedArtifact.trim()) {
    const lineCount = params.suppliedArtifact.trim().split('\n').length;
    toolsUsed.push(`supplied_${params.suppliedArtifactKind || 'artifact'}_reader`);
    evidence.push({
      id: `ev-art-${Date.now()}`,
      sourceLabel: `User-supplied ${params.suppliedArtifactKind || 'artifact'} (${lineCount} lines)`,
      sourceType: 'user_supplied_artifact',
      observedFact: `Operator provided ${lineCount} line(s) of ${params.suppliedArtifactKind || 'data'} for direct inspection.`,
      verified: true,
      timestamp: nowIso,
    });
    briefParts.push(
      `SUPPLIED ${String(params.suppliedArtifactKind || 'ARTIFACT').toUpperCase()}:\n${params.suppliedArtifact.slice(0, 5000)}`
    );
  }

  // 2. Research Agent: Real Gemini Google Search Grounding + CVE check if CVE/vuln mentioned
  if (params.spec.id === 'research_agent') {
    try {
      const grounded = await executeGroundedWebResearch(params.stepObjective.slice(0, 350));
      toolsUsed.push('web_research_grounding');
      briefParts.push(`GROUNDED WEB RESEARCH SUMMARY:\n${grounded.summary.slice(0, 2200)}`);
      for (const src of grounded.sources.slice(0, 6)) {
        evidence.push({
          id: `ev-web-${evidence.length + 1}`,
          sourceLabel: src.title || 'Public Web Source',
          sourceType: 'google_search_grounding',
          uri: src.uri,
          observedFact: `Verified public citation retrieved via Gemini Search Grounding: ${src.title}`,
          verified: true,
          timestamp: nowIso,
        });
      }
    } catch (err) {
      briefParts.push(
        `Web research tool note: ${err instanceof Error ? err.message : 'unavailable'}`
      );
    }

    const cveMatch = params.stepObjective.match(/CVE-\d{4}-\d{4,7}/i);
    if (cveMatch) {
      try {
        const cveRes = await searchPublicCveIntelligence(cveMatch[0]);
        toolsUsed.push('public_cve_lookup');
        for (const adv of cveRes.advisories.slice(0, 3)) {
          evidence.push({
            id: `ev-cve-${adv.cveId}`,
            sourceLabel: `${adv.cveId} (${adv.severity.toUpperCase()})`,
            sourceType: 'cisa_kev_nvd',
            uri: adv.sourceUri,
            observedFact: `${adv.cveId}: ${adv.title} (CISA KEV: ${adv.cisaKev ? 'Yes' : 'No'})`,
            verified: true,
            timestamp: nowIso,
          });
        }
      } catch {
        // Non-fatal
      }
    }
  }

  // 3. Security Agent & Network Agent: Read real Sentinel fleet overview + optional CVE lookup
  if (params.spec.id === 'security_agent' || params.spec.id === 'network_agent') {
    try {
      const overview = await getSentinelOverviewForUser(params.userId);
      toolsUsed.push('sentinel_fleet_read');
      const onlineCount = overview.agents.filter((a) => a.status === 'online').length;
      const openIncidents = overview.incidents.filter((i) => i.status !== 'resolved').length;
      evidence.push({
        id: `ev-sentinel-${Date.now()}`,
        sourceLabel: 'GOD Sentinel Fleet Telemetry',
        sourceType: 'sentinel_telemetry',
        observedFact: `Observed ${overview.agents.length} registered Sentinel server(s) (${onlineCount} online), ${overview.events.length} stored telemetry event(s), and ${openIncidents} open incident(s).`,
        verified: true,
        timestamp: nowIso,
      });
      briefParts.push(
        `SENTINEL FLEET SNAPSHOT: ${overview.agents.length} agents (${onlineCount} online), ${openIncidents} open incidents, ${overview.events.length} recent events.`
      );
      if (overview.agents.length > 0) {
        briefParts.push(
          `REGISTERED SERVERS: ${overview.agents
            .slice(0, 6)
            .map(
              (a) =>
                `${a.hostname} [${a.status}, CPU ${a.cpuPercent}%, RAM ${a.ramPercent}%, region=${a.region}]`
            )
            .join('; ')}`
        );
      }
    } catch {
      briefParts.push('Sentinel telemetry repository returned no live agents.');
    }

    const vulnKeyword = params.stepObjective.match(
      /(CVE-\d{4}-\d{4,7}|openssh|nginx|apache|postgres|kubernetes|openssl|log4j)/i
    );
    if (params.spec.id === 'security_agent' && vulnKeyword) {
      try {
        const cveRes = await searchPublicCveIntelligence(vulnKeyword[0]);
        toolsUsed.push('public_cve_lookup');
        for (const adv of cveRes.advisories.slice(0, 3)) {
          evidence.push({
            id: `ev-sec-cve-${adv.cveId}`,
            sourceLabel: `NVD/CISA ${adv.cveId}`,
            sourceType: 'cisa_kev_nvd',
            uri: adv.sourceUri,
            observedFact: `${adv.cveId} (${adv.severity}, CVSS ${adv.cvssScore}): ${adv.title}`,
            verified: true,
            timestamp: nowIso,
          });
        }
        briefParts.push(
          `PUBLIC CVE MATCHES (${cveRes.advisories.length}): ${cveRes.advisories
            .slice(0, 3)
            .map((a) => `${a.cveId} [${a.severity}] ${a.title}`)
            .join(' | ')}`
        );
      } catch {
        // Non-fatal
      }
    }
  }

  // 4. Recon Agent: Strictly authorized passive DNS + Certificate Transparency + robots.txt
  if (params.spec.id === 'recon_agent' && params.targetScope && params.authorizedScopeConfirmed) {
    try {
      const serverIntel = await analyzePublicServerInfrastructure(params.targetScope);
      toolsUsed.push('passive_dns_ct');
      const totalDns =
        serverIntel.aRecords.length +
        serverIntel.aaaaRecords.length +
        serverIntel.mxRecords.length +
        serverIntel.nsRecords.length +
        serverIntel.txtRecords.length;
      evidence.push({
        id: `ev-dns-${Date.now()}`,
        sourceLabel: `Public DNS & CT (${serverIntel.hostname})`,
        sourceType: 'public_dns_ct',
        uri: `https://crt.sh/?q=${encodeURIComponent(serverIntel.hostname)}`,
        observedFact: `Passive lookup on authorized domain ${serverIntel.hostname} returned ${totalDns} DNS record(s) and ${serverIntel.certEntries.length} Certificate Transparency log entry/entries.`,
        verified: true,
        timestamp: nowIso,
      });
      briefParts.push(
        `PASSIVE INFRASTRUCTURE (${serverIntel.hostname}): A=[${serverIntel.aRecords.slice(0, 4).join(', ')}], NS=[${serverIntel.nsRecords.slice(0, 3).join(', ')}], CT certs=${serverIntel.certEntries.length}, inferred=[${serverIntel.inferredInfrastructure.slice(0, 4).join(', ')}]`
      );
    } catch (err) {
      briefParts.push(
        `Passive DNS/CT check note: ${err instanceof Error ? err.message : 'unavailable'}`
      );
    }

    try {
      const robots = await inspectPublicRobotsTxt(params.targetScope);
      toolsUsed.push('robots_compliance');
      evidence.push({
        id: `ev-robots-${Date.now()}`,
        sourceLabel: `robots.txt (${robots.origin})`,
        sourceType: 'public_http_headers',
        uri: robots.robotsUrl,
        observedFact: `Public robots.txt inspection (${robots.reachable ? 'reachable' : 'unreachable'}): ${robots.allowedForGinBot ? 'crawl permitted' : 'crawl disallowed'} (${robots.disallowedPaths.length} disallowed path rule(s)). ${robots.policySummary}`,
        verified: true,
        timestamp: nowIso,
      });
    } catch {
      // Non-fatal
    }
  }

  if (params.spec.id === 'code_agent') {
    toolsUsed.push('static_code_review');
  }
  if (params.spec.id === 'evidence_agent') {
    toolsUsed.push('evidence_cross_validator');
  }
  if (params.spec.id === 'planning_agent') {
    toolsUsed.push('task_decomposer');
  }
  if (params.spec.id === 'reporting_agent') {
    toolsUsed.push('report_synthesizer');
  }

  return {
    evidence,
    toolsUsed: Array.from(new Set(toolsUsed)),
    rawToolBrief: briefParts.join('\n\n'),
  };
}

async function executeSpecialistStep(params: {
  missionId: string;
  correlationId: string;
  userId: string;
  step: CommanderPlanStep;
  spec: SpecialistAgentSpec;
  delegatedBy: string;
  delegationDepth: number;
  targetScope: string;
  authorizedScopeConfirmed: boolean;
  suppliedArtifact: string;
  suppliedArtifactKind?: string;
  priorOutputs: SpecialistTaskOutput[];
  enabledAgentIds: Set<string>;
  allowHandoff: boolean;
  abortSignal: AbortSignal;
  stepTimeoutMs?: number;
  customStepExecutor?: ExecuteMissionInput['customStepExecutor'];
}): Promise<SpecialistTaskOutput> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const isNativeAgent = NATIVE_AGENT_ID_SET.has(params.spec.id);

  // 1. Duplicate-task prevention within mission/tenant window
  const slotClaim = claimTaskExecutionSlot({
    tenantId: params.userId,
    missionId: params.missionId,
    taskId: params.step.taskId,
    agentId: params.spec.id,
    objective: params.step.objective,
    correlationId: params.correlationId,
  });

  if (!slotClaim.accepted) {
    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_DUPLICATE_TASK_REJECTED',
      severity: 'warning',
      tenantId: params.userId,
      actor: params.spec.id,
      actorType: 'agent',
      target: `mission:${params.missionId}:${params.step.taskId}`,
      correlationId: params.correlationId,
      outcome: 'deny',
      detail: slotClaim.reason,
    }).catch(() => undefined);

    const completedMs = Date.now();
    return {
      id: `out-${params.missionId}-${params.step.taskId}-${completedMs}`,
      missionId: params.missionId,
      taskId: params.step.taskId,
      agentId: params.spec.id,
      agentName: params.spec.name,
      objective: params.step.objective,
      status: 'failed',
      parallelGroup: params.step.parallelGroup,
      delegatedBy: params.delegatedBy,
      delegationDepth: params.delegationDepth,
      startedAt,
      completedAt: new Date(completedMs).toISOString(),
      durationMs: Math.max(1, completedMs - startedMs),
      estimatedTokens: 0,
      summary: 'Duplicate specialist task dispatch rejected by orchestrator control plane.',
      verifiedEvidence: [],
      hypotheses: [],
      contradictions: [],
      uncertainties: [slotClaim.reason],
      recommendedNextSteps: ['Use a distinct task ID or objective before re-dispatching.'],
      confidenceScore: 0,
      toolsUsed: [],
      handoffRequest: null,
      errorMessage: slotClaim.reason,
    };
  }

  try {
    // 2. Cryptographically verify dispatch envelope from GOD Commander
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 300_000).toISOString();
    const dispatchEnvelope: AgentMessageEnvelope = {
      messageId: `disp-${params.missionId}-${params.step.taskId}-${Date.now()}`,
      correlationId: params.correlationId,
      missionId: params.missionId,
      taskId: params.step.taskId,
      tenantId: params.userId,
      senderAgentId: 'god_commander',
      recipientAgentId: params.spec.id,
      messageType: 'task_dispatch',
      payload: {
        objective: params.step.objective.slice(0, 600),
        delegatedBy: params.delegatedBy,
        delegationDepth: params.delegationDepth,
      },
      issuedAt: nowIso,
      expiresAt: expiresIso,
    };

    const dispatchVerify = await signAndVerifyAgentEnvelope(dispatchEnvelope);
    if (!dispatchVerify.verified) {
      throw new Error(`Commander dispatch verification failed: ${dispatchVerify.reason}`);
    }

    // 3. Execute specialist with hard per-attempt timeout, bounded retries, and failure isolation
    const execOutcome = await executeWithTimeoutAndRetry({
      operationName: `${params.spec.id}:${params.step.taskId}`,
      timeoutMs: params.stepTimeoutMs ?? 30_000,
      maxRetries: 1,
      retryDelayMs: 120,
      signal: params.abortSignal,
      fn: async (_attempt, attemptSignal) => {
        if (params.customStepExecutor) {
          const customOut = await params.customStepExecutor({
            step: params.step,
            spec: params.spec,
            signal: attemptSignal,
            correlationId: params.correlationId,
          });
          return {
            validated: {
              summary: customOut.summary || `Completed ${params.step.taskId}.`,
              verifiedEvidence: customOut.verifiedEvidence || [],
              hypotheses: customOut.hypotheses || [],
              contradictions: customOut.contradictions || [],
              uncertainties: customOut.uncertainties || [],
              recommendedNextSteps: customOut.recommendedNextSteps || [],
              confidenceScore: customOut.confidenceScore ?? 80,
            },
            toolsUsed: customOut.toolsUsed || [],
            estimatedTokens: customOut.estimatedTokens ?? 50,
            handoffRequest: customOut.handoffRequest ?? null,
          };
        }

        const toolData = await gatherLiveToolEvidenceForSpecialist({
          spec: params.spec,
          userId: params.userId,
          stepObjective: params.step.objective,
          targetScope: params.targetScope,
          authorizedScopeConfirmed: params.authorizedScopeConfirmed,
          suppliedArtifact: params.suppliedArtifact,
          suppliedArtifactKind: params.suppliedArtifactKind,
        });

        const peerDigest =
          params.priorOutputs.length > 0
            ? params.priorOutputs
                .filter((o) => o.status === 'completed')
                .map(
                  (o) =>
                    `[${o.agentName} | confidence=${o.confidenceScore}% | verifiedEvidence=${o.verifiedEvidence.length}]\nSummary: ${o.summary}\nHypotheses: ${o.hypotheses.join('; ') || 'None'}\nUncertainties: ${o.uncertainties.join('; ') || 'None'}`
                )
                .join('\n\n')
            : 'None yet (first execution wave).';

        const prompt = `Assigned Subtask Objective: ${params.step.objective}
Target Scope: ${params.targetScope || 'Not specified'}
Authorized Scope Confirmed: ${params.authorizedScopeConfirmed ? 'YES' : 'NO'}

VERIFIED TOOL & ARTIFACT OBSERVATIONS:
${toolData.rawToolBrief || 'No live external tool records were retrieved for this subtask. Do NOT invent observations; place analytical inferences strictly under hypotheses and state missing data under uncertainties.'}

PEER AGENT OUTPUTS IN SHARED MEMORY:
${peerDigest}

${
  params.allowHandoff
    ? `OPTIONAL INTER-AGENT HANDOFF: Only if genuinely needed, you may request a single follow-up check from another enabled specialist (${Array.from(params.enabledAgentIds)
        .filter((id) => id !== params.spec.id)
        .join(', ')}) via handoffTargetAgentId, handoffReason, and handoffObjective. Leave empty strings if not needed.`
    : 'Handoff budget reached; leave handoff fields empty.'
}`;

        const ai = getServerGeminiClient();
        const model = resolveGeminiModel();
        const response = await withGeminiTimeoutAndRetry(
          (abortSignal) =>
            ai.models.generateContent({
              model,
              contents: prompt,
              config: {
                abortSignal,
                systemInstruction: `${params.spec.systemInstructions}

STRICT EVIDENCE DISCIPLINE:
- Never claim a server was accessed, scanned, or secured unless proven in VERIFIED TOOL & ARTIFACT OBSERVATIONS.
- Place inferences, possible root causes, and unverified assessments strictly in "hypotheses".
- Identify missing context or verification gaps in "uncertainties".
- Recommend only defensive, authorized next steps.`,
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    summary: { type: Type.STRING },
                    hypotheses: { type: Type.ARRAY, items: { type: Type.STRING } },
                    contradictions: { type: Type.ARRAY, items: { type: Type.STRING } },
                    uncertainties: { type: Type.ARRAY, items: { type: Type.STRING } },
                    recommendedNextSteps: { type: Type.ARRAY, items: { type: Type.STRING } },
                    confidenceScore: { type: Type.INTEGER },
                    handoffTargetAgentId: { type: Type.STRING },
                    handoffReason: { type: Type.STRING },
                    handoffObjective: { type: Type.STRING },
                  },
                  required: [
                    'summary',
                    'hypotheses',
                    'contradictions',
                    'uncertainties',
                    'recommendedNextSteps',
                    'confidenceScore',
                  ],
                },
              },
            }),
          {
            operationName: `multi_agent_${params.spec.id}`,
            signal: attemptSignal,
            maxRetries: 1,
          }
        );

        const parsed = safeParseJson<Record<string, unknown>>(response.text, {});
        const validated = validateSpecialistOutput({
          summary: parsed.summary,
          hypotheses: parsed.hypotheses,
          contradictions: parsed.contradictions,
          uncertainties: parsed.uncertainties,
          recommendedNextSteps: parsed.recommendedNextSteps,
          confidenceScore: parsed.confidenceScore,
          groundedEvidenceFromTools: toolData.evidence,
        });

        const handoffTarget =
          typeof parsed.handoffTargetAgentId === 'string'
            ? parsed.handoffTargetAgentId.trim()
            : '';
        const handoffObjective =
          typeof parsed.handoffObjective === 'string' ? parsed.handoffObjective.trim() : '';
        const handoffReason =
          typeof parsed.handoffReason === 'string' ? parsed.handoffReason.trim() : '';

        return {
          validated,
          toolsUsed: toolData.toolsUsed,
          estimatedTokens: estimateTextTokens(prompt) + estimateTextTokens(response.text || ''),
          handoffRequest:
            params.allowHandoff && handoffTarget && handoffObjective
              ? {
                  targetAgentId: handoffTarget,
                  reason: handoffReason || 'Requested specialist cross-check.',
                  objective: handoffObjective.slice(0, 400),
                }
              : null,
        };
      },
    });

    if (!execOutcome.ok) {
      throw new Error(execOutcome.error);
    }

    const { validated, toolsUsed, estimatedTokens, handoffRequest } = execOutcome.value;
    const completedMs = Date.now();

    // 4. Phase 5 ML-DSA-65 Result Verification: native agents MUST pass active, unexpired verification
    if (isNativeAgent) {
      const resultEnvelope: AgentMessageEnvelope = {
        messageId: `res-${params.missionId}-${params.step.taskId}-${completedMs}`,
        correlationId: params.correlationId,
        missionId: params.missionId,
        taskId: params.step.taskId,
        tenantId: params.userId,
        senderAgentId: params.spec.id,
        recipientAgentId: 'god_commander',
        messageType: 'task_result',
        payload: {
          confidenceScore: validated.confidenceScore,
          evidenceCount: validated.verifiedEvidence.length,
        },
        issuedAt: new Date(completedMs).toISOString(),
        expiresAt: new Date(completedMs + 300_000).toISOString(),
      };
      const resultVerify = await signAndVerifyAgentEnvelope(resultEnvelope);
      if (!resultVerify.verified) {
        throw new Error(
          `Native specialist "${params.spec.id}" identity verification failed: ${resultVerify.reason}`
        );
      }
    }

    markTaskSlotCompleted(slotClaim.fingerprint);

    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_EXECUTED',
      severity: 'info',
      tenantId: params.userId,
      actor: params.spec.id,
      actorType: 'agent',
      target: `mission:${params.missionId}:${params.step.taskId}`,
      correlationId: params.correlationId,
      outcome: 'allow',
      detail: `Specialist "${params.spec.id}" completed step "${params.step.taskId}" in ${Math.max(1, completedMs - startedMs)}ms (attempts=${execOutcome.attempts}, nativeVerified=${isNativeAgent}).`,
    }).catch(() => undefined);

    return {
      id: `out-${params.missionId}-${params.step.taskId}-${completedMs}`,
      missionId: params.missionId,
      taskId: params.step.taskId,
      agentId: params.spec.id,
      agentName: params.spec.name,
      objective: params.step.objective,
      status: 'completed',
      parallelGroup: params.step.parallelGroup,
      delegatedBy: params.delegatedBy,
      delegationDepth: params.delegationDepth,
      startedAt,
      completedAt: new Date(completedMs).toISOString(),
      durationMs: Math.max(1, completedMs - startedMs),
      estimatedTokens,
      summary: validated.summary,
      verifiedEvidence: validated.verifiedEvidence,
      hypotheses: validated.hypotheses,
      contradictions: validated.contradictions,
      uncertainties: validated.uncertainties,
      recommendedNextSteps: validated.recommendedNextSteps,
      confidenceScore: validated.confidenceScore,
      toolsUsed,
      handoffRequest,
    };
  } catch (err) {
    const completedMs = Date.now();
    const errorMessage = err instanceof Error ? err.message : 'Specialist execution failed.';

    await recordDigitalCoreAudit({
      category: 'agent',
      eventType: 'AGENT_TASK_FAILED',
      severity: 'warning',
      tenantId: params.userId,
      actor: params.spec.id,
      actorType: 'agent',
      target: `mission:${params.missionId}:${params.step.taskId}`,
      correlationId: params.correlationId,
      outcome: 'error',
      detail: `Specialist "${params.spec.id}" failed on "${params.step.taskId}": ${errorMessage}`,
    }).catch(() => undefined);

    return {
      id: `out-${params.missionId}-${params.step.taskId}-${completedMs}`,
      missionId: params.missionId,
      taskId: params.step.taskId,
      agentId: params.spec.id,
      agentName: params.spec.name,
      objective: params.step.objective,
      status: 'failed',
      parallelGroup: params.step.parallelGroup,
      delegatedBy: params.delegatedBy,
      delegationDepth: params.delegationDepth,
      startedAt,
      completedAt: new Date(completedMs).toISOString(),
      durationMs: Math.max(1, completedMs - startedMs),
      estimatedTokens: 0,
      summary: 'Specialist execution failed before producing validated output.',
      verifiedEvidence: [],
      hypotheses: [],
      contradictions: [],
      uncertainties: ['Execution error prevented completion of this specialist step.'],
      recommendedNextSteps: ['Inspect error details and retry within budget.'],
      confidenceScore: 0,
      toolsUsed: [],
      handoffRequest: null,
      errorMessage,
    };
  }
}

async function synthesizeCommanderResult(params: {
  signal: AbortSignal;
  objective: string;
  outputs: SpecialistTaskOutput[];
  requiresHumanApproval: boolean;
  approvalReason?: string;
}): Promise<{
  unifiedAnswer: string;
  executiveSummary: string;
  knowledgeRelationships: KnowledgeRelationshipDraft[];
  tokensEstimated: number;
}> {
  const completedOutputs = params.outputs.filter((o) => o.status === 'completed');
  if (completedOutputs.length === 0) {
    return {
      unifiedAnswer:
        'No specialist agents completed successfully for this mission. Review task errors in the execution timeline and retry.',
      executiveSummary: 'Mission completed with zero validated specialist outputs.',
      knowledgeRelationships: [],
      tokensEstimated: 0,
    };
  }

  try {
    const ai = getServerGeminiClient();
    const model = resolveGeminiModel();
    const digest = completedOutputs
      .map(
        (o) =>
          `### ${o.agentName} (confidence ${o.confidenceScore}%, verified evidence: ${o.verifiedEvidence.length})
Summary: ${o.summary}
Verified Evidence: ${o.verifiedEvidence.map((e) => `${e.sourceLabel}: ${e.observedFact}`).join(' | ') || 'None'}
Hypotheses: ${o.hypotheses.join(' | ') || 'None'}
Contradictions: ${o.contradictions.join(' | ') || 'None'}
Uncertainties: ${o.uncertainties.join(' | ') || 'None'}
Next Steps: ${o.recommendedNextSteps.join(' | ') || 'None'}`
      )
      .join('\n\n');

    const prompt = `Original User Objective: ${params.objective}
Human Approval Gate Flagged: ${params.requiresHumanApproval ? `YES (${params.approvalReason || 'Intrusive action'})` : 'NO'}

SPECIALIST RESULTS TO CORRELATE:
${digest}

Synthesize a single unified Commander response that:
1. Directly answers the user's objective by correlating all completed specialist findings.
2. Clearly separates Verified Evidence (only backed by concrete sources/artifacts) from Hypotheses and Uncertainties.
3. Calls out any contradictions or authorization requirements.
4. Extracts up to 6 clean knowledge relationships (sourceEntity -> relation -> targetEntity) grounded in this mission.`;

    const resp = await withGeminiTimeoutAndRetry(
      (abortSignal) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            abortSignal,
            systemInstruction:
              'You are GOD Commander inside GOD-X. Correlate specialist findings calmly, honestly, and accurately. Never fabricate observations or claim unimplemented actions.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                unifiedAnswer: { type: Type.STRING },
                executiveSummary: { type: Type.STRING },
                knowledgeRelationships: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      sourceEntity: { type: Type.STRING },
                      relation: { type: Type.STRING },
                      targetEntity: { type: Type.STRING },
                      evidenceBacked: { type: Type.BOOLEAN },
                      confidence: { type: Type.INTEGER },
                    },
                    required: ['sourceEntity', 'relation', 'targetEntity', 'evidenceBacked', 'confidence'],
                  },
                },
              },
              required: ['unifiedAnswer', 'executiveSummary', 'knowledgeRelationships'],
            },
          },
        }),
      { operationName: 'multi_agent_synthesis', signal: params.signal }
    );

    const parsed = safeParseJson<{
      unifiedAnswer?: string;
      executiveSummary?: string;
      knowledgeRelationships?: KnowledgeRelationshipDraft[];
    }>(resp.text, {});

    const rels: KnowledgeRelationshipDraft[] = (parsed.knowledgeRelationships || [])
      .slice(0, 6)
      .filter((r) => r && r.sourceEntity && r.relation && r.targetEntity)
      .map((r) => ({
        sourceEntity: String(r.sourceEntity).slice(0, 80),
        relation: String(r.relation).slice(0, 60),
        targetEntity: String(r.targetEntity).slice(0, 80),
        evidenceBacked: Boolean(r.evidenceBacked),
        confidence: Math.max(0, Math.min(100, Math.round(Number(r.confidence) || 60))),
      }));

    return {
      unifiedAnswer:
        (parsed.unifiedAnswer || '').trim().slice(0, 4000) ||
        completedOutputs.map((o) => `${o.agentName}: ${o.summary}`).join('\n\n'),
      executiveSummary:
        (parsed.executiveSummary || '').trim().slice(0, 600) ||
        completedOutputs[0].summary.slice(0, 320),
      knowledgeRelationships: rels,
      tokensEstimated: estimateTextTokens(prompt) + estimateTextTokens(resp.text || ''),
    };
  } catch {
    return {
      unifiedAnswer: completedOutputs.map((o) => `${o.agentName}: ${o.summary}`).join('\n\n'),
      executiveSummary: completedOutputs[0].summary.slice(0, 320),
      knowledgeRelationships: [],
      tokensEstimated: 0,
    };
  }
}

export async function runGodCommanderMission(
  input: ExecuteMissionInput
): Promise<AgentMissionRecord> {
  const startedMs = Date.now();
  const missionId =
    input.missionId && /^[a-zA-Z0-9_-]{3,80}$/.test(input.missionId)
      ? input.missionId
      : `mission-${startedMs}-${Math.random().toString(36).slice(2, 7)}`;
  const correlationId =
    input.correlationId && /^[a-zA-Z0-9_.:-]{3,128}$/.test(input.correlationId)
      ? input.correlationId
      : createCorrelationId('mission');

  const safety = validateMissionScopeAndSafety({
    objective: input.objective,
    targetScope: input.targetScope,
    authorizedScopeConfirmed: input.authorizedScopeConfirmed,
    requestedAgentIds: input.preferredAgentIds,
    emergencyStop: input.emergencyStop,
  });

  if (!safety.allowed) {
    throw new Error(safety.blockedReason || 'Mission blocked by GOD-X security policy.');
  }

  const registryMap = buildRegistryMap(input.customAgentSpecs);
  const enabledSet = new Set<string>(
    input.enabledAgentIds && input.enabledAgentIds.length > 0
      ? input.enabledAgentIds.filter((id) => registryMap.has(id))
      : Array.from(registryMap.values())
          .filter((s) => s.defaultEnabled)
          .map((s) => s.id)
  );

  if (enabledSet.size === 0) {
    throw new Error(
      'At least one specialist agent must be enabled in the Agent Marketplace before running a mission.'
    );
  }

  const budget: ExecutionBudget = {
    maxTotalTokens: Math.min(
      60_000,
      Math.max(4_000, input.budgetOverrides?.maxTotalTokens ?? DEFAULT_EXECUTION_BUDGET.maxTotalTokens)
    ),
    maxDurationMs: Math.min(
      120_000,
      Math.max(15_000, input.budgetOverrides?.maxDurationMs ?? DEFAULT_EXECUTION_BUDGET.maxDurationMs)
    ),
    maxSteps: Math.min(
      12,
      Math.max(1, input.budgetOverrides?.maxSteps ?? DEFAULT_EXECUTION_BUDGET.maxSteps)
    ),
    maxDelegationDepth: Math.min(
      3,
      Math.max(1, input.budgetOverrides?.maxDelegationDepth ?? DEFAULT_EXECUTION_BUDGET.maxDelegationDepth)
    ),
    maxConcurrentAgents: Math.min(
      5,
      Math.max(1, input.budgetOverrides?.maxConcurrentAgents ?? DEFAULT_EXECUTION_BUDGET.maxConcurrentAgents)
    ),
  };

  const timeline: MissionTimelineEvent[] = [
    {
      id: `tl-start-${startedMs}`,
      timestamp: new Date(startedMs).toISOString(),
      actor: 'GOD Commander',
      eventType: 'mission_started',
      message: `Initialized GOD-X v${MULTI_AGENT_ENGINE_VERSION} mission (correlationId=${correlationId}) with ${enabledSet.size} enabled specialist agent(s).`,
    },
  ];

  if (safety.requiresHumanApproval) {
    timeline.push({
      id: `tl-appr-${Date.now()}`,
      timestamp: new Date().toISOString(),
      actor: 'Security Policy Gate',
      eventType: 'approval_required',
      message:
        safety.approvalReason ||
        'Intrusive action detected; execution constrained to read-only analysis with human approval required.',
    });
  }

  const missionRecord: AgentMissionRecord = {
    id: missionId,
    userId: input.userId,
    objective: safety.sanitizedObjective,
    targetScope: String(input.targetScope || '').trim().slice(0, 180),
    authorizedScopeConfirmed: Boolean(input.authorizedScopeConfirmed),
    status: 'running',
    selectedAgents: [],
    planSteps: [],
    unifiedAnswer: '',
    executiveSummary: '',
    verifiedFactsCount: 0,
    hypothesesCount: 0,
    contradictionsCount: 0,
    overallConfidence: 0,
    budget,
    consumption: {
      estimatedTokensUsed: 0,
      elapsedMs: 0,
      stepsExecuted: 0,
      maxDepthReached: 1,
    },
    outputs: [],
    timeline,
    knowledgeRelationships: [],
    modelUsed: resolveGeminiModel(),
    createdAtMs: startedMs,
    updatedAtMs: startedMs,
  };

  const control: ActiveRunControl = {
    missionId,
    correlationId,
    userId: input.userId,
    status: 'running',
    paused: false,
    cancelled: false,
    abortController: new AbortController(),
    resumeResolvers: [],
    snapshot: missionRecord,
  };
  trackUserMission(input.userId, control);

  const enabledSpecs = Array.from(enabledSet)
    .map((id) => registryMap.get(id))
    .filter((s): s is SpecialistAgentSpec => Boolean(s));

  // Phase 1: Commander Planning (use deterministic plan directly when customStepExecutor is injected for offline testing)
  const planResult = input.customStepExecutor
    ? {
        steps: buildDeterministicFallbackPlan({
          objective: safety.sanitizedObjective,
          targetScope: missionRecord.targetScope,
          authorizedScopeConfirmed: missionRecord.authorizedScopeConfirmed,
          hasCodeArtifact: input.suppliedArtifactKind === 'code',
          hasLogArtifact: input.suppliedArtifactKind === 'logs',
          enabledAgentIds: enabledSet,
          preferredAgentIds: input.preferredAgentIds,
        }),
        tokensEstimated: 120,
      }
    : await createCommanderPlan({
        signal: control.abortController.signal,
        objective: safety.sanitizedObjective,
        targetScope: missionRecord.targetScope,
        authorizedScopeConfirmed: missionRecord.authorizedScopeConfirmed,
        suppliedArtifact: String(input.suppliedArtifact || '').slice(0, 8000),
        suppliedArtifactKind: input.suppliedArtifactKind,
        enabledSpecs,
        preferredAgentIds: input.preferredAgentIds,
        conversationContext: input.conversationContext,
        maxSteps: budget.maxSteps,
      });

  missionRecord.planSteps = planResult.steps;
  missionRecord.selectedAgents = Array.from(new Set(planResult.steps.map((s) => s.agentId)));
  missionRecord.consumption.estimatedTokensUsed += planResult.tokensEstimated;
  missionRecord.timeline.push({
    id: `tl-plan-${Date.now()}`,
    timestamp: new Date().toISOString(),
    actor: 'GOD Commander',
    eventType: 'plan_created',
    message: `Decomposed objective into ${planResult.steps.length} subtask(s) across: ${missionRecord.selectedAgents.join(', ')}.`,
  });

  // Group steps by parallelGroup so independent tasks run concurrently
  const waveNumbers = Array.from(new Set(planResult.steps.map((s) => s.parallelGroup))).sort(
    (a, b) => a - b
  );

  for (const wave of waveNumbers) {
    await waitIfPaused(control);
    if (control.cancelled) break;

    const budgetCheck = checkExecutionBudget({
      budget,
      estimatedTokensUsed: missionRecord.consumption.estimatedTokensUsed,
      elapsedMs: Date.now() - startedMs,
      stepsExecuted: missionRecord.consumption.stepsExecuted,
    });

    if (!budgetCheck.withinBudget) {
      missionRecord.timeline.push({
        id: `tl-budget-${Date.now()}`,
        timestamp: new Date().toISOString(),
        actor: 'Orchestrator Budget Guard',
        eventType: 'budget_warning',
        message: budgetCheck.reason || 'Execution budget reached; advancing to Commander synthesis.',
      });
      break;
    }

    const waveSteps = planResult.steps
      .filter((s) => s.parallelGroup === wave)
      .slice(0, budget.maxConcurrentAgents);

    for (const step of waveSteps) {
      missionRecord.timeline.push({
        id: `tl-disp-${step.taskId}-${Date.now()}`,
        timestamp: new Date().toISOString(),
        actor: 'GOD Commander',
        eventType: 'task_dispatched',
        message: `Dispatched wave ${wave} task to ${registryMap.get(step.agentId)?.name || step.agentId}.`,
      });
    }

    const waveOutputs = await Promise.all(
      waveSteps.map((step) => {
        const spec = registryMap.get(step.agentId)!;
        return executeSpecialistStep({
          missionId,
          correlationId,
          userId: input.userId,
          step,
          spec,
          delegatedBy: 'GOD Commander',
          delegationDepth: 1,
          targetScope: missionRecord.targetScope,
          authorizedScopeConfirmed: missionRecord.authorizedScopeConfirmed,
          suppliedArtifact: String(input.suppliedArtifact || '').slice(0, 8000),
          suppliedArtifactKind: input.suppliedArtifactKind,
          priorOutputs: missionRecord.outputs,
          enabledAgentIds: enabledSet,
          allowHandoff: budget.maxDelegationDepth >= 2,
          abortSignal: control.abortController.signal,
          stepTimeoutMs: input.stepTimeoutMs,
          customStepExecutor: input.customStepExecutor,
        });
      })
    );

    const pendingHandoffs: Array<{
      fromAgentId: string;
      fromAgentName: string;
      targetAgentId: string;
      reason: string;
      objective: string;
    }> = [];

    for (const out of waveOutputs) {
      missionRecord.outputs.push(out);
      missionRecord.consumption.stepsExecuted += 1;
      missionRecord.consumption.estimatedTokensUsed += out.estimatedTokens;
      missionRecord.consumption.elapsedMs = Date.now() - startedMs;
      missionRecord.timeline.push({
        id: `tl-done-${out.taskId}-${Date.now()}`,
        timestamp: out.completedAt,
        actor: out.agentName,
        eventType: out.status === 'completed' ? 'task_completed' : 'task_failed',
        message:
          out.status === 'completed'
            ? `Completed in ${out.durationMs}ms · ${out.verifiedEvidence.length} verified evidence item(s), ${out.hypotheses.length} hypothesis/es (confidence ${out.confidenceScore}%).`
            : `Failed: ${out.errorMessage || 'unknown error'}`,
      });

      if (out.status === 'completed' && out.handoffRequest) {
        pendingHandoffs.push({
          fromAgentId: out.agentId,
          fromAgentName: out.agentName,
          targetAgentId: out.handoffRequest.targetAgentId,
          reason: out.handoffRequest.reason,
          objective: out.handoffRequest.objective,
        });
      }
    }

    // Controlled Inter-Agent Handoffs (cycle + depth + budget guarded)
    for (const handoff of pendingHandoffs.slice(0, 2)) {
      await waitIfPaused(control);
      if (control.cancelled) break;

      const chain = ['commander', handoff.fromAgentId];
      const alreadyRanInMission = missionRecord.outputs.some(
        (o) => o.agentId === handoff.targetAgentId && o.status === 'completed'
      );
      const delegationGuard = checkDelegationSafety({
        chain: alreadyRanInMission ? [...chain, handoff.targetAgentId] : chain,
        targetAgentId: handoff.targetAgentId,
        enabledAgentIds: enabledSet,
        maxDepth: budget.maxDelegationDepth,
        stepsExecuted: missionRecord.consumption.stepsExecuted,
        maxSteps: budget.maxSteps,
      });

      const budgetCheckHandoff = checkExecutionBudget({
        budget,
        estimatedTokensUsed: missionRecord.consumption.estimatedTokensUsed,
        elapsedMs: Date.now() - startedMs,
        stepsExecuted: missionRecord.consumption.stepsExecuted,
      });

      if (!delegationGuard.allowed || !budgetCheckHandoff.withinBudget) {
        missionRecord.timeline.push({
          id: `tl-hblock-${Date.now()}`,
          timestamp: new Date().toISOString(),
          actor: 'Orchestrator Loop Guard',
          eventType: 'handoff_blocked',
          message: `Blocked handoff ${handoff.fromAgentName} -> ${handoff.targetAgentId}: ${delegationGuard.reason || budgetCheckHandoff.reason}`,
        });
        continue;
      }

      const targetSpec = registryMap.get(handoff.targetAgentId);
      if (!targetSpec) continue;
      if (
        targetSpec.id === 'recon_agent' &&
        (!missionRecord.targetScope || !missionRecord.authorizedScopeConfirmed)
      ) {
        continue;
      }

      missionRecord.timeline.push({
        id: `tl-htrig-${Date.now()}`,
        timestamp: new Date().toISOString(),
        actor: handoff.fromAgentName,
        eventType: 'handoff_triggered',
        message: `Requested peer analysis from ${targetSpec.name}: ${handoff.reason}`,
      });

      const handoffStep: CommanderPlanStep = {
        taskId: `handoff-${handoff.fromAgentId}-to-${targetSpec.id}`,
        agentId: targetSpec.id,
        objective: handoff.objective,
        parallelGroup: wave + 1,
        rationale: handoff.reason,
        requiresApproval: false,
      };

      const handoffOut = await executeSpecialistStep({
        missionId,
        correlationId,
        userId: input.userId,
        step: handoffStep,
        spec: targetSpec,
        delegatedBy: handoff.fromAgentName,
        delegationDepth: 2,
        targetScope: missionRecord.targetScope,
        authorizedScopeConfirmed: missionRecord.authorizedScopeConfirmed,
        suppliedArtifact: String(input.suppliedArtifact || '').slice(0, 8000),
        suppliedArtifactKind: input.suppliedArtifactKind,
        priorOutputs: missionRecord.outputs,
        enabledAgentIds: enabledSet,
        allowHandoff: false,
        abortSignal: control.abortController.signal,
        stepTimeoutMs: input.stepTimeoutMs,
        customStepExecutor: input.customStepExecutor,
      });

      missionRecord.outputs.push(handoffOut);
      if (!missionRecord.selectedAgents.includes(targetSpec.id)) {
        missionRecord.selectedAgents.push(targetSpec.id);
      }
      missionRecord.consumption.stepsExecuted += 1;
      missionRecord.consumption.maxDepthReached = Math.max(
        missionRecord.consumption.maxDepthReached,
        2
      );
      missionRecord.consumption.estimatedTokensUsed += handoffOut.estimatedTokens;
      missionRecord.consumption.elapsedMs = Date.now() - startedMs;
      missionRecord.timeline.push({
        id: `tl-hdone-${Date.now()}`,
        timestamp: handoffOut.completedAt,
        actor: handoffOut.agentName,
        eventType: handoffOut.status === 'completed' ? 'task_completed' : 'task_failed',
        message:
          handoffOut.status === 'completed'
            ? `Handoff analysis completed in ${handoffOut.durationMs}ms (confidence ${handoffOut.confidenceScore}%).`
            : `Handoff failed: ${handoffOut.errorMessage || 'unknown error'}`,
      });
    }
  }

  // Phase 3: Final Commander Synthesis
  if (control.cancelled) {
    missionRecord.status = 'cancelled';
    missionRecord.unifiedAnswer =
      'Mission was cancelled by the operator or Emergency Stop before final synthesis. Partial specialist outputs remain recorded below.';
    missionRecord.executiveSummary = 'Mission cancelled.';
  } else if (input.customStepExecutor) {
    const completed = missionRecord.outputs.filter((o) => o.status === 'completed');
    missionRecord.unifiedAnswer =
      completed.map((o) => `${o.agentName}: ${o.summary}`).join('\n') ||
      'No specialist agents completed.';
    missionRecord.executiveSummary = completed[0]?.summary || 'Mission completed.';
    const stats = summarizeMissionEvidenceStats(missionRecord.outputs);
    missionRecord.verifiedFactsCount = stats.verifiedFactsCount;
    missionRecord.hypothesesCount = stats.hypothesesCount;
    missionRecord.contradictionsCount = stats.contradictionsCount;
    missionRecord.overallConfidence = stats.overallConfidence;
    missionRecord.status = completed.length > 0 ? 'completed' : 'failed';
  } else {
    const synthesis = await synthesizeCommanderResult({
      signal: control.abortController.signal,
      objective: missionRecord.objective,
      outputs: missionRecord.outputs,
      requiresHumanApproval: safety.requiresHumanApproval,
      approvalReason: safety.approvalReason,
    });
    missionRecord.unifiedAnswer = synthesis.unifiedAnswer;
    missionRecord.executiveSummary = synthesis.executiveSummary;
    missionRecord.knowledgeRelationships = synthesis.knowledgeRelationships;
    missionRecord.consumption.estimatedTokensUsed += synthesis.tokensEstimated;

    const stats = summarizeMissionEvidenceStats(missionRecord.outputs);
    missionRecord.verifiedFactsCount = stats.verifiedFactsCount;
    missionRecord.hypothesesCount = stats.hypothesesCount;
    missionRecord.contradictionsCount = stats.contradictionsCount;
    missionRecord.overallConfidence = stats.overallConfidence;

    const anySucceeded = missionRecord.outputs.some((o) => o.status === 'completed');
    missionRecord.status = anySucceeded
      ? safety.requiresHumanApproval
        ? 'awaiting_approval'
        : 'completed'
      : 'failed';
  }

  // Synthesis can finish via its fallback after the operator cancels.
  if (control.cancelled && missionRecord.status !== 'cancelled') {
    missionRecord.status = 'cancelled';
    missionRecord.unifiedAnswer = 'Mission cancelled during synthesis.';
    missionRecord.executiveSummary = 'Mission cancelled.';
    missionRecord.knowledgeRelationships = [];
  }
  missionRecord.consumption.elapsedMs = Date.now() - startedMs;
  missionRecord.updatedAtMs = Date.now();
  control.status = missionRecord.status;
  missionRecord.timeline.push({
    id: `tl-finish-${Date.now()}`,
    timestamp: new Date().toISOString(),
    actor: 'GOD Commander',
    eventType: 'mission_completed',
    message: `Mission finished (${missionRecord.status}) · ${missionRecord.consumption.stepsExecuted} step(s), ~${missionRecord.consumption.estimatedTokensUsed} tokens, ${missionRecord.consumption.elapsedMs}ms.`,
  });

  return missionRecord;
}
