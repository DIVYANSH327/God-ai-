import { FreefallDiagnostics } from '../components/FreefallDiagnostics';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Loader2,
  Network,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Trash2,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import { useMultiAgent } from '../context/MultiAgentContext';
import {
  DEFAULT_EXECUTION_BUDGET,
  MILESTONE_1_CORE_AGENT_IDS,
} from '../shared/multiAgentLogic';
import {
  MULTI_AGENT_ENGINE_VERSION,
  type KnowledgeRelationshipDraft,
  type SpecialistTaskOutput,
} from '../shared/multiAgentTypes';

function formatStatusLabel(status: string): { label: string; colorClass: string } {
  switch (status) {
    case 'completed':
      return { label: 'Completed', colorClass: 'text-emerald-400' };
    case 'running':
      return { label: 'Running', colorClass: 'text-blue-400' };
    case 'paused':
      return { label: 'Paused', colorClass: 'text-amber-300' };
    case 'awaiting_approval':
      return { label: 'Awaiting Approval', colorClass: 'text-amber-300' };
    case 'failed':
      return { label: 'Failed', colorClass: 'text-red-400' };
    case 'cancelled':
      return { label: 'Cancelled', colorClass: 'text-slate-400' };
    default:
      return { label: 'Queued', colorClass: 'text-slate-400' };
  }
}

export const AgentCommandView: React.FC = () => {
  const { firebaseUser, profile, setActiveSection } = useGodWorkspace();
  const {
    specialists,
    missions,
    activeMissionId,
    setActiveMissionId,
    approvals,
    isExecutingMission,
    runningMissionId,
    missionError,
    clearMissionError,
    executeMission,
    controlRunningMission,
    deleteMission,
    decideApproval,
    promoteRelationshipToKnowledgeGraph,
  } = useMultiAgent();

  const [objective, setObjective] = useState('');
  const [targetScope, setTargetScope] = useState('');
  const [authorizedScopeConfirmed, setAuthorizedScopeConfirmed] = useState(false);
  const [artifactKind, setArtifactKind] = useState<'logs' | 'code' | 'telemetry' | 'notes'>('logs');
  const [suppliedArtifact, setSuppliedArtifact] = useState('');
  const [showArtifactBox, setShowArtifactBox] = useState(false);
  const [showBudgetBox, setShowBudgetBox] = useState(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([
    ...MILESTONE_1_CORE_AGENT_IDS,
  ]);
  const [maxTotalTokens, setMaxTotalTokens] = useState(DEFAULT_EXECUTION_BUDGET.maxTotalTokens);
  const [maxSteps, setMaxSteps] = useState(DEFAULT_EXECUTION_BUDGET.maxSteps);
  const [maxDelegationDepth, setMaxDelegationDepth] = useState(
    DEFAULT_EXECUTION_BUDGET.maxDelegationDepth
  );

  const [detailTab, setDetailTab] = useState<'synthesis' | 'outputs' | 'evidence' | 'timeline'>(
    'synthesis'
  );
  const [controlFeedback, setControlFeedback] = useState<string | null>(null);
  const [promotedKeys, setPromotedKeys] = useState<Set<string>>(new Set());

  const enabledSpecialists = useMemo(
    () => specialists.filter((s) => s.enabled),
    [specialists]
  );

  const activeMission = useMemo(
    () => missions.find((m) => m.id === activeMissionId) || missions[0] || null,
    [missions, activeMissionId]
  );

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals]
  );

  const togglePreferredAgent = (agentId: string) => {
    setSelectedAgentIds((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]
    );
  };

  const applyMilestone1Preset = () => {
    const enabledSet = new Set(enabledSpecialists.map((s) => s.id));
    setSelectedAgentIds(MILESTONE_1_CORE_AGENT_IDS.filter((id) => enabledSet.has(id)));
  };

  const handleLaunchMission = async (e: React.FormEvent) => {
    e.preventDefault();
    clearMissionError();
    setControlFeedback(null);

    const res = await executeMission({
      objective,
      targetScope,
      authorizedScopeConfirmed,
      suppliedArtifact: showArtifactBox ? suppliedArtifact : '',
      suppliedArtifactKind: showArtifactBox ? artifactKind : undefined,
      preferredAgentIds: selectedAgentIds.length > 0 ? selectedAgentIds : undefined,
      budgetOverrides: {
        maxTotalTokens,
        maxSteps,
        maxDelegationDepth,
      },
    });

    if (res.ok) {
      setObjective('');
      setDetailTab('synthesis');
    }
  };

  const handleControl = async (action: 'pause' | 'resume' | 'cancel') => {
    const targetId = runningMissionId || activeMission?.id;
    if (!targetId) return;
    const res = await controlRunningMission(targetId, action);
    setControlFeedback(res.message);
  };

  const handlePromoteRelation = async (rel: KnowledgeRelationshipDraft) => {
    if (!activeMission) return;
    const key = `${rel.sourceEntity}|${rel.relation}|${rel.targetEntity}`;
    const res = await promoteRelationshipToKnowledgeGraph(rel, activeMission.objective);
    if (res.ok) {
      setPromotedKeys((prev) => new Set(prev).add(key));
    }
  };

  const allVerifiedEvidence = useMemo(() => {
    if (!activeMission) return [];
    return activeMission.outputs.flatMap((o) =>
      o.verifiedEvidence.map((ev) => ({ ...ev, agentName: o.agentName }))
    );
  }, [activeMission]);

  const allHypotheses = useMemo(() => {
    if (!activeMission) return [];
    return activeMission.outputs.flatMap((o) =>
      o.hypotheses.map((h) => ({ text: h, agentName: o.agentName }))
    );
  }, [activeMission]);

  const allContradictions = useMemo(() => {
    if (!activeMission) return [];
    return activeMission.outputs.flatMap((o) =>
      o.contradictions.map((c) => ({ text: c, agentName: o.agentName }))
    );
  }, [activeMission]);

  return (
    <div className="space-y-8">
      {/* Header & Runtime Summary */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400 tabular-nums">
            <span>GOD-X v{MULTI_AGENT_ENGINE_VERSION} Native Multi-Agent Engine</span>
            <span aria-hidden="true">·</span>
            <span>{enabledSpecialists.length} / {specialists.length} Specialists Enabled</span>
            <span aria-hidden="true">·</span>
            <span>{missions.length} Mission{missions.length === 1 ? '' : 's'} Logged</span>
          </div>
          <h1 className="text-2xl font-bold text-white font-display">
            GOD Commander &amp; Agent Command Center
          </h1>
          <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
            Decompose multi-domain research, defensive security triage, and source-code review into
            coordinated specialist waves. Every finding strictly separates verified evidence from
            hypotheses, with loop prevention, token budgets, and human approval gates.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setActiveSection('agent_marketplace')}
            className="px-3.5 py-2 text-xs font-medium bg-[#121722] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Open Agent Marketplace
          </button>
          <button
            type="button"
            onClick={() => setActiveSection('integrations')}
            className="px-3.5 py-2 text-xs font-medium bg-[#121722] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            External Connectors (0 Connected)
          </button>
        </div>
      </div>

      {firebaseUser && <FreefallDiagnostics key={firebaseUser.uid} user={firebaseUser} />}

      {/* Pending Human Approval Queue (shown only when approvals exist) */}
      {pendingApprovals.length > 0 && (
        <section
          aria-label="Pending human approvals"
          className="rounded-xl bg-amber-950/20 border border-amber-500/30 p-5 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-amber-200 flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
              <span>Human Approval Queue ({pendingApprovals.length} Pending)</span>
            </h2>
            <span className="text-xs font-mono text-amber-300/80">
              Intrusive actions remain blocked until explicitly authorized
            </span>
          </div>
          <div className="divide-y divide-amber-500/15">
            {pendingApprovals.map((appr) => (
              <div
                key={appr.id}
                className="py-3 first:pt-1 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="text-sm text-white font-medium">{appr.operationSummary}</p>
                  <p className="text-xs font-mono text-slate-400">
                    Scope: {appr.targetScope || 'Workspace'} · Agent: {appr.agentId} · Risk:{' '}
                    {appr.riskLevel}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => decideApproval(appr.id, 'approved')}
                    className="px-3 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Approve Action
                  </button>
                  <button
                    type="button"
                    onClick={() => decideApproval(appr.id, 'rejected')}
                    className="px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-red-950/60 border border-white/[0.1] text-slate-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Main Split: Mission Composer (Left) + Mission Inspector (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left Column: GOD Commander Mission Composer & History */}
        <div className="xl:col-span-5 space-y-6">
          <form
            onSubmit={handleLaunchMission}
            className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-5"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-white">Dispatch Commander Mission</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  {firebaseUser
                    ? 'Live Gemini Commander orchestration + Firestore audit'
                    : 'Preview Session (local deterministic planner; sign in for live Gemini)'}
                </p>
              </div>
              <button
                type="button"
                onClick={applyMilestone1Preset}
                className="text-xs font-medium text-blue-400 hover:text-blue-300 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Milestone 1 Core Trio
              </button>
            </div>

            {missionError && (
              <div
                role="alert"
                className="rounded-lg bg-red-950/35 border border-red-500/30 p-3 text-xs text-red-200 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{missionError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="commander-objective" className="block text-xs font-medium text-slate-300">
                Mission Objective
              </label>
              <textarea
                id="commander-objective"
                rows={3}
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
                placeholder="e.g., Research CVE-2024-3094 advisories, triage our SSH auth logs for anomalies, and review our JWT middleware snippet for security flaws..."
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500/60"
              />
            </div>

            {/* Specialist Routing Selector */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">
                  Preferred Specialists ({selectedAgentIds.length || 'Auto'})
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedAgentIds([])}
                  className="text-xs text-slate-500 hover:text-slate-300 cursor-pointer"
                >
                  Auto-route
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {enabledSpecialists.map((agent) => {
                  const selected = selectedAgentIds.includes(agent.id);
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => togglePreferredAgent(agent.id)}
                      aria-pressed={selected}
                      className={`text-left px-2.5 py-2 rounded-lg border text-xs transition-colors cursor-pointer truncate ${
                        selected
                          ? 'bg-blue-600/15 border-blue-500/40 text-white'
                          : 'bg-[#090b10] border-white/[0.07] text-slate-400 hover:text-slate-200 hover:border-white/[0.14]'
                      }`}
                    >
                      <span className="font-medium block truncate">{agent.name}</span>
                      <span className="text-[11px] font-mono text-slate-500 block truncate">
                        {agent.milestoneTier === 'core_milestone_1'
                          ? 'Core M1'
                          : agent.isCustom
                            ? 'Custom'
                            : agent.category}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Optional Authorized Target Scope */}
            <div className="space-y-2 pt-2 border-t border-white/[0.06]">
              <label htmlFor="commander-scope" className="block text-xs font-medium text-slate-300">
                Authorized Target Scope (Optional — Required for Recon Agent)
              </label>
              <input
                id="commander-scope"
                type="text"
                value={targetScope}
                onChange={(e) => setTargetScope(e.target.value)}
                placeholder="e.g., example.org or staging-api.yourdomain.com"
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500/60"
              />
              {targetScope.trim().length > 0 && (
                <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={authorizedScopeConfirmed}
                    onChange={(e) => setAuthorizedScopeConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-white/20 bg-[#090b10] text-blue-600"
                  />
                  <span>
                    I confirm I own or hold explicit written authorization to inspect passive public
                    metadata for <strong className="text-white">{targetScope.trim()}</strong>.
                  </span>
                </label>
              )}
            </div>

            {/* Optional Artifact & Budget Disclosures */}
            <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
              <button
                type="button"
                onClick={() => setShowArtifactBox((v) => !v)}
                aria-expanded={showArtifactBox}
                className="text-slate-300 hover:text-white underline underline-offset-4 cursor-pointer"
              >
                {showArtifactBox ? 'Hide Supplied Logs / Code' : '+ Attach Logs, Code or Telemetry'}
              </button>
              <button
                type="button"
                onClick={() => setShowBudgetBox((v) => !v)}
                aria-expanded={showBudgetBox}
                className="inline-flex items-center gap-1 text-slate-400 hover:text-white cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Execution Budgets</span>
              </button>
            </div>

            {showArtifactBox && (
              <div className="space-y-2 pt-2 border-t border-white/[0.06]">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="artifact-kind" className="text-xs font-medium text-slate-300">
                    Artifact Type
                  </label>
                  <select
                    id="artifact-kind"
                    value={artifactKind}
                    onChange={(e) =>
                      setArtifactKind(e.target.value as 'logs' | 'code' | 'telemetry' | 'notes')
                    }
                    className="rounded-md bg-[#090b10] border border-white/[0.1] px-2.5 py-1 text-xs text-white"
                  >
                    <option value="logs">Security / Auth Logs</option>
                    <option value="code">Source Code Snippet</option>
                    <option value="telemetry">Network Telemetry</option>
                    <option value="notes">Investigation Notes</option>
                  </select>
                </div>
                <textarea
                  rows={4}
                  aria-label="Supplied artifact content"
                  value={suppliedArtifact}
                  onChange={(e) => setSuppliedArtifact(e.target.value)}
                  placeholder="Paste log lines, source code, or telemetry JSON for Security/Code/Network Agents to inspect directly..."
                  className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-xs font-mono text-slate-200 placeholder-slate-500 focus:outline-none focus:border-blue-500/60"
                />
              </div>
            )}

            {showBudgetBox && (
              <div className="grid grid-cols-3 gap-3 pt-2 border-t border-white/[0.06]">
                <div>
                  <label htmlFor="budget-tokens" className="block text-[11px] text-slate-400 mb-1">
                    Max Tokens
                  </label>
                  <input
                    id="budget-tokens"
                    type="number"
                    min={4000}
                    max={60000}
                    step={2000}
                    value={maxTotalTokens}
                    onChange={(e) => setMaxTotalTokens(Number(e.target.value) || 24000)}
                    className="w-full rounded-md bg-[#090b10] border border-white/[0.1] px-2 py-1.5 text-xs font-mono text-white tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="budget-steps" className="block text-[11px] text-slate-400 mb-1">
                    Max Steps
                  </label>
                  <input
                    id="budget-steps"
                    type="number"
                    min={1}
                    max={12}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Number(e.target.value) || 10)}
                    className="w-full rounded-md bg-[#090b10] border border-white/[0.1] px-2 py-1.5 text-xs font-mono text-white tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="budget-depth" className="block text-[11px] text-slate-400 mb-1">
                    Max Depth
                  </label>
                  <input
                    id="budget-depth"
                    type="number"
                    min={1}
                    max={3}
                    value={maxDelegationDepth}
                    onChange={(e) => setMaxDelegationDepth(Number(e.target.value) || 2)}
                    className="w-full rounded-md bg-[#090b10] border border-white/[0.1] px-2 py-1.5 text-xs font-mono text-white tabular-nums"
                  />
                </div>
              </div>
            )}

            {/* Primary CTA + Live Execution Controls */}
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={isExecutingMission || profile.emergencyStop}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors whitespace-nowrap cursor-pointer"
              >
                {isExecutingMission ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Orchestrating Specialists...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" />
                    <span>Launch Commander Mission</span>
                  </>
                )}
              </button>

              {isExecutingMission && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleControl('pause')}
                    aria-label="Pause running mission"
                    className="p-2.5 rounded-lg bg-[#121722] hover:bg-white/[0.08] border border-white/[0.1] text-amber-300 cursor-pointer"
                  >
                    <Pause className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleControl('cancel')}
                    aria-label="Cancel running mission"
                    className="p-2.5 rounded-lg bg-[#121722] hover:bg-red-950/50 border border-red-500/30 text-red-300 cursor-pointer"
                  >
                    <Square className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>

            {controlFeedback && (
              <p className="text-xs font-mono text-slate-400">{controlFeedback}</p>
            )}
          </form>

          {/* Recent Missions History */}
          <section
            aria-label="Mission execution history"
            className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-5 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Mission History</h2>
              <span className="text-xs font-mono text-slate-500 tabular-nums">
                {missions.length} recorded
              </span>
            </div>

            {missions.length === 0 ? (
              <p className="text-xs text-slate-400 py-4">
                No multi-agent missions have been executed yet. Launch your first mission above.
              </p>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {missions.map((m) => {
                  const st = formatStatusLabel(m.status);
                  const isSelected = activeMission?.id === m.id;
                  return (
                    <div
                      key={m.id}
                      className={`rounded-lg border p-3 transition-colors flex items-start justify-between gap-2 ${
                        isSelected
                          ? 'bg-blue-600/10 border-blue-500/35'
                          : 'bg-[#090b10] border-white/[0.06] hover:border-white/[0.14]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setActiveMissionId(m.id)}
                        className="text-left flex-1 min-w-0 space-y-1 cursor-pointer"
                      >
                        <p className="text-xs font-medium text-white line-clamp-2">{m.objective}</p>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-slate-400 tabular-nums">
                          <span className={st.colorClass}>{st.label}</span>
                          <span aria-hidden="true">·</span>
                          <span>{m.selectedAgents.length} agents</span>
                          <span aria-hidden="true">·</span>
                          <span>{m.verifiedFactsCount} verified</span>
                          <span aria-hidden="true">·</span>
                          <span>{m.overallConfidence}% conf</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteMission(m.id)}
                        aria-label={`Delete mission ${m.objective.slice(0, 30)}`}
                        className="p-1.5 text-slate-500 hover:text-red-400 rounded cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Active Mission Commander Output, Evidence & Timeline */}
        <div className="xl:col-span-7 space-y-6">
          {!activeMission ? (
            <div className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-10 text-center space-y-2">
              <p className="text-base font-semibold text-white">No Mission Selected</p>
              <p className="text-sm text-slate-400 max-w-md mx-auto">
                Enter an objective in the Commander console to plan and coordinate specialist agents.
              </p>
            </div>
          ) : (
            <div className="rounded-xl bg-[#0f131c] border border-white/[0.08] p-6 space-y-6">
              {/* Mission Overview Header */}
              <div className="space-y-3 pb-5 border-b border-white/[0.07]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                    <span className={formatStatusLabel(activeMission.status).colorClass}>
                      {formatStatusLabel(activeMission.status).label}
                    </span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="text-slate-400">{activeMission.modelUsed}</span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="text-slate-400">
                      {activeMission.consumption.stepsExecuted} steps · ~
                      {activeMission.consumption.estimatedTokensUsed.toLocaleString()} tokens ·{' '}
                      {(activeMission.consumption.elapsedMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                </div>

                <h2 className="text-lg font-semibold text-white leading-snug">
                  {activeMission.objective}
                </h2>

                {/* Clean Tabular Metrics Strip (zero-pill) */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-2">
                  <div>
                    <p className="text-[11px] text-slate-500">Verified Evidence</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-emerald-400">
                      {activeMission.verifiedFactsCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Hypotheses</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-amber-300">
                      {activeMission.hypothesesCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Contradictions</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-red-400">
                      {activeMission.contradictionsCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-slate-500">Confidence</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-white">
                      {activeMission.overallConfidence}%
                    </p>
                  </div>
                </div>

                {/* Interactive Inspector Tabs */}
                <div
                  role="tablist"
                  aria-label="Mission inspection views"
                  className="flex flex-wrap items-center gap-1 p-1 bg-[#090b10] border border-white/[0.08] rounded-lg w-fit mt-2"
                >
                  {(
                    [
                      { id: 'synthesis', label: 'Unified Answer' },
                      {
                        id: 'outputs',
                        label: `Specialist Outputs (${activeMission.outputs.length})`,
                      },
                      {
                        id: 'evidence',
                        label: `Evidence & Hypotheses (${allVerifiedEvidence.length + allHypotheses.length})`,
                      },
                      {
                        id: 'timeline',
                        label: `Execution Timeline (${activeMission.timeline.length})`,
                      },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={detailTab === tab.id}
                      onClick={() => setDetailTab(tab.id)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        detailTab === tab.id
                          ? 'bg-blue-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Tab 1: Unified Answer + Knowledge Relationships */}
              {detailTab === 'synthesis' && (
                <div className="space-y-6">
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-300">Executive Summary</h3>
                    <p className="text-sm text-slate-200 leading-relaxed">
                      {activeMission.executiveSummary}
                    </p>
                  </div>

                  <div className="space-y-2 pt-4 border-t border-white/[0.06]">
                    <h3 className="text-xs font-semibold text-slate-300">
                      GOD Commander Unified Synthesis
                    </h3>
                    <div className="text-sm text-slate-300 leading-relaxed whitespace-pre-line">
                      {activeMission.unifiedAnswer}
                    </div>
                  </div>

                  {activeMission.knowledgeRelationships.length > 0 && (
                    <div className="space-y-3 pt-4 border-t border-white/[0.06]">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                          <Network className="w-3.5 h-3.5 text-blue-400" />
                          <span>Extracted Knowledge Relationships</span>
                        </h3>
                        <button
                          type="button"
                          onClick={() => setActiveSection('knowledge')}
                          className="text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
                        >
                          Open Knowledge Graph
                        </button>
                      </div>
                      <div className="divide-y divide-white/[0.06]">
                        {activeMission.knowledgeRelationships.map((rel, idx) => {
                          const key = `${rel.sourceEntity}|${rel.relation}|${rel.targetEntity}`;
                          const promoted = promotedKeys.has(key);
                          return (
                            <div
                              key={`${key}-${idx}`}
                              className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                            >
                              <div className="text-xs text-slate-200 font-mono">
                                <span className="text-white font-semibold">{rel.sourceEntity}</span>{' '}
                                <span className="text-blue-400">—{rel.relation}→</span>{' '}
                                <span className="text-white font-semibold">{rel.targetEntity}</span>
                                <span className="text-slate-500 ml-2">
                                  ({rel.evidenceBacked ? 'Evidence-backed' : 'Hypothesis'} ·{' '}
                                  {rel.confidence}%)
                                </span>
                              </div>
                              <button
                                type="button"
                                disabled={promoted}
                                onClick={() => handlePromoteRelation(rel)}
                                className="px-2.5 py-1 text-xs font-medium bg-[#121722] hover:bg-blue-600/20 disabled:opacity-50 border border-white/[0.1] text-slate-200 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                {promoted ? 'Added to Graph' : 'Promote to Graph'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 2: Per-Agent Specialist Outputs */}
              {detailTab === 'outputs' && (
                <div className="space-y-4">
                  {activeMission.outputs.length === 0 ? (
                    <p className="text-sm text-slate-400">No specialist outputs recorded.</p>
                  ) : (
                    activeMission.outputs.map((out: SpecialistTaskOutput) => (
                      <article
                        key={out.id}
                        className="rounded-lg bg-[#090b10] border border-white/[0.07] p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-semibold text-white">{out.agentName}</h3>
                            <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                              Wave {out.parallelGroup} · Delegated by {out.delegatedBy} (depth{' '}
                              {out.delegationDepth}) · {out.durationMs}ms · ~{out.estimatedTokens}{' '}
                              tokens
                            </p>
                          </div>
                          <span className="text-xs font-mono tabular-nums text-emerald-400">
                            {out.status} · {out.confidenceScore}% conf
                          </span>
                        </div>

                        <p className="text-sm text-slate-300 leading-relaxed">{out.summary}</p>

                        {out.toolsUsed.length > 0 && (
                          <p className="text-[11px] font-mono text-slate-500">
                            Tools invoked: {out.toolsUsed.join(' · ')}
                          </p>
                        )}

                        {out.recommendedNextSteps.length > 0 && (
                          <div className="pt-2 border-t border-white/[0.06] space-y-1">
                            <p className="text-xs font-medium text-slate-300">
                              Recommended Defensive Next Steps
                            </p>
                            <ul className="space-y-1 text-xs text-slate-400">
                              {out.recommendedNextSteps.map((step, i) => (
                                <li key={i}>· {step}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {out.errorMessage && (
                          <p className="text-xs text-red-400 font-mono">
                            Error: {out.errorMessage}
                          </p>
                        )}
                      </article>
                    ))
                  )}
                </div>
              )}

              {/* Tab 3: Strict Evidence vs Hypotheses vs Contradictions */}
              {detailTab === 'evidence' && (
                <div className="space-y-6">
                  <div className="space-y-2.5">
                    <h3 className="text-xs font-semibold text-emerald-400 flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4" />
                      <span>Verified Evidence &amp; Source Provenance ({allVerifiedEvidence.length})</span>
                    </h3>
                    {allVerifiedEvidence.length === 0 ? (
                      <p className="text-xs text-slate-400">
                        No direct external tool or user-artifact evidence was collected for this
                        mission. Analytical inferences remain isolated under Hypotheses below.
                      </p>
                    ) : (
                      <div className="divide-y divide-white/[0.06]">
                        {allVerifiedEvidence.map((ev) => (
                          <div key={ev.id} className="py-2.5 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span className="font-medium text-white">{ev.sourceLabel}</span>
                              <span className="font-mono text-slate-500">
                                {ev.agentName} · {ev.sourceType}
                              </span>
                            </div>
                            <p className="text-xs text-slate-300 leading-relaxed">
                              {ev.observedFact}
                            </p>
                            {ev.uri && (
                              <a
                                href={ev.uri}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-mono text-blue-400 hover:text-blue-300"
                              >
                                <span className="truncate max-w-md">{ev.uri}</span>
                                <ExternalLink className="w-3 h-3 shrink-0" />
                              </a>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 pt-4 border-t border-white/[0.07]">
                    <h3 className="text-xs font-semibold text-amber-300">
                      Hypotheses &amp; Unverified Inferences ({allHypotheses.length})
                    </h3>
                    {allHypotheses.length === 0 ? (
                      <p className="text-xs text-slate-500">None recorded.</p>
                    ) : (
                      <ul className="space-y-1.5 text-xs text-slate-300">
                        {allHypotheses.map((item, idx) => (
                          <li key={idx} className="leading-relaxed">
                            <span className="font-mono text-slate-500">[{item.agentName}]</span>{' '}
                            {item.text}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {allContradictions.length > 0 && (
                    <div className="space-y-2 pt-4 border-t border-white/[0.07]">
                      <h3 className="text-xs font-semibold text-red-400">
                        Detected Contradictions ({allContradictions.length})
                      </h3>
                      <ul className="space-y-1.5 text-xs text-red-200">
                        {allContradictions.map((item, idx) => (
                          <li key={idx} className="leading-relaxed">
                            <span className="font-mono text-red-400">[{item.agentName}]</span>{' '}
                            {item.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 4: Orchestration & Handoff Timeline */}
              {detailTab === 'timeline' && (
                <div className="space-y-3">
                  {activeMission.timeline.length === 0 ? (
                    <p className="text-xs text-slate-400">No timeline events recorded.</p>
                  ) : (
                    <ol className="divide-y divide-white/[0.06]">
                      {activeMission.timeline.map((ev) => (
                        <li key={ev.id} className="py-2.5 flex items-start gap-3 text-xs">
                          <span className="text-slate-500 mt-0.5 shrink-0">
                            {ev.eventType === 'mission_completed' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                            ) : ev.eventType.includes('handoff') ? (
                              <GitBranch className="w-3.5 h-3.5 text-blue-400" />
                            ) : (
                              <Clock className="w-3.5 h-3.5 text-slate-400" />
                            )}
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                              <span className="text-white font-semibold">{ev.actor}</span>
                              <span className="text-slate-500">{ev.eventType}</span>
                              <span className="text-slate-600">
                                {new Date(ev.timestamp).toLocaleTimeString()}
                              </span>
                            </div>
                            <p className="text-slate-300 leading-relaxed">{ev.message}</p>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
