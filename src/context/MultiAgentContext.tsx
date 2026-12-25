import { apiFetch } from '../shared/apiFetch';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import { useGodWorkspace } from './GodWorkspaceContext';
import { useGinIntelligence } from './GinIntelligenceContext';
import {
  DEFAULT_EXECUTION_BUDGET,
  FUTURE_EXTERNAL_CONNECTORS,
  NATIVE_SPECIALIST_AGENTS,
  buildDeterministicFallbackPlan,
  summarizeMissionEvidenceStats,
  validateMissionScopeAndSafety,
} from '../shared/multiAgentLogic';
import type {
  AgentApprovalRecord,
  AgentMarketplaceConfigRecord,
  AgentMissionRecord,
  ApprovalStatus,
  ExecutionBudget,
  ExternalConnectorConfigRecord,
  ExternalConnectorId,
  KnowledgeRelationshipDraft,
  SpecialistAgentSpec,
  SpecialistCategory,
  SpecialistTaskOutput,
} from '../shared/multiAgentTypes';
import { GOD_CORE_MODEL } from '../shared/godCoreLogic';
import { createSafeId, sanitizeBoundedString } from '../shared/validation';

export interface ResolvedSpecialistAgent extends SpecialistAgentSpec {
  enabled: boolean;
  tokenBudget: number;
  timeoutMs: number;
  isCustom: boolean;
  runtimeState: 'idle' | 'running' | 'completed' | 'failed' | 'disabled';
  missionsCompleted: number;
}

export interface ExecuteMissionFormInput {
  objective: string;
  targetScope?: string;
  authorizedScopeConfirmed?: boolean;
  suppliedArtifact?: string;
  suppliedArtifactKind?: 'logs' | 'code' | 'telemetry' | 'notes';
  preferredAgentIds?: string[];
  budgetOverrides?: Partial<ExecutionBudget>;
}

export interface RegisterCustomAgentInput {
  agentId: string;
  name: string;
  role: string;
  category: SpecialistCategory;
  systemInstructions: string;
  toolPermissions: string[];
  tokenBudget: number;
  timeoutMs: number;
}

interface MultiAgentContextValue {
  specialists: ResolvedSpecialistAgent[];
  missions: AgentMissionRecord[];
  activeMissionId: string | null;
  setActiveMissionId: (missionId: string | null) => void;
  approvals: AgentApprovalRecord[];
  connectors: ExternalConnectorConfigRecord[];

  isExecutingMission: boolean;
  runningMissionId: string | null;
  missionError: string | null;
  clearMissionError: () => void;

  executeMission: (
    input: ExecuteMissionFormInput
  ) => Promise<{ ok: boolean; mission?: AgentMissionRecord; error?: string }>;
  controlRunningMission: (
    missionId: string,
    action: 'pause' | 'resume' | 'cancel'
  ) => Promise<{ ok: boolean; message: string }>;
  deleteMission: (missionId: string) => Promise<void>;

  toggleAgentEnabled: (agentId: string, enabled: boolean) => Promise<void>;
  updateAgentConfig: (
    agentId: string,
    updates: { tokenBudget: number; timeoutMs: number }
  ) => Promise<void>;
  registerCustomAgent: (
    input: RegisterCustomAgentInput
  ) => Promise<{ ok: boolean; error?: string }>;
  deleteCustomAgent: (agentId: string) => Promise<void>;

  decideApproval: (approvalId: string, status: ApprovalStatus) => Promise<void>;

  saveConnectorPolicy: (
    connectorId: ExternalConnectorId,
    updates: { endpointUrl: string; scopeAllowlist: string[] }
  ) => Promise<{ ok: boolean; error?: string }>;
  checkConnectorHealth: (
    connectorId: ExternalConnectorId
  ) => Promise<{ ok: boolean; status: string; summary: string }>;
  revokeConnector: (connectorId: ExternalConnectorId) => Promise<void>;

  promoteRelationshipToKnowledgeGraph: (
    rel: KnowledgeRelationshipDraft,
    missionObjective: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

const MultiAgentContext = createContext<MultiAgentContextValue | null>(null);

function tsToMillis(val: unknown, fallback: number): number {
  if (val instanceof Timestamp) return val.toMillis();
  if (
    val &&
    typeof val === 'object' &&
    'seconds' in val &&
    typeof (val as { seconds: unknown }).seconds === 'number'
  ) {
    return (val as { seconds: number }).seconds * 1000;
  }
  if (typeof val === 'number') return val;
  return fallback;
}

const PREVIEW_SEED_NOW = 1796100000000;

function createDefaultConnectorRecords(userId: string): ExternalConnectorConfigRecord[] {
  return FUTURE_EXTERNAL_CONNECTORS.map((spec) => ({
    id: spec.id,
    userId,
    connectorId: spec.id,
    status: 'NOT_CONNECTED',
    endpointUrl: '',
    authMode: spec.authProtocol,
    scopeAllowlist: [],
    humanApprovalRequired: true,
    lastHealthCheckAt: '',
    lastHealthSummary: spec.deploymentReadinessNote,
    updatedAtMs: PREVIEW_SEED_NOW,
  }));
}

function createPreviewSeedMission(): AgentMissionRecord {
  const missionId = 'mission_preview_m1_demo';
  const startedIso = new Date(PREVIEW_SEED_NOW - 45_000).toISOString();
  const doneIso = new Date(PREVIEW_SEED_NOW - 38_000).toISOString();
  const outputs: SpecialistTaskOutput[] = [
    {
      id: 'out_preview_research',
      missionId,
      taskId: 'step-1-research_agent',
      agentId: 'research_agent',
      agentName: 'Research Agent',
      objective: 'Verify public advisories for OpenSSH and Express authentication middleware hardening.',
      status: 'completed',
      parallelGroup: 1,
      delegatedBy: 'GOD Commander',
      delegationDepth: 1,
      startedAt: startedIso,
      completedAt: doneIso,
      durationMs: 2420,
      estimatedTokens: 1180,
      summary:
        'Preview baseline demonstrating how Research Agent grounds public advisory references separately from analytical hypotheses.',
      verifiedEvidence: [
        {
          id: 'ev-preview-1',
          sourceLabel: 'OWASP Authentication Cheat Sheet',
          sourceType: 'google_search_grounding',
          uri: 'https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html',
          observedFact:
            'OWASP recommends verifying token signatures server-side, enforcing rate limits, and avoiding client-exposed secrets.',
          verified: true,
          timestamp: doneIso,
        },
      ],
      hypotheses: [
        'Unthrottled authentication endpoints may face credential-stuffing spikes during public release windows.',
      ],
      contradictions: [],
      uncertainties: [
        'Preview session uses local illustrative output; sign in with Google to run live Gemini grounded web research.',
      ],
      recommendedNextSteps: [
        'Confirm per-UID rate limiting and verified JWT validation across all backend routes.',
      ],
      confidenceScore: 78,
      toolsUsed: ['web_research_grounding'],
      handoffRequest: null,
    },
    {
      id: 'out_preview_security',
      missionId,
      taskId: 'step-2-security_agent',
      agentId: 'security_agent',
      agentName: 'Security Agent',
      objective: 'Classify authentication risk and identify required human authorization gates.',
      status: 'completed',
      parallelGroup: 1,
      delegatedBy: 'GOD Commander',
      delegationDepth: 1,
      startedAt: startedIso,
      completedAt: doneIso,
      durationMs: 2180,
      estimatedTokens: 1040,
      summary:
        'Defensive triage confirms read-only advisory review requires zero intrusive infrastructure actions; any IP block or host isolation remains gated behind human approval.',
      verifiedEvidence: [
        {
          id: 'ev-preview-2',
          sourceLabel: 'GOD-X Policy Gate',
          sourceType: 'user_supplied_artifact',
          observedFact:
            'Zero-trust policy enforces allowUnrestrictedShell=false and mandatory approval for state-changing infrastructure actions.',
          verified: true,
          timestamp: doneIso,
        },
      ],
      hypotheses: [
        'Correlating Sentinel heartbeat anomalies with failed auth spikes improves incident triage speed.',
      ],
      contradictions: [],
      uncertainties: ['No live Sentinel log file was attached to this preview mission.'],
      recommendedNextSteps: [
        'Attach real server auth logs when running a live Security Agent triage mission.',
      ],
      confidenceScore: 81,
      toolsUsed: ['sentinel_fleet_read', 'log_analyzer'],
      handoffRequest: null,
    },
    {
      id: 'out_preview_evidence',
      missionId,
      taskId: 'step-3-evidence_agent',
      agentId: 'evidence_agent',
      agentName: 'Evidence Agent',
      objective: 'Cross-validate Research and Security outputs, preserve provenance, and check contradictions.',
      status: 'completed',
      parallelGroup: 2,
      delegatedBy: 'GOD Commander',
      delegationDepth: 1,
      startedAt: doneIso,
      completedAt: doneIso,
      durationMs: 1350,
      estimatedTokens: 780,
      summary:
        'Validated 2 concrete provenance citations and confirmed zero contradictions between Research Agent and Security Agent findings.',
      verifiedEvidence: [
        {
          id: 'ev-preview-3',
          sourceLabel: 'Evidence Agent Cross-Check',
          sourceType: 'agent_cross_check',
          observedFact:
            'All claims lacking direct source provenance remained strictly isolated under hypotheses.',
          verified: true,
          timestamp: doneIso,
        },
      ],
      hypotheses: [],
      contradictions: [],
      uncertainties: ['Sign in with Google for live multi-agent Gemini execution against your workspace data.'],
      recommendedNextSteps: ['Promote verified relationships into the Knowledge Graph when relevant.'],
      confidenceScore: 84,
      toolsUsed: ['evidence_cross_validator'],
      handoffRequest: null,
    },
  ];

  const stats = summarizeMissionEvidenceStats(outputs);
  return {
    id: missionId,
    userId: 'preview_operator',
    objective:
      'Audit authentication middleware hardening guidance and classify defensive monitoring controls (Preview Demo Mission)',
    targetScope: '',
    authorizedScopeConfirmed: false,
    status: 'completed',
    selectedAgents: ['research_agent', 'security_agent', 'evidence_agent'],
    planSteps: [
      {
        taskId: 'step-1-research_agent',
        agentId: 'research_agent',
        objective: 'Verify public advisories for authentication middleware hardening.',
        parallelGroup: 1,
        rationale: 'Gather grounded public reference standards.',
        requiresApproval: false,
      },
      {
        taskId: 'step-2-security_agent',
        agentId: 'security_agent',
        objective: 'Classify defensive controls and human-approval boundaries.',
        parallelGroup: 1,
        rationale: 'Evaluate defensive triage posture in parallel with research.',
        requiresApproval: false,
      },
      {
        taskId: 'step-3-evidence_agent',
        agentId: 'evidence_agent',
        objective: 'Cross-validate peer outputs and separate facts from hypotheses.',
        parallelGroup: 2,
        rationale: 'Wave 2 verification step after concurrent wave 1 specialists finish.',
        requiresApproval: false,
      },
    ],
    unifiedAnswer:
      'GOD Commander coordinated Research Agent and Security Agent in parallel (Wave 1), followed by Evidence Agent validation (Wave 2).\n\nVerified Findings: OWASP authentication guidance requires server-side JWT signature verification, sliding-window rate limiting, and zero browser exposure of privileged tokens. GOD-X policy enforces human approval before any active infrastructure containment.\n\nNote: This is an illustrative Preview Session mission. Sign in with Google to run live Gemini-orchestrated specialist agents.',
    executiveSummary:
      'Parallel Wave 1 (Research + Security) and Wave 2 (Evidence) completed with 3 verified provenance items and 0 contradictions (Preview Mode).',
    verifiedFactsCount: stats.verifiedFactsCount,
    hypothesesCount: stats.hypothesesCount,
    contradictionsCount: stats.contradictionsCount,
    overallConfidence: stats.overallConfidence,
    budget: DEFAULT_EXECUTION_BUDGET,
    consumption: {
      estimatedTokensUsed: 3000,
      elapsedMs: 5950,
      stepsExecuted: 3,
      maxDepthReached: 1,
    },
    outputs,
    timeline: [
      {
        id: 'tl-prev-1',
        timestamp: startedIso,
        actor: 'GOD Commander',
        eventType: 'mission_started',
        message: 'Initialized GOD-X v0.8.0 multi-agent mission (Preview Demo).',
      },
      {
        id: 'tl-prev-2',
        timestamp: startedIso,
        actor: 'GOD Commander',
        eventType: 'plan_created',
        message: 'Created 2-wave execution plan: Wave 1 [Research, Security] -> Wave 2 [Evidence].',
      },
      {
        id: 'tl-prev-3',
        timestamp: doneIso,
        actor: 'GOD Commander',
        eventType: 'mission_completed',
        message: 'Mission finished (completed) · 3 steps, ~3000 tokens, 5950ms.',
      },
    ],
    knowledgeRelationships: [
      {
        sourceEntity: 'GOD-X Auth Middleware',
        relation: 'enforces',
        targetEntity: 'Server-Side JWT Verification',
        evidenceBacked: true,
        confidence: 88,
      },
      {
        sourceEntity: 'GOD-X Policy Gate',
        relation: 'requires_approval_for',
        targetEntity: 'Active Host Isolation',
        evidenceBacked: true,
        confidence: 92,
      },
    ],
    modelUsed: GOD_CORE_MODEL,
    createdAtMs: PREVIEW_SEED_NOW - 45_000,
    updatedAtMs: PREVIEW_SEED_NOW - 38_000,
  };
}

export const MultiAgentProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { firebaseUser, bootstrapReadyUid, profile, recordAuditEvent } = useGodWorkspace();
  const { addKnowledgeNode } = useGinIntelligence();

  const [configRecords, setConfigRecords] = useState<AgentMarketplaceConfigRecord[]>([]);
  const [missions, setMissions] = useState<AgentMissionRecord[]>([createPreviewSeedMission()]);
  const [storedOutputs, setStoredOutputs] = useState<SpecialistTaskOutput[]>([]);
  const [activeMissionId, setActiveMissionId] = useState<string | null>('mission_preview_m1_demo');
  const [approvals, setApprovals] = useState<AgentApprovalRecord[]>([]);
  const [connectorRecords, setConnectorRecords] = useState<ExternalConnectorConfigRecord[]>(
    createDefaultConnectorRecords('preview_operator')
  );
  const [persistedConnectorIds, setPersistedConnectorIds] = useState<Set<string>>(new Set());

  const [isExecutingMission, setIsExecutingMission] = useState(false);
  const [runningMissionId, setRunningMissionId] = useState<string | null>(null);
  const [runningAgentIds, setRunningAgentIds] = useState<Set<string>>(new Set());
  const [missionError, setMissionError] = useState<string | null>(null);

  const clearMissionError = useCallback(() => setMissionError(null), []);

  // Sync Firestore collections when authenticated
  useEffect(() => {
    if (!firebaseUser || bootstrapReadyUid !== firebaseUser.uid) {
      if (!firebaseUser) {
        setConfigRecords([]);
        setMissions([createPreviewSeedMission()]);
        setStoredOutputs([]);
        setActiveMissionId('mission_preview_m1_demo');
        setApprovals([]);
        setConnectorRecords(createDefaultConnectorRecords('preview_operator'));
        setPersistedConnectorIds(new Set());
      }
      return;
    }

    const uid = firebaseUser.uid;
    const unsubs: Array<() => void> = [];

    // 1. Agent Marketplace Configs
    const cfgPath = `users/${uid}/agentConfigs`;
    const cfgQuery = query(collection(db, cfgPath), where('userId', '==', uid));
    unsubs.push(
      onSnapshot(
        cfgQuery,
        (snap) => {
          const list: AgentMarketplaceConfigRecord[] = snap.docs.map((d) => {
            const data = d.data();
            return {
              id: d.id,
              userId: String(data.userId || uid),
              agentId: String(data.agentId || d.id),
              name: String(data.name || d.id),
              role: String(data.role || ''),
              category: (data.category as SpecialistCategory) || 'intelligence',
              enabled: Boolean(data.enabled),
              tokenBudget: Number(data.tokenBudget) || 4000,
              timeoutMs: Number(data.timeoutMs) || 25000,
              toolPermissions: Array.isArray(data.toolPermissions)
                ? data.toolPermissions.map(String)
                : [],
              systemInstructions: String(data.systemInstructions || ''),
              isCustom: Boolean(data.isCustom),
              updatedAtMs: tsToMillis(data.updatedAt, Date.now()),
            };
          });
          setConfigRecords(list);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, cfgPath)
      )
    );

    // 2. Agent Missions
    const missionPath = `users/${uid}/agentMissions`;
    const missionQuery = query(collection(db, missionPath), where('userId', '==', uid));
    unsubs.push(
      onSnapshot(
        missionQuery,
        (snap) => {
          const list: AgentMissionRecord[] = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                userId: String(data.userId || uid),
                objective: String(data.objective || ''),
                targetScope: String(data.targetScope || ''),
                authorizedScopeConfirmed: Boolean(data.authorizedScopeConfirmed),
                status: (data.status as AgentMissionRecord['status']) || 'completed',
                selectedAgents: Array.isArray(data.selectedAgents)
                  ? data.selectedAgents.map(String)
                  : [],
                planSteps: [],
                unifiedAnswer: String(data.unifiedAnswer || ''),
                executiveSummary: String(data.executiveSummary || ''),
                verifiedFactsCount: Number(data.verifiedFactsCount) || 0,
                hypothesesCount: Number(data.hypothesesCount) || 0,
                contradictionsCount: Number(data.contradictionsCount) || 0,
                overallConfidence: Number(data.overallConfidence) || 0,
                budget: DEFAULT_EXECUTION_BUDGET,
                consumption: {
                  estimatedTokensUsed: Number(data.estimatedTokensUsed) || 0,
                  elapsedMs: Number(data.elapsedMs) || 0,
                  stepsExecuted: Number(data.stepsExecuted) || 0,
                  maxDepthReached: 1,
                },
                outputs: [],
                timeline: Array.isArray(data.timelineSummary)
                  ? data.timelineSummary.map((t: Record<string, unknown>, idx: number) => ({
                      id: String(t.id || `tl-${idx}`),
                      timestamp: String(t.timestamp || new Date().toISOString()),
                      actor: String(t.actor || 'GOD Commander'),
                      eventType:
                        (t.eventType as AgentMissionRecord['timeline'][number]['eventType']) ||
                        'mission_completed',
                      message: String(t.message || ''),
                    }))
                  : [],
                knowledgeRelationships: Array.isArray(data.knowledgeRelationships)
                  ? (data.knowledgeRelationships as KnowledgeRelationshipDraft[])
                  : [],
                modelUsed: String(data.modelUsed || GOD_CORE_MODEL),
                createdAtMs: tsToMillis(data.createdAt, Date.now()),
                updatedAtMs: tsToMillis(data.updatedAt, Date.now()),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs);
          setMissions(list);
          setActiveMissionId((prev) =>
            prev && list.some((m) => m.id === prev) ? prev : list[0]?.id || null
          );
        },
        (err) => handleFirestoreError(err, OperationType.LIST, missionPath)
      )
    );

    // 3. Agent Outputs
    const outPath = `users/${uid}/agentOutputs`;
    const outQuery = query(collection(db, outPath), where('userId', '==', uid));
    unsubs.push(
      onSnapshot(
        outQuery,
        (snap) => {
          const list: SpecialistTaskOutput[] = snap.docs.map((d) => {
            const data = d.data();
            const createdIso = new Date(tsToMillis(data.createdAt, Date.now())).toISOString();
            return {
              id: d.id,
              missionId: String(data.missionId || ''),
              taskId: String(data.taskId || d.id),
              agentId: String(data.agentId || ''),
              agentName: String(data.agentName || data.agentId || ''),
              objective: '',
              status: (data.status as SpecialistTaskOutput['status']) || 'completed',
              parallelGroup: 1,
              delegatedBy: String(data.delegatedBy || 'GOD Commander'),
              delegationDepth: Number(data.delegationDepth) || 1,
              startedAt: createdIso,
              completedAt: createdIso,
              durationMs: Number(data.durationMs) || 0,
              estimatedTokens: Number(data.estimatedTokens) || 0,
              summary: String(data.summary || ''),
              verifiedEvidence: Array.isArray(data.verifiedEvidence)
                ? data.verifiedEvidence
                : [],
              hypotheses: Array.isArray(data.hypotheses) ? data.hypotheses.map(String) : [],
              contradictions: Array.isArray(data.contradictions)
                ? data.contradictions.map(String)
                : [],
              uncertainties: Array.isArray(data.uncertainties)
                ? data.uncertainties.map(String)
                : [],
              recommendedNextSteps: Array.isArray(data.recommendedNextSteps)
                ? data.recommendedNextSteps.map(String)
                : [],
              confidenceScore: Number(data.confidenceScore) || 0,
              toolsUsed: Array.isArray(data.toolsUsed) ? data.toolsUsed.map(String) : [],
              handoffRequest: null,
            };
          });
          setStoredOutputs(list);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, outPath)
      )
    );

    // 4. Human Approvals
    const apprPath = `users/${uid}/agentApprovals`;
    const apprQuery = query(collection(db, apprPath), where('userId', '==', uid));
    unsubs.push(
      onSnapshot(
        apprQuery,
        (snap) => {
          const list: AgentApprovalRecord[] = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                userId: String(data.userId || uid),
                missionId: String(data.missionId || ''),
                agentId: String(data.agentId || ''),
                operationSummary: String(data.operationSummary || ''),
                targetScope: String(data.targetScope || ''),
                status: (data.status as ApprovalStatus) || 'pending',
                riskLevel: (data.riskLevel === 'high' ? 'high' : 'medium') as 'medium' | 'high',
                createdAtMs: tsToMillis(data.createdAt, Date.now()),
                decidedAtMs: tsToMillis(data.updatedAt, Date.now()),
              };
            })
            .sort((a, b) => b.createdAtMs - a.createdAtMs);
          setApprovals(list);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, apprPath)
      )
    );

    // 5. External Connectors
    const connPath = `users/${uid}/externalConnectors`;
    const connQuery = query(collection(db, connPath), where('userId', '==', uid));
    unsubs.push(
      onSnapshot(
        connQuery,
        (snap) => {
          const byId = new Map<string, ExternalConnectorConfigRecord>();
          for (const def of createDefaultConnectorRecords(uid)) {
            byId.set(def.connectorId, def);
          }
          const persistedIds = new Set<string>();
          for (const d of snap.docs) {
            const data = d.data();
            const cid = String(data.connectorId || d.id) as ExternalConnectorId;
            if (byId.has(cid)) {
              persistedIds.add(cid);
              byId.set(cid, {
                id: cid,
                userId: uid,
                connectorId: cid,
                status: data.status === 'REVOKED' ? 'REVOKED' : 'NOT_CONNECTED',
                endpointUrl: String(data.endpointUrl || ''),
                authMode: String(data.authMode || byId.get(cid)!.authMode),
                scopeAllowlist: Array.isArray(data.scopeAllowlist)
                  ? data.scopeAllowlist.map(String)
                  : [],
                humanApprovalRequired: true,
                lastHealthCheckAt: String(data.lastHealthCheckAt || ''),
                lastHealthSummary: String(data.lastHealthSummary || byId.get(cid)!.lastHealthSummary),
                updatedAtMs: tsToMillis(data.updatedAt, Date.now()),
              });
            }
          }
          setConnectorRecords(Array.from(byId.values()));
          setPersistedConnectorIds(persistedIds);
        },
        (err) => handleFirestoreError(err, OperationType.LIST, connPath)
      )
    );

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [firebaseUser, bootstrapReadyUid]);

  // Hydrate Firestore missions with their persisted outputs
  const hydratedMissions = useMemo(() => {
    if (!firebaseUser) return missions;
    const outputsByMission = new Map<string, SpecialistTaskOutput[]>();
    for (const out of storedOutputs) {
      const arr = outputsByMission.get(out.missionId) || [];
      arr.push(out);
      outputsByMission.set(out.missionId, arr);
    }
    return missions.map((m) => ({
      ...m,
      outputs:
        m.outputs.length > 0 ? m.outputs : outputsByMission.get(m.id) || [],
    }));
  }, [firebaseUser, missions, storedOutputs]);

  // Merge native + custom specialists with user marketplace configs and runtime status
  const specialists = useMemo<ResolvedSpecialistAgent[]>(() => {
    const configById = new Map<string, AgentMarketplaceConfigRecord>();
    for (const cfg of configRecords) {
      configById.set(cfg.agentId, cfg);
    }

    const completedCounts = new Map<string, number>();
    const lastStatus = new Map<string, SpecialistTaskOutput['status']>();
    for (const mission of hydratedMissions) {
      for (const out of mission.outputs) {
        if (out.status === 'completed') {
          completedCounts.set(out.agentId, (completedCounts.get(out.agentId) || 0) + 1);
        }
        if (!lastStatus.has(out.agentId)) {
          lastStatus.set(out.agentId, out.status);
        }
      }
    }

    const resolved: ResolvedSpecialistAgent[] = NATIVE_SPECIALIST_AGENTS.map((spec) => {
      const cfg = configById.get(spec.id);
      const enabled = cfg ? cfg.enabled : spec.defaultEnabled;
      const runtimeState: ResolvedSpecialistAgent['runtimeState'] = !enabled
        ? 'disabled'
        : runningAgentIds.has(spec.id)
          ? 'running'
          : lastStatus.get(spec.id) === 'failed'
            ? 'failed'
            : (completedCounts.get(spec.id) || 0) > 0
              ? 'completed'
              : 'idle';

      return {
        ...spec,
        enabled,
        tokenBudget: cfg ? cfg.tokenBudget : spec.defaultTokenBudget,
        timeoutMs: cfg ? cfg.timeoutMs : spec.defaultTimeoutMs,
        systemInstructions: cfg?.systemInstructions || spec.systemInstructions,
        isCustom: false,
        runtimeState,
        missionsCompleted: completedCounts.get(spec.id) || 0,
      };
    });

    const nativeIds = new Set(NATIVE_SPECIALIST_AGENTS.map((a) => a.id));
    for (const cfg of configRecords) {
      if (!nativeIds.has(cfg.agentId) && cfg.isCustom) {
        const runtimeState: ResolvedSpecialistAgent['runtimeState'] = !cfg.enabled
          ? 'disabled'
          : runningAgentIds.has(cfg.agentId)
            ? 'running'
            : (completedCounts.get(cfg.agentId) || 0) > 0
              ? 'completed'
              : 'idle';
        resolved.push({
          id: cfg.agentId,
          name: cfg.name,
          role: cfg.role,
          category: cfg.category,
          milestoneTier: 'custom_registered',
          description: cfg.role,
          systemInstructions: cfg.systemInstructions,
          toolPermissions: cfg.toolPermissions,
          inputSchemaSummary: '{ objective, targetScope?, suppliedArtifact? }',
          outputSchemaSummary:
            '{ summary, verifiedEvidence[], hypotheses[], uncertainties[], recommendedNextSteps[], confidenceScore }',
          requiresScopeAuthorization: false,
          requiresHumanApprovalForIntrusive: true,
          defaultEnabled: true,
          defaultTokenBudget: cfg.tokenBudget,
          defaultTimeoutMs: cfg.timeoutMs,
          enabled: cfg.enabled,
          tokenBudget: cfg.tokenBudget,
          timeoutMs: cfg.timeoutMs,
          isCustom: true,
          runtimeState,
          missionsCompleted: completedCounts.get(cfg.agentId) || 0,
        });
      }
    }

    return resolved;
  }, [configRecords, hydratedMissions, runningAgentIds]);

  const executeMission = useCallback(
    async (
      input: ExecuteMissionFormInput
    ): Promise<{ ok: boolean; mission?: AgentMissionRecord; error?: string }> => {
      setMissionError(null);

      const safety = validateMissionScopeAndSafety({
        objective: input.objective,
        targetScope: input.targetScope,
        authorizedScopeConfirmed: input.authorizedScopeConfirmed,
        requestedAgentIds: input.preferredAgentIds,
        emergencyStop: profile.emergencyStop,
      });

      if (!safety.allowed) {
        const msg = safety.blockedReason || 'Mission blocked by GOD-X security policy.';
        setMissionError(msg);
        await recordAuditEvent({
          action: 'MULTI_AGENT_MISSION_BLOCKED',
          category: 'agents',
          severity: 'warning',
          summary: sanitizeBoundedString(msg, 300),
        });
        return { ok: false, error: msg };
      }

      const enabledAgents = specialists.filter((s) => s.enabled);
      if (enabledAgents.length === 0) {
        const msg =
          'Enable at least one specialist agent in the Agent Marketplace before launching a mission.';
        setMissionError(msg);
        return { ok: false, error: msg };
      }

      const missionId = createSafeId('mission');
      const selectedHint =
        input.preferredAgentIds && input.preferredAgentIds.length > 0
          ? input.preferredAgentIds
          : enabledAgents.slice(0, 3).map((s) => s.id);

      setIsExecutingMission(true);
      setRunningMissionId(missionId);
      setRunningAgentIds(new Set(selectedHint));

      try {
        // Preview Mode: transparent deterministic local orchestration (never fakes live network/server access)
        if (!firebaseUser) {
          const enabledIds = new Set(enabledAgents.map((a) => a.id));
          const planSteps = buildDeterministicFallbackPlan({
            objective: safety.sanitizedObjective,
            targetScope: input.targetScope,
            authorizedScopeConfirmed: input.authorizedScopeConfirmed,
            hasCodeArtifact:
              input.suppliedArtifactKind === 'code' && Boolean(input.suppliedArtifact?.trim()),
            hasLogArtifact:
              input.suppliedArtifactKind === 'logs' && Boolean(input.suppliedArtifact?.trim()),
            enabledAgentIds: enabledIds,
            preferredAgentIds: input.preferredAgentIds,
          });

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const specById = new Map(specialists.map((s) => [s.id, s]));

          const previewOutputs: SpecialistTaskOutput[] = planSteps.map((step, idx) => {
            const spec = specById.get(step.agentId);
            const hasArtifact = Boolean(input.suppliedArtifact?.trim());
            return {
              id: createSafeId(`out_${step.agentId}`),
              missionId,
              taskId: step.taskId,
              agentId: step.agentId,
              agentName: spec?.name || step.agentId,
              objective: step.objective,
              status: 'completed',
              parallelGroup: step.parallelGroup,
              delegatedBy: 'GOD Commander',
              delegationDepth: 1,
              startedAt: nowIso,
              completedAt: nowIso,
              durationMs: 420 + idx * 180,
              estimatedTokens: 640 + idx * 140,
              summary: `[Preview Mode] ${spec?.name || step.agentId} decomposed the assigned objective under least-privilege tools (${(spec?.toolPermissions || []).join(', ') || 'read_only'}). Sign in with Google to run live Gemini multi-agent reasoning and grounded search.`,
              verifiedEvidence: hasArtifact
                ? [
                    {
                      id: createSafeId('ev'),
                      sourceLabel: `Supplied ${input.suppliedArtifactKind || 'artifact'}`,
                      sourceType: 'user_supplied_artifact',
                      observedFact: `Operator supplied ${input.suppliedArtifact!.trim().split('\n').length} line(s) of ${input.suppliedArtifactKind || 'artifact'} for inspection.`,
                      verified: true,
                      timestamp: nowIso,
                    },
                  ]
                : [],
              hypotheses: [
                `${spec?.name || step.agentId} preview triage requires live Gemini execution after Google Sign-In to collect grounded web/CVE/DNS evidence.`,
              ],
              contradictions: [],
              uncertainties: [
                'Running in local Preview Session — no external network probes or live Gemini API calls were executed.',
              ],
              recommendedNextSteps: [
                'Sign in with Google to invoke the live server-side GOD Commander orchestrator (/api/agents/missions/execute).',
              ],
              confidenceScore: hasArtifact ? 62 : 45,
              toolsUsed: spec?.toolPermissions.slice(0, 2) || ['preview_planner'],
              handoffRequest: null,
            };
          });

          const stats = summarizeMissionEvidenceStats(previewOutputs);
          const previewMission: AgentMissionRecord = {
            id: missionId,
            userId: 'preview_operator',
            objective: safety.sanitizedObjective,
            targetScope: (input.targetScope || '').trim().slice(0, 180),
            authorizedScopeConfirmed: Boolean(input.authorizedScopeConfirmed),
            status: safety.requiresHumanApproval ? 'awaiting_approval' : 'completed',
            selectedAgents: Array.from(new Set(planSteps.map((s) => s.agentId))),
            planSteps,
            unifiedAnswer: `GOD Commander staged ${planSteps.length} specialist task(s) across ${new Set(planSteps.map((s) => s.parallelGroup)).size} execution wave(s) in Preview Mode.\n\nActive Specialists: ${planSteps.map((s) => specById.get(s.agentId)?.name || s.agentId).join(', ')}.${safety.requiresHumanApproval ? `\n\nHuman Approval Gate: ${safety.approvalReason}` : ''}\n\nSign in with Google to execute live Gemini orchestration, grounded public research, and Firestore persistence.`,
            executiveSummary: `Preview plan executed across ${planSteps.length} specialist(s) with safety validation enforced.`,
            verifiedFactsCount: stats.verifiedFactsCount,
            hypothesesCount: stats.hypothesesCount,
            contradictionsCount: stats.contradictionsCount,
            overallConfidence: stats.overallConfidence,
            budget: { ...DEFAULT_EXECUTION_BUDGET, ...(input.budgetOverrides || {}) },
            consumption: {
              estimatedTokensUsed: previewOutputs.reduce((s, o) => s + o.estimatedTokens, 0),
              elapsedMs: 1120,
              stepsExecuted: previewOutputs.length,
              maxDepthReached: 1,
            },
            outputs: previewOutputs,
            timeline: [
              {
                id: createSafeId('tl'),
                timestamp: nowIso,
                actor: 'GOD Commander',
                eventType: 'mission_started',
                message: `Initialized preview mission (${missionId}).`,
              },
              {
                id: createSafeId('tl'),
                timestamp: nowIso,
                actor: 'GOD Commander',
                eventType: 'plan_created',
                message: `Delegated ${planSteps.length} task(s): ${planSteps.map((s) => s.agentId).join(', ')}.`,
              },
              ...(safety.requiresHumanApproval
                ? [
                    {
                      id: createSafeId('tl'),
                      timestamp: nowIso,
                      actor: 'Security Policy Gate',
                      eventType: 'approval_required' as const,
                      message:
                        safety.approvalReason ||
                        'Intrusive action queued for explicit human approval.',
                    },
                  ]
                : []),
              {
                id: createSafeId('tl'),
                timestamp: nowIso,
                actor: 'GOD Commander',
                eventType: 'mission_completed',
                message: `Preview mission completed (${previewOutputs.length} steps).`,
              },
            ],
            knowledgeRelationships: input.targetScope
              ? [
                  {
                    sourceEntity: input.targetScope.trim().slice(0, 80),
                    relation: 'evaluated_by',
                    targetEntity: 'GOD Commander v0.8',
                    evidenceBacked: false,
                    confidence: 55,
                  },
                ]
              : [],
            modelUsed: `${GOD_CORE_MODEL} (preview-local)`,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };

          setMissions((prev) => [previewMission, ...prev]);
          setActiveMissionId(previewMission.id);

          if (safety.requiresHumanApproval) {
            const appr: AgentApprovalRecord = {
              id: createSafeId('appr'),
              userId: 'preview_operator',
              missionId: previewMission.id,
              agentId: 'security_agent',
              operationSummary: sanitizeBoundedString(
                `Approve scoped follow-up action for: ${safety.sanitizedObjective}`,
                380
              ),
              targetScope: previewMission.targetScope || 'Declared workspace scope',
              status: 'pending',
              riskLevel: 'high',
              createdAtMs: nowMs,
            };
            setApprovals((prev) => [appr, ...prev]);
          }

          await recordAuditEvent({
            action: 'MULTI_AGENT_MISSION_PREVIEW',
            category: 'agents',
            severity: safety.requiresHumanApproval ? 'warning' : 'info',
            summary: sanitizeBoundedString(
              `Preview mission planned across ${previewMission.selectedAgents.join(', ')}`,
              300
            ),
          });

          return { ok: true, mission: previewMission };
        }

        // Live Authenticated Mode: invoke server-side GOD Commander API
        const idToken = await firebaseUser.getIdToken();
        const customAgentSpecs = enabledAgents
          .filter((a) => a.isCustom)
          .map((a) => ({
            id: a.id,
            name: a.name,
            role: a.role,
            category: a.category,
            milestoneTier: a.milestoneTier,
            description: a.description,
            systemInstructions: a.systemInstructions,
            toolPermissions: a.toolPermissions,
            inputSchemaSummary: a.inputSchemaSummary,
            outputSchemaSummary: a.outputSchemaSummary,
            requiresScopeAuthorization: a.requiresScopeAuthorization,
            requiresHumanApprovalForIntrusive: true,
            defaultEnabled: true,
            defaultTokenBudget: a.tokenBudget,
            defaultTimeoutMs: a.timeoutMs,
          }));

        const resp = await apiFetch('/api/agents/missions/execute', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            missionId,
            objective: safety.sanitizedObjective,
            targetScope: input.targetScope || '',
            authorizedScopeConfirmed: Boolean(input.authorizedScopeConfirmed),
            suppliedArtifact: input.suppliedArtifact || '',
            suppliedArtifactKind: input.suppliedArtifactKind,
            preferredAgentIds: input.preferredAgentIds,
            enabledAgentIds: enabledAgents.map((a) => a.id),
            customAgentSpecs,
            budgetOverrides: input.budgetOverrides,
            emergencyStop: profile.emergencyStop,
          }),
        });

        const data = await resp.json();
        if (!resp.ok || !data.mission) {
          const errMsg = data?.error || `Mission failed with HTTP ${resp.status}`;
          setMissionError(errMsg);
          return { ok: false, error: errMsg };
        }

        const liveMission = data.mission as AgentMissionRecord;
        const uid = firebaseUser.uid;

        // Persist Mission to Firestore matching AgentMission schema verbatim
        const missionDocPath = `users/${uid}/agentMissions/${liveMission.id}`;
        try {
          await setDoc(doc(db, missionDocPath), {
            id: liveMission.id,
            userId: uid,
            objective: sanitizeBoundedString(liveMission.objective, 1500),
            targetScope: sanitizeBoundedString(liveMission.targetScope || '', 180),
            authorizedScopeConfirmed: Boolean(liveMission.authorizedScopeConfirmed),
            status: liveMission.status,
            selectedAgents: liveMission.selectedAgents.slice(0, 12),
            unifiedAnswer: sanitizeBoundedString(liveMission.unifiedAnswer || '', 4500),
            executiveSummary: sanitizeBoundedString(liveMission.executiveSummary || '', 700),
            verifiedFactsCount: Math.max(0, Math.min(500, Math.round(liveMission.verifiedFactsCount))),
            hypothesesCount: Math.max(0, Math.min(500, Math.round(liveMission.hypothesesCount))),
            contradictionsCount: Math.max(0, Math.min(500, Math.round(liveMission.contradictionsCount))),
            overallConfidence: Math.max(0, Math.min(100, Number(liveMission.overallConfidence) || 0)),
            estimatedTokensUsed: Math.max(
              0,
              Math.min(200000, Math.round(liveMission.consumption.estimatedTokensUsed))
            ),
            elapsedMs: Math.max(0, Math.min(600000, Math.round(liveMission.consumption.elapsedMs))),
            stepsExecuted: Math.max(0, Math.min(50, Math.round(liveMission.consumption.stepsExecuted))),
            modelUsed: sanitizeBoundedString(liveMission.modelUsed || GOD_CORE_MODEL, 64),
            knowledgeRelationships: (liveMission.knowledgeRelationships || []).slice(0, 12),
            timelineSummary: (liveMission.timeline || []).slice(0, 40),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, missionDocPath);
        }

        // Persist each immutable SpecialistTaskOutput
        for (const out of liveMission.outputs.slice(0, 12)) {
          const safeOutId = createSafeId('out');
          const outDocPath = `users/${uid}/agentOutputs/${safeOutId}`;
          try {
            await setDoc(doc(db, outDocPath), {
              id: safeOutId,
              userId: uid,
              missionId: liveMission.id,
              taskId: sanitizeBoundedString(out.taskId || safeOutId, 128),
              agentId: sanitizeBoundedString(out.agentId, 64),
              agentName: sanitizeBoundedString(out.agentName, 80),
              status: out.status,
              delegatedBy: sanitizeBoundedString(out.delegatedBy || 'GOD Commander', 80),
              delegationDepth: Math.max(1, Math.min(5, Math.round(out.delegationDepth || 1))),
              durationMs: Math.max(0, Math.min(600000, Math.round(out.durationMs || 0))),
              estimatedTokens: Math.max(0, Math.min(100000, Math.round(out.estimatedTokens || 0))),
              summary: sanitizeBoundedString(out.summary || 'Completed.', 2200),
              verifiedEvidence: (out.verifiedEvidence || []).slice(0, 15),
              hypotheses: (out.hypotheses || []).slice(0, 12),
              contradictions: (out.contradictions || []).slice(0, 8),
              uncertainties: (out.uncertainties || []).slice(0, 8),
              recommendedNextSteps: (out.recommendedNextSteps || []).slice(0, 8),
              confidenceScore: Math.max(0, Math.min(100, Number(out.confidenceScore) || 0)),
              toolsUsed: (out.toolsUsed || []).slice(0, 12),
              createdAt: serverTimestamp(),
            });
          } catch (err) {
            handleFirestoreError(err, OperationType.CREATE, outDocPath);
          }
        }

        // Persist human approval gate if flagged
        if (liveMission.status === 'awaiting_approval') {
          const apprId = createSafeId('appr');
          const apprDocPath = `users/${uid}/agentApprovals/${apprId}`;
          try {
            await setDoc(doc(db, apprDocPath), {
              id: apprId,
              userId: uid,
              missionId: liveMission.id,
              agentId: liveMission.selectedAgents[0] || 'security_agent',
              operationSummary: sanitizeBoundedString(
                `Approve scoped follow-up action for: ${liveMission.objective}`,
                400
              ),
              targetScope: sanitizeBoundedString(liveMission.targetScope || 'Workspace scope', 180),
              status: 'pending',
              riskLevel: 'high',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } catch (err) {
            handleFirestoreError(err, OperationType.CREATE, apprDocPath);
          }
        }

        setMissions((prev) => [liveMission, ...prev.filter((m) => m.id !== liveMission.id)]);
        setActiveMissionId(liveMission.id);

        await recordAuditEvent({
          action: 'MULTI_AGENT_MISSION_EXECUTED',
          category: 'agents',
          severity: liveMission.status === 'awaiting_approval' ? 'warning' : 'info',
          summary: sanitizeBoundedString(
            `GOD Commander mission (${liveMission.status}): ${liveMission.selectedAgents.join(', ')} (${liveMission.verifiedFactsCount} verified evidence)`,
            300
          ),
        });

        return { ok: true, mission: liveMission };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected mission execution error.';
        setMissionError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsExecutingMission(false);
        setRunningMissionId(null);
        setRunningAgentIds(new Set());
      }
    },
    [firebaseUser, profile.emergencyStop, recordAuditEvent, specialists]
  );

  const controlRunningMission = useCallback(
    async (
      missionId: string,
      action: 'pause' | 'resume' | 'cancel'
    ): Promise<{ ok: boolean; message: string }> => {
      if (!firebaseUser) {
        setMissions((prev) =>
          prev.map((m) =>
            m.id === missionId
              ? {
                  ...m,
                  status:
                    action === 'pause'
                      ? 'paused'
                      : action === 'resume'
                        ? 'running'
                        : 'cancelled',
                }
              : m
          )
        );
        return { ok: true, message: `Preview mission ${action}d.` };
      }

      try {
        const idToken = await firebaseUser.getIdToken();
        const resp = await apiFetch(`/api/agents/missions/${encodeURIComponent(missionId)}/control`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ action }),
        });
        const data = await resp.json();
        return {
          ok: Boolean(resp.ok && data.ok),
          message: data.message || data.error || 'Updated mission state.',
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : 'Failed to control mission.',
        };
      }
    },
    [firebaseUser]
  );

  const deleteMission = useCallback(
    async (missionId: string) => {
      setMissions((prev) => prev.filter((m) => m.id !== missionId));
      setActiveMissionId((prev) => (prev === missionId ? null : prev));
      if (!firebaseUser) return;
      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentMissions/${missionId}`;
      try {
        await deleteDoc(doc(db, path));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [firebaseUser]
  );

  const toggleAgentEnabled = useCallback(
    async (agentId: string, enabled: boolean) => {
      const target = specialists.find((s) => s.id === agentId);
      if (!target) return;

      if (!firebaseUser) {
        setConfigRecords((prev) => {
          const exists = prev.some((c) => c.agentId === agentId);
          if (exists) {
            return prev.map((c) =>
              c.agentId === agentId ? { ...c, enabled, updatedAtMs: Date.now() } : c
            );
          }
          return [
            ...prev,
            {
              id: agentId,
              userId: 'preview_operator',
              agentId,
              name: target.name,
              role: target.role,
              category: target.category,
              enabled,
              tokenBudget: target.tokenBudget,
              timeoutMs: target.timeoutMs,
              toolPermissions: target.toolPermissions,
              systemInstructions: target.systemInstructions,
              isCustom: target.isCustom,
              updatedAtMs: Date.now(),
            },
          ];
        });
        return;
      }

      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentConfigs/${agentId}`;
      const existing = configRecords.find((c) => c.agentId === agentId);
      try {
        if (existing) {
          await updateDoc(doc(db, path), {
            enabled,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(doc(db, path), {
            id: agentId,
            userId: uid,
            agentId,
            name: sanitizeBoundedString(target.name, 80),
            role: sanitizeBoundedString(target.role, 160),
            category: target.category,
            enabled,
            tokenBudget: Math.max(500, Math.min(20000, Math.round(target.tokenBudget))),
            timeoutMs: Math.max(5000, Math.min(90000, Math.round(target.timeoutMs))),
            toolPermissions: target.toolPermissions.slice(0, 12),
            systemInstructions: sanitizeBoundedString(target.systemInstructions, 2000),
            isCustom: target.isCustom,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await recordAuditEvent({
          action: enabled ? 'AGENT_ENABLED' : 'AGENT_DISABLED',
          category: 'agents',
          severity: 'info',
          summary: `${target.name} (${agentId}) ${enabled ? 'enabled' : 'disabled'} in Agent Marketplace.`,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
      }
    },
    [configRecords, firebaseUser, recordAuditEvent, specialists]
  );

  const updateAgentConfig = useCallback(
    async (agentId: string, updates: { tokenBudget: number; timeoutMs: number }) => {
      const target = specialists.find((s) => s.id === agentId);
      if (!target) return;
      const tokenBudget = Math.max(500, Math.min(20000, Math.round(updates.tokenBudget)));
      const timeoutMs = Math.max(5000, Math.min(90000, Math.round(updates.timeoutMs)));

      if (!firebaseUser) {
        setConfigRecords((prev) => {
          const exists = prev.some((c) => c.agentId === agentId);
          if (exists) {
            return prev.map((c) =>
              c.agentId === agentId
                ? { ...c, tokenBudget, timeoutMs, updatedAtMs: Date.now() }
                : c
            );
          }
          return [
            ...prev,
            {
              id: agentId,
              userId: 'preview_operator',
              agentId,
              name: target.name,
              role: target.role,
              category: target.category,
              enabled: target.enabled,
              tokenBudget,
              timeoutMs,
              toolPermissions: target.toolPermissions,
              systemInstructions: target.systemInstructions,
              isCustom: target.isCustom,
              updatedAtMs: Date.now(),
            },
          ];
        });
        return;
      }

      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentConfigs/${agentId}`;
      const existing = configRecords.find((c) => c.agentId === agentId);
      try {
        if (existing) {
          await updateDoc(doc(db, path), {
            tokenBudget,
            timeoutMs,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(doc(db, path), {
            id: agentId,
            userId: uid,
            agentId,
            name: sanitizeBoundedString(target.name, 80),
            role: sanitizeBoundedString(target.role, 160),
            category: target.category,
            enabled: target.enabled,
            tokenBudget,
            timeoutMs,
            toolPermissions: target.toolPermissions.slice(0, 12),
            systemInstructions: sanitizeBoundedString(target.systemInstructions, 2000),
            isCustom: target.isCustom,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
      }
    },
    [configRecords, firebaseUser, specialists]
  );

  const registerCustomAgent = useCallback(
    async (input: RegisterCustomAgentInput): Promise<{ ok: boolean; error?: string }> => {
      const cleanId = input.agentId
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .slice(0, 64);
      if (!cleanId || cleanId.length < 2) {
        return { ok: false, error: 'Agent ID must contain at least 2 alphanumeric characters.' };
      }
      if (specialists.some((s) => s.id === cleanId)) {
        return { ok: false, error: `An agent with ID "${cleanId}" is already registered.` };
      }
      const name = sanitizeBoundedString(input.name, 80);
      const role = sanitizeBoundedString(input.role, 160);
      const instructions = sanitizeBoundedString(input.systemInstructions, 2000);
      if (!name || !role || instructions.length < 10) {
        return {
          ok: false,
          error: 'Name, role, and system instructions (min 10 chars) are required.',
        };
      }

      const tokenBudget = Math.max(500, Math.min(20000, Math.round(input.tokenBudget || 3500)));
      const timeoutMs = Math.max(5000, Math.min(90000, Math.round(input.timeoutMs || 22000)));
      const toolPermissions =
        input.toolPermissions.length > 0
          ? input.toolPermissions.slice(0, 12)
          : ['knowledge_graph_read'];

      if (!firebaseUser) {
        setConfigRecords((prev) => [
          ...prev,
          {
            id: cleanId,
            userId: 'preview_operator',
            agentId: cleanId,
            name,
            role,
            category: input.category,
            enabled: true,
            tokenBudget,
            timeoutMs,
            toolPermissions,
            systemInstructions: instructions,
            isCustom: true,
            updatedAtMs: Date.now(),
          },
        ]);
        return { ok: true };
      }

      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentConfigs/${cleanId}`;
      try {
        await setDoc(doc(db, path), {
          id: cleanId,
          userId: uid,
          agentId: cleanId,
          name,
          role,
          category: input.category,
          enabled: true,
          tokenBudget,
          timeoutMs,
          toolPermissions,
          systemInstructions: instructions,
          isCustom: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        await recordAuditEvent({
          action: 'CUSTOM_AGENT_REGISTERED',
          category: 'agents',
          severity: 'info',
          summary: `Registered custom specialist "${name}" (${cleanId}) in Agent Marketplace.`,
        });
        return { ok: true };
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
        return { ok: false, error: 'Failed to save custom specialist agent.' };
      }
    },
    [firebaseUser, recordAuditEvent, specialists]
  );

  const deleteCustomAgent = useCallback(
    async (agentId: string) => {
      setConfigRecords((prev) => prev.filter((c) => !(c.agentId === agentId && c.isCustom)));
      if (!firebaseUser) return;
      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentConfigs/${agentId}`;
      try {
        await deleteDoc(doc(db, path));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [firebaseUser]
  );

  const decideApproval = useCallback(
    async (approvalId: string, status: ApprovalStatus) => {
      setApprovals((prev) =>
        prev.map((a) => (a.id === approvalId ? { ...a, status, decidedAtMs: Date.now() } : a))
      );
      if (!firebaseUser) return;
      const uid = firebaseUser.uid;
      const path = `users/${uid}/agentApprovals/${approvalId}`;
      try {
        await updateDoc(doc(db, path), {
          status,
          updatedAt: serverTimestamp(),
        });
        await recordAuditEvent({
          action: `AGENT_APPROVAL_${status.toUpperCase()}`,
          category: 'agents',
          severity: status === 'approved' ? 'warning' : 'info',
          summary: `Operator marked approval ${approvalId} as "${status}".`,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [firebaseUser, recordAuditEvent]
  );

  const saveConnectorPolicy = useCallback(
    async (
      connectorId: ExternalConnectorId,
      updates: { endpointUrl: string; scopeAllowlist: string[] }
    ): Promise<{ ok: boolean; error?: string }> => {
      const spec = FUTURE_EXTERNAL_CONNECTORS.find((c) => c.id === connectorId);
      if (!spec) return { ok: false, error: 'Unknown connector.' };

      const endpointUrl = sanitizeBoundedString(updates.endpointUrl, 240);
      if (endpointUrl && !/^https:\/\/[a-zA-Z0-9.-]+/.test(endpointUrl)) {
        return { ok: false, error: 'Connector endpoint URL must use HTTPS when specified.' };
      }
      const allowlist = updates.scopeAllowlist
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 20);

      if (!firebaseUser) {
        setConnectorRecords((prev) =>
          prev.map((c) =>
            c.connectorId === connectorId
              ? {
                  ...c,
                  endpointUrl,
                  scopeAllowlist: allowlist,
                  status: 'NOT_CONNECTED',
                  updatedAtMs: Date.now(),
                }
              : c
          )
        );
        return { ok: true };
      }

      const uid = firebaseUser.uid;
      const path = `users/${uid}/externalConnectors/${connectorId}`;
      const existing = connectorRecords.find((c) => c.connectorId === connectorId);
      try {
        if (persistedConnectorIds.has(connectorId)) {
          await updateDoc(doc(db, path), {
            endpointUrl,
            scopeAllowlist: allowlist,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(doc(db, path), {
            id: connectorId,
            userId: uid,
            connectorId,
            status: existing?.status === 'REVOKED' ? 'REVOKED' : 'NOT_CONNECTED',
            endpointUrl,
            authMode: sanitizeBoundedString(spec.authProtocol, 120),
            scopeAllowlist: allowlist,
            humanApprovalRequired: true,
            lastHealthCheckAt: existing?.lastHealthCheckAt || '',
            lastHealthSummary: sanitizeBoundedString(
              existing?.lastHealthSummary || spec.deploymentReadinessNote,
              400
            ),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await recordAuditEvent({
          action: 'EXTERNAL_CONNECTOR_POLICY_SAVED',
          category: 'integrations',
          severity: 'info',
          summary: `Updated policy for ${spec.name} (status remains NOT_CONNECTED).`,
        });
        return { ok: true };
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
        return { ok: false, error: 'Could not save connector policy.' };
      }
    },
    [connectorRecords, firebaseUser, persistedConnectorIds, recordAuditEvent]
  );

  const checkConnectorHealth = useCallback(
    async (
      connectorId: ExternalConnectorId
    ): Promise<{ ok: boolean; status: string; summary: string }> => {
      const spec = FUTURE_EXTERNAL_CONNECTORS.find((c) => c.id === connectorId);
      if (!spec) {
        return { ok: false, status: 'NOT_CONNECTED', summary: 'Unknown connector.' };
      }

      let summary = `${spec.name} is NOT CONNECTED. External nodes are not deployed in v0.8; all specialist intelligence runs natively inside GOD-X.`;
      let checkedAt = new Date().toISOString();

      if (firebaseUser) {
        try {
          const idToken = await firebaseUser.getIdToken();
          const resp = await apiFetch(`/api/agents/connectors/${connectorId}/health`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
          });
          const data = await resp.json();
          if (resp.ok && data.summary) {
            summary = String(data.summary);
            checkedAt = String(data.checkedAt || checkedAt);
          }
        } catch {
          // Honest fallback remains NOT_CONNECTED
        }
      }

      setConnectorRecords((prev) =>
        prev.map((c) =>
          c.connectorId === connectorId
            ? {
                ...c,
                status: c.status === 'REVOKED' ? 'REVOKED' : 'NOT_CONNECTED',
                lastHealthCheckAt: checkedAt,
                lastHealthSummary: sanitizeBoundedString(summary, 400),
                updatedAtMs: Date.now(),
              }
            : c
        )
      );

      await recordAuditEvent({
        action: 'EXTERNAL_CONNECTOR_HEALTH_CHECK',
        category: 'integrations',
        severity: 'info',
        summary: `${spec.name} health probe confirmed NOT_CONNECTED.`,
      });

      return { ok: true, status: 'NOT_CONNECTED', summary };
    },
    [firebaseUser, recordAuditEvent]
  );

  const revokeConnector = useCallback(
    async (connectorId: ExternalConnectorId) => {
      const spec = FUTURE_EXTERNAL_CONNECTORS.find((c) => c.id === connectorId);
      if (!spec) return;
      const nowIso = new Date().toISOString();
      const summary = `${spec.name} policy revoked by operator. Outbound connections remain disabled.`;

      setConnectorRecords((prev) =>
        prev.map((c) =>
          c.connectorId === connectorId
            ? {
                ...c,
                status: 'REVOKED',
                lastHealthCheckAt: nowIso,
                lastHealthSummary: summary,
                updatedAtMs: Date.now(),
              }
            : c
        )
      );

      if (firebaseUser) {
        const uid = firebaseUser.uid;
        const path = `users/${uid}/externalConnectors/${connectorId}`;
        const existing = connectorRecords.find((c) => c.connectorId === connectorId);
        try {
          if (persistedConnectorIds.has(connectorId)) {
            await updateDoc(doc(db, path), {
              status: 'REVOKED',
              lastHealthCheckAt: nowIso,
              lastHealthSummary: summary,
              updatedAt: serverTimestamp(),
            });
          } else {
            await setDoc(doc(db, path), {
              id: connectorId,
              userId: uid,
              connectorId,
              status: 'REVOKED',
              endpointUrl: existing?.endpointUrl || '',
              authMode: sanitizeBoundedString(spec.authProtocol, 120),
              scopeAllowlist: [],
              humanApprovalRequired: true,
              lastHealthCheckAt: nowIso,
              lastHealthSummary: summary,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, path);
        }
      }

      await recordAuditEvent({
        action: 'EXTERNAL_CONNECTOR_REVOKED',
        category: 'integrations',
        severity: 'warning',
        summary,
      });
    },
    [connectorRecords, firebaseUser, persistedConnectorIds, recordAuditEvent]
  );

  const promoteRelationshipToKnowledgeGraph = useCallback(
    async (
      rel: KnowledgeRelationshipDraft,
      missionObjective: string
    ): Promise<{ ok: boolean; error?: string }> => {
      const res = await addKnowledgeNode({
        label: rel.sourceEntity,
        entityType: 'concept',
        claim: `${rel.sourceEntity} ${rel.relation} ${rel.targetEntity} (from GOD Commander mission: ${missionObjective.slice(0, 140)})`,
        sourceTitle: rel.evidenceBacked
          ? 'GOD-X v0.8 Multi-Agent Verified Finding'
          : 'GOD-X v0.8 Multi-Agent Hypothesis',
        sourceUri: '',
        confidenceScore: rel.evidenceBacked ? rel.confidence : Math.min(60, rel.confidence),
      });
      return { ok: res.ok, error: res.error };
    },
    [addKnowledgeNode]
  );

  const value = useMemo<MultiAgentContextValue>(
    () => ({
      specialists,
      missions: hydratedMissions,
      activeMissionId,
      setActiveMissionId,
      approvals,
      connectors: connectorRecords,
      isExecutingMission,
      runningMissionId,
      missionError,
      clearMissionError,
      executeMission,
      controlRunningMission,
      deleteMission,
      toggleAgentEnabled,
      updateAgentConfig,
      registerCustomAgent,
      deleteCustomAgent,
      decideApproval,
      saveConnectorPolicy,
      checkConnectorHealth,
      revokeConnector,
      promoteRelationshipToKnowledgeGraph,
    }),
    [
      specialists,
      hydratedMissions,
      activeMissionId,
      approvals,
      connectorRecords,
      isExecutingMission,
      runningMissionId,
      missionError,
      clearMissionError,
      executeMission,
      controlRunningMission,
      deleteMission,
      toggleAgentEnabled,
      updateAgentConfig,
      registerCustomAgent,
      deleteCustomAgent,
      decideApproval,
      saveConnectorPolicy,
      checkConnectorHealth,
      revokeConnector,
      promoteRelationshipToKnowledgeGraph,
    ]
  );

  return <MultiAgentContext.Provider value={value}>{children}</MultiAgentContext.Provider>;
};

export function useMultiAgent(): MultiAgentContextValue {
  const ctx = useContext(MultiAgentContext);
  if (!ctx) {
    throw new Error('useMultiAgent must be used inside MultiAgentProvider');
  }
  return ctx;
}
