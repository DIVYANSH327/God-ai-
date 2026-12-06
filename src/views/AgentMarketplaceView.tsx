import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Plus,
  Power,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import { useMultiAgent, type ResolvedSpecialistAgent } from '../context/MultiAgentContext';
import type { SpecialistCategory } from '../shared/multiAgentTypes';

const SAFE_TOOL_PERMISSIONS = [
  'web_research_grounding',
  'public_cve_lookup',
  'knowledge_graph_read',
  'log_analyzer',
  'static_code_review',
  'sentinel_fleet_read',
  'evidence_cross_validator',
  'report_synthesizer',
] as const;

export const AgentMarketplaceView: React.FC = () => {
  const { setActiveSection } = useGodWorkspace();
  const {
    specialists,
    toggleAgentEnabled,
    updateAgentConfig,
    registerCustomAgent,
    deleteCustomAgent,
  } = useMultiAgent();

  const [categoryFilter, setCategoryFilter] = useState<
    'all' | 'core_m1' | SpecialistCategory | 'custom'
  >('all');
  const [inspectingAgent, setInspectingAgent] = useState<ResolvedSpecialistAgent | null>(null);
  const [budgetDraft, setBudgetDraft] = useState<{ tokens: number; timeoutMs: number }>({
    tokens: 4000,
    timeoutMs: 25000,
  });

  const [showRegisterForm, setShowRegisterForm] = useState(false);
  const [newAgentId, setNewAgentId] = useState('');
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState('');
  const [newCategory, setNewCategory] = useState<SpecialistCategory>('intelligence');
  const [newInstructions, setNewInstructions] = useState('');
  const [newTools, setNewTools] = useState<string[]>(['knowledge_graph_read']);
  const [newTokenBudget, setNewTokenBudget] = useState(3500);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  const filteredAgents = useMemo(() => {
    if (categoryFilter === 'all') return specialists;
    if (categoryFilter === 'core_m1') {
      return specialists.filter((a) => a.milestoneTier === 'core_milestone_1');
    }
    if (categoryFilter === 'custom') {
      return specialists.filter((a) => a.isCustom);
    }
    return specialists.filter((a) => a.category === categoryFilter);
  }, [categoryFilter, specialists]);

  const enabledCount = specialists.filter((a) => a.enabled).length;

  const openInspector = (agent: ResolvedSpecialistAgent) => {
    setInspectingAgent(agent);
    setBudgetDraft({ tokens: agent.tokenBudget, timeoutMs: agent.timeoutMs });
  };

  const handleSaveBudget = async () => {
    if (!inspectingAgent) return;
    await updateAgentConfig(inspectingAgent.id, {
      tokenBudget: budgetDraft.tokens,
      timeoutMs: budgetDraft.timeoutMs,
    });
    setInspectingAgent((prev) =>
      prev
        ? { ...prev, tokenBudget: budgetDraft.tokens, timeoutMs: budgetDraft.timeoutMs }
        : null
    );
  };

  const toggleNewTool = (tool: string) => {
    setNewTools((prev) =>
      prev.includes(tool) ? prev.filter((t) => t !== tool) : [...prev, tool]
    );
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    const res = await registerCustomAgent({
      agentId: newAgentId,
      name: newName,
      role: newRole,
      category: newCategory,
      systemInstructions: newInstructions,
      toolPermissions: newTools,
      tokenBudget: newTokenBudget,
      timeoutMs: 22000,
    });

    if (!res.ok) {
      setFormError(res.error || 'Could not register custom specialist agent.');
      return;
    }

    setFormSuccess(`Registered "${newName.trim()}" into the active Agent Marketplace.`);
    setNewAgentId('');
    setNewName('');
    setNewRole('');
    setNewInstructions('');
    setNewTools(['knowledge_graph_read']);
    setShowRegisterForm(false);
  };

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400 tabular-nums">
            <span>GOD-X v0.8 Specialist Registry</span>
            <span aria-hidden="true">·</span>
            <span>{enabledCount} Active of {specialists.length} Registered</span>
            <span aria-hidden="true">·</span>
            <span>8 Native Specialists + Extensible Custom Slots</span>
          </div>
          <h1 className="text-2xl font-bold text-white font-display">Agent Marketplace</h1>
          <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
            Configure native specialist agents, inspect their system instructions and least-privilege
            tool permissions, tune token budgets, or register new domain specialists for GOD
            Commander orchestration.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setActiveSection('agent_command')}
            className="px-3.5 py-2 text-xs font-medium bg-[#121722] hover:bg-white/[0.08] border border-white/[0.1] text-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Back to Agent Command
          </button>
          <button
            type="button"
            onClick={() => {
              setShowRegisterForm((v) => !v);
              setFormError(null);
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{showRegisterForm ? 'Close Registration' : 'Register Custom Agent'}</span>
          </button>
        </div>
      </div>

      {formSuccess && (
        <div className="rounded-lg bg-emerald-950/30 border border-emerald-500/30 px-4 py-3 text-xs text-emerald-200 flex items-center justify-between">
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span>{formSuccess}</span>
          </span>
          <button
            type="button"
            onClick={() => setFormSuccess(null)}
            aria-label="Dismiss registration notice"
            className="text-emerald-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Extensible Custom Specialist Registration Panel */}
      {showRegisterForm && (
        <form
          onSubmit={handleRegisterSubmit}
          className="rounded-xl bg-[#0f131c] border border-blue-500/30 p-6 space-y-5"
        >
          <div>
            <h2 className="text-base font-semibold text-white">
              Register New Specialist Agent Module
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Custom agents inherit strict GOD-X safety guardrails: zero unrestricted shell access
              and mandatory human approval for intrusive operations.
            </p>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-red-300 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2">
              {formError}
            </p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label htmlFor="custom-agent-id" className="block text-xs font-medium text-slate-300">
                Unique Agent ID
              </label>
              <input
                id="custom-agent-id"
                type="text"
                value={newAgentId}
                onChange={(e) => setNewAgentId(e.target.value)}
                placeholder="e.g., compliance_agent"
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm font-mono text-white placeholder-slate-500"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="custom-agent-name" className="block text-xs font-medium text-slate-300">
                Display Name
              </label>
              <input
                id="custom-agent-name"
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g., Compliance Agent"
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm text-white placeholder-slate-500"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="custom-agent-category" className="block text-xs font-medium text-slate-300">
                Domain Category
              </label>
              <select
                id="custom-agent-category"
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as SpecialistCategory)}
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm text-white"
              >
                <option value="intelligence">Intelligence</option>
                <option value="defense">Defense</option>
                <option value="engineering">Engineering</option>
                <option value="governance">Governance</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2 space-y-1">
              <label htmlFor="custom-agent-role" className="block text-xs font-medium text-slate-300">
                Role Summary
              </label>
              <input
                id="custom-agent-role"
                type="text"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
                placeholder="e.g., SOC 2 & ISO 27001 policy gap inspection against supplied system docs"
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm text-white placeholder-slate-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="custom-agent-tokens" className="block text-xs font-medium text-slate-300">
                Token Budget
              </label>
              <input
                id="custom-agent-tokens"
                type="number"
                min={500}
                max={20000}
                step={500}
                value={newTokenBudget}
                onChange={(e) => setNewTokenBudget(Number(e.target.value) || 3500)}
                className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm font-mono text-white tabular-nums"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="custom-agent-instructions" className="block text-xs font-medium text-slate-300">
              Dedicated System Instructions
            </label>
            <textarea
              id="custom-agent-instructions"
              rows={3}
              value={newInstructions}
              onChange={(e) => setNewInstructions(e.target.value)}
              placeholder="Define analytical discipline, evidence rules, and defensive boundaries for this specialist..."
              className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-sm text-white placeholder-slate-500"
            />
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-slate-300">
              Approved Read-Only Tool Permissions
            </span>
            <div className="flex flex-wrap gap-2">
              {SAFE_TOOL_PERMISSIONS.map((tool) => {
                const active = newTools.includes(tool);
                return (
                  <button
                    key={tool}
                    type="button"
                    onClick={() => toggleNewTool(tool)}
                    aria-pressed={active}
                    className={`px-2.5 py-1.5 rounded-md border text-xs font-mono transition-colors cursor-pointer ${
                      active
                        ? 'bg-blue-600/15 border-blue-500/40 text-blue-200'
                        : 'bg-[#090b10] border-white/[0.08] text-slate-400 hover:text-white'
                    }`}
                  >
                    {tool}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-white/[0.06]">
            <button
              type="button"
              onClick={() => setShowRegisterForm(false)}
              className="px-4 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 rounded-lg cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer"
            >
              Save Specialist to Marketplace
            </button>
          </div>
        </form>
      )}

      {/* Filter Segmented Bar */}
      <div
        role="group"
        aria-label="Filter specialists by category"
        className="flex flex-wrap items-center gap-1 p-1 bg-[#0f131c] border border-white/[0.08] rounded-lg w-fit"
      >
        {(
          [
            { id: 'all', label: `All (${specialists.length})` },
            { id: 'core_m1', label: 'Milestone 1 Core (3)' },
            { id: 'intelligence', label: 'Intelligence' },
            { id: 'defense', label: 'Defense' },
            { id: 'engineering', label: 'Engineering' },
            { id: 'governance', label: 'Governance' },
            { id: 'custom', label: 'Custom' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setCategoryFilter(tab.id)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              categoryFilter === tab.id
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Specialist Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
        {filteredAgents.map((agent) => (
          <article
            key={agent.id}
            className={`rounded-xl bg-[#0f131c] border p-5 flex flex-col justify-between space-y-4 transition-colors ${
              agent.enabled
                ? 'border-white/[0.08] hover:border-white/[0.16]'
                : 'border-white/[0.04] opacity-70'
            }`}
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs font-mono">
                <span className={agent.enabled ? 'text-emerald-400' : 'text-slate-500'}>
                  {agent.enabled ? `Enabled · ${agent.runtimeState}` : 'Disabled'}
                </span>
                <span className="text-slate-500 truncate">{agent.id}</span>
              </div>

              <div>
                <h2 className="text-base font-semibold text-white">{agent.name}</h2>
                <p className="text-xs text-blue-400/90 mt-0.5">{agent.role}</p>
                <p className="text-xs text-slate-400 mt-2 leading-relaxed">{agent.description}</p>
              </div>

              <div className="pt-2 border-t border-white/[0.06] space-y-1 text-[11px] font-mono text-slate-400 tabular-nums">
                <p>
                  Budget: {agent.tokenBudget.toLocaleString()} tok · Timeout:{' '}
                  {Math.round(agent.timeoutMs / 1000)}s · Runs: {agent.missionsCompleted}
                </p>
                <p className="text-slate-500 truncate">
                  Tools: {agent.toolPermissions.join(', ')}
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-white/[0.06] flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleAgentEnabled(agent.id, !agent.enabled)}
                aria-label={`${agent.enabled ? 'Disable' : 'Enable'} ${agent.name}`}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  agent.enabled
                    ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-300 hover:bg-emerald-950/50'
                    : 'bg-[#090b10] border-white/[0.1] text-slate-400 hover:text-white'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                <span>{agent.enabled ? 'Enabled' : 'Enable'}</span>
              </button>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openInspector(agent)}
                  aria-label={`Configure ${agent.name}`}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-400 hover:text-blue-300 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Inspect &amp; Tune</span>
                </button>
                {agent.isCustom && (
                  <button
                    type="button"
                    onClick={() => deleteCustomAgent(agent.id)}
                    aria-label={`Delete custom agent ${agent.name}`}
                    className="p-1.5 text-slate-500 hover:text-red-400 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </article>
        ))}
      </div>

      {/* Agent Spec & Budget Modal */}
      {inspectingAgent && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="marketplace-agent-heading"
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
        >
          <div className="max-w-2xl w-full rounded-xl bg-[#111622] border border-white/[0.12] p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="text-xs font-mono text-slate-400">
                  {inspectingAgent.id} · {inspectingAgent.category} ·{' '}
                  {inspectingAgent.milestoneTier === 'core_milestone_1'
                    ? 'Milestone 1 Core'
                    : inspectingAgent.isCustom
                      ? 'Custom Specialist'
                      : 'v0.8 Native Specialist'}
                </p>
                <h2 id="marketplace-agent-heading" className="text-xl font-bold text-white">
                  {inspectingAgent.name}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setInspectingAgent(null)}
                aria-label="Close specialist configuration dialog"
                className="p-1.5 text-slate-400 hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2 text-xs">
              <p className="font-semibold text-slate-200">Dedicated System Instructions</p>
              <p className="rounded-lg bg-[#090b10] border border-white/[0.08] p-3 text-slate-300 leading-relaxed">
                {inspectingAgent.systemInstructions}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div className="space-y-1">
                <p className="font-semibold text-slate-200">Input Schema</p>
                <p className="font-mono text-slate-400 bg-[#090b10] border border-white/[0.06] rounded-lg p-2.5">
                  {inspectingAgent.inputSchemaSummary}
                </p>
              </div>
              <div className="space-y-1">
                <p className="font-semibold text-slate-200">Output Schema</p>
                <p className="font-mono text-slate-400 bg-[#090b10] border border-white/[0.06] rounded-lg p-2.5">
                  {inspectingAgent.outputSchemaSummary}
                </p>
              </div>
            </div>

            <div className="space-y-2 pt-3 border-t border-white/[0.08]">
              <p className="text-xs font-semibold text-slate-200">Execution Budget Limits</p>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="modal-token-budget" className="block text-[11px] text-slate-400 mb-1">
                    Token Budget (500–20,000)
                  </label>
                  <input
                    id="modal-token-budget"
                    type="number"
                    min={500}
                    max={20000}
                    step={500}
                    value={budgetDraft.tokens}
                    onChange={(e) =>
                      setBudgetDraft((prev) => ({
                        ...prev,
                        tokens: Number(e.target.value) || 4000,
                      }))
                    }
                    className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-xs font-mono text-white tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="modal-timeout-ms" className="block text-[11px] text-slate-400 mb-1">
                    Timeout (ms, 5,000–90,000)
                  </label>
                  <input
                    id="modal-timeout-ms"
                    type="number"
                    min={5000}
                    max={90000}
                    step={1000}
                    value={budgetDraft.timeoutMs}
                    onChange={(e) =>
                      setBudgetDraft((prev) => ({
                        ...prev,
                        timeoutMs: Number(e.target.value) || 25000,
                      }))
                    }
                    className="w-full rounded-lg bg-[#090b10] border border-white/[0.1] px-3 py-2 text-xs font-mono text-white tabular-nums"
                  />
                </div>
              </div>
            </div>

            <div className="pt-4 border-t border-white/[0.08] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setInspectingAgent(null)}
                className="px-4 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 rounded-lg cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleSaveBudget}
                className="px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer"
              >
                Save Budget Settings
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
