import React, { useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Bot,
  Boxes,
  BrainCircuit,
  Code2,
  Compass,
  Cpu,
  Database,
  Eye,
  FlaskConical,
  LayoutDashboard,
  Lock,
  Plug,
  Radar,
  ScanEye,
  Search,
  Server,
  ServerCog,
  Shield,
  ShieldAlert,
  Workflow,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  TOOL_CATEGORY_LABELS,
  TOOL_HUB_MODULES,
  type ToolModuleCategory,
} from '../shared/navigationConfig';
import type { NavSection } from '../shared/types';

const MODULE_ICONS: Partial<Record<NavSection, React.ComponentType<{ className?: string }>>> = {
  quantum_shield: Lock,
  sentinel: Shield,
  discovery: Compass,
  cveintel: ShieldAlert,
  visionbench: ScanEye,
  kaggle: FlaskConical,
  webintel: Code2,
  serverintel: Server,
  monitors: Radar,
  my_llm: BrainCircuit,
  agent_command: Cpu,
  agent_marketplace: Boxes,
  dashboard: LayoutDashboard,
  agents: Bot,
  network: Activity,
  behaviour: BrainCircuit,
  integrations: Plug,
  server_intelligence: ServerCog,
  memory: Database,
  automation: Workflow,
  vision: Eye,
};

const CATEGORY_ORDER: ToolModuleCategory[] = [
  'security_defense',
  'research_benchmarks',
  'agents_intelligence',
  'system_integrations',
];

export const ToolsHubView: React.FC = () => {
  const { setActiveSection } = useGodWorkspace();
  const [queryText, setQueryText] = useState('');
  const [activeCategory, setActiveCategory] = useState<'all' | ToolModuleCategory>('all');

  const filteredModules = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return TOOL_HUB_MODULES.filter((mod) => {
      if (activeCategory !== 'all' && mod.category !== activeCategory) {
        return false;
      }
      if (!q) return true;
      return (
        mod.title.toLowerCase().includes(q) ||
        mod.summary.toLowerCase().includes(q) ||
        TOOL_CATEGORY_LABELS[mod.category].toLowerCase().includes(q)
      );
    });
  }, [queryText, activeCategory]);

  const grouped = useMemo(() => {
    return CATEGORY_ORDER.map((category) => ({
      category,
      label: TOOL_CATEGORY_LABELS[category],
      items: filteredModules.filter((m) => m.category === category),
    })).filter((group) => group.items.length > 0);
  }, [filteredModules]);

  return (
    <div className="max-w-5xl mx-auto space-y-8 pb-10">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
            GOD-X Tools &amp; Subsystems
          </h1>
          <p className="text-sm text-slate-400 max-w-2xl">
            Every specialized engine—Quantum Shield, Sentinel, VisionBench, Kaggle Research Lab,
            and Multi-Agent Orchestration—organized cleanly in one place.
          </p>
        </div>

        <div className="relative w-full md:w-72 shrink-0">
          <Search
            aria-hidden="true"
            className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
          />
          <input
            type="search"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder="Filter modules..."
            aria-label="Filter GOD-X tools"
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#0d121b] border border-white/[0.08] rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/50 transition-colors"
          />
        </div>
      </div>

      {/* Category Filter Bar */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setActiveCategory('all')}
          className={`px-3.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            activeCategory === 'all'
              ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/30'
              : 'text-slate-400 hover:text-white bg-[#0d121b] border border-white/[0.06]'
          }`}
        >
          All Modules ({TOOL_HUB_MODULES.length})
        </button>
        {CATEGORY_ORDER.map((category) => (
          <button
            key={category}
            type="button"
            onClick={() => setActiveCategory(category)}
            className={`px-3.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeCategory === category
                ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/30'
                : 'text-slate-400 hover:text-white bg-[#0d121b] border border-white/[0.06]'
            }`}
          >
            {TOOL_CATEGORY_LABELS[category]}
          </button>
        ))}
      </div>

      {/* Grouped Tool Grid */}
      {grouped.length === 0 ? (
        <div className="rounded-2xl bg-[#0d121b] border border-white/[0.07] p-10 text-center space-y-2">
          <p className="text-sm font-medium text-white">No modules match "{queryText}"</p>
          <p className="text-xs text-slate-400">Try clearing the filter to see all GOD-X tools.</p>
        </div>
      ) : (
        <div className="space-y-8">
          {grouped.map((group) => (
            <section key={group.category} className="space-y-3">
              <h2 className="text-sm font-medium text-slate-300">{group.label}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {group.items.map((mod) => {
                  const Icon = MODULE_ICONS[mod.id] || Cpu;
                  return (
                    <button
                      key={mod.id}
                      type="button"
                      onClick={() => setActiveSection(mod.id)}
                      className="group text-left rounded-2xl p-4 bg-[#0d121b] hover:bg-[#111826] border border-white/[0.07] hover:border-cyan-400/30 transition-all flex flex-col justify-between gap-4 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="w-9 h-9 rounded-xl bg-[#131b2b] border border-white/[0.07] flex items-center justify-center text-cyan-400">
                            <Icon className="w-4 h-4" />
                          </div>
                          <ArrowUpRight className="w-4 h-4 text-slate-600 group-hover:text-cyan-300 transition-colors" />
                        </div>
                        <h3 className="text-sm font-semibold text-white">{mod.title}</h3>
                        <p className="text-xs text-slate-400 leading-relaxed">{mod.summary}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
};
