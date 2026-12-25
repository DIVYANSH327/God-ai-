import type { ConversationRecord, NavSection } from './types';

export type PrimaryNavId =
  | 'chat'
  | 'voice'
  | 'visionbench'
  | 'research'
  | 'security'
  | 'knowledge'
  | 'tools'
  | 'settings';

export interface PrimaryNavItem {
  id: PrimaryNavId;
  label: string;
  description: string;
}

export type ToolModuleCategory =
  | 'security_defense'
  | 'research_benchmarks'
  | 'agents_intelligence'
  | 'system_integrations';

export interface ToolHubModule {
  id: NavSection;
  title: string;
  summary: string;
  category: ToolModuleCategory;
}

export interface NavBreadcrumbState {
  activePrimaryNavId: PrimaryNavId;
  parentLabel: string | null;
  parentSection: PrimaryNavId | null;
  currentLabel: string;
}

/**
 * Minimal 8-item primary sidebar navigation for GOD-X v2.0.
 * Keeps advanced subsystems organized under Tools without deleting any module.
 */
export const PRIMARY_NAV_ITEMS: ReadonlyArray<PrimaryNavItem> = [
  { id: 'chat', label: 'Chat', description: 'Conversational AI workspace' },
  { id: 'voice', label: 'Voice', description: 'GOD-X voice assistant' },
  { id: 'visionbench', label: 'Vision', description: 'Live camera & image analysis' },
  { id: 'research', label: 'Research', description: 'Grounded internet research' },
  { id: 'security', label: 'Security', description: 'Security center & kill-switch' },
  { id: 'knowledge', label: 'Knowledge', description: 'Entity knowledge graph' },
  { id: 'tools', label: 'Tools', description: 'All GOD-X modules & engines' },
  { id: 'settings', label: 'Settings', description: 'Account, model & preferences' },
];

export const TOOL_CATEGORY_LABELS: Record<ToolModuleCategory, string> = {
  security_defense: 'Security & Defense',
  research_benchmarks: 'Research & Benchmarks',
  agents_intelligence: 'Agents & Intelligence',
  system_integrations: 'Integrations & System',
};

/**
 * Complete directory of preserved GOD-X subsystems accessible from the Tools hub.
 */
export const TOOL_HUB_MODULES: ReadonlyArray<ToolHubModule> = [
  // Security & Defense
  {
    id: 'quantum_shield',
    title: 'Quantum Shield',
    summary: 'Post-quantum ML-KEM-768, ML-DSA-65 signatures, Cloud KMS envelope encryption, and key governance.',
    category: 'security_defense',
  },
  {
    id: 'sentinel',
    title: 'Sentinel Command',
    summary: 'Defensive endpoint telemetry, agent fleet heartbeat monitoring, and incident playbooks.',
    category: 'security_defense',
  },
  {
    id: 'discovery',
    title: 'Autonomous Discovery',
    summary: 'Authorized asset inventory, DNS verification, and lifecycle onboarding.',
    category: 'security_defense',
  },
  {
    id: 'cveintel',
    title: 'Security Research',
    summary: 'CVE advisory tracking, vulnerability correlation, and defensive prioritization.',
    category: 'security_defense',
  },
  // Research & Benchmarks
  {
    id: 'visionbench',
    title: 'VisionBench',
    summary: 'Synthetic warehouse robotics visual reasoning benchmark, oracle verification, and live camera AI.',
    category: 'research_benchmarks',
  },
  {
    id: 'kaggle',
    title: 'Kaggle Research Lab',
    summary: 'Authenticated experiment ingestion, provenance validation, and model benchmark runs.',
    category: 'research_benchmarks',
  },
  {
    id: 'webintel',
    title: 'Web & Tech Intel',
    summary: 'Technology stack analysis, architecture comparison, and public web metadata inspection.',
    category: 'research_benchmarks',
  },
  {
    id: 'serverintel',
    title: 'Server Intel',
    summary: 'Infrastructure posture analysis and server configuration review.',
    category: 'research_benchmarks',
  },
  {
    id: 'monitors',
    title: 'Continuous Research',
    summary: 'Recurring intelligence monitors and structured change tracking.',
    category: 'research_benchmarks',
  },
  // Agents & Intelligence
  {
    id: 'my_llm',
    title: 'MY LLM',
    summary:
      'Build GOD-X LLM: open-weight catalogue, cybersecurity Dataset Factory, Colab QLoRA Training Lab, Evaluation Lab, and Cyber Agent.',
    category: 'agents_intelligence',
  },
  {
    id: 'agent_command',
    title: 'Multi-Agent Command',
    summary: 'Plan and orchestrate bounded multi-specialist missions with evidence synthesis.',
    category: 'agents_intelligence',
  },
  {
    id: 'agent_marketplace',
    title: 'Agent Marketplace',
    summary: 'Configure specialist agent roles, token budgets, and tool permissions.',
    category: 'agents_intelligence',
  },
  {
    id: 'dashboard',
    title: 'Operations Overview',
    summary: 'Legacy GOD-X workspace dashboard, task queues, and audit activity.',
    category: 'agents_intelligence',
  },
  {
    id: 'agents',
    title: 'Agent Registry',
    summary: 'Inspect GOD Core agent definitions, capability boundaries, and execution targets.',
    category: 'agents_intelligence',
  },
  {
    id: 'network',
    title: 'Network Observer',
    summary: 'Topology mapping and declared network asset visibility.',
    category: 'agents_intelligence',
  },
  {
    id: 'behaviour',
    title: 'Behaviour Engine',
    summary: 'Pattern synthesis and anomaly insight review.',
    category: 'agents_intelligence',
  },
  // Integrations & System
  {
    id: 'server_intelligence',
    title: 'Server Intelligence',
    summary:
      'Universal Server Installer, multi-platform adapters (Windows/Linux/macOS/SSH/Docker), AI Diagnosis, Policy-Controlled Repair, and Self-Healing Automation.',
    category: 'system_integrations',
  },
  {
    id: 'integrations',
    title: 'External Connectors',
    summary: 'Human-approved external integrations and scope allowlists.',
    category: 'system_integrations',
  },
  {
    id: 'memory',
    title: 'Memory Vault',
    summary: 'Manage saved conversations, tasks, and Cloud Firestore workspace records.',
    category: 'system_integrations',
  },
  {
    id: 'automation',
    title: 'Automation',
    summary: 'Staged automation queue governance and approval gates.',
    category: 'system_integrations',
  },
  {
    id: 'vision',
    title: 'Vision Module',
    summary: 'Domain vision capability specification and policy boundaries.',
    category: 'system_integrations',
  },
];

const PRIMARY_NAV_SET = new Set<string>(PRIMARY_NAV_ITEMS.map((i) => i.id));

export function resolveNavBreadcrumb(activeSection: NavSection): NavBreadcrumbState {
  if (activeSection === 'studio') return {activePrimaryNavId:'chat', parentLabel:null, parentSection:null,currentLabel:'Studio'};
  if (PRIMARY_NAV_SET.has(activeSection)) {
    const primary = PRIMARY_NAV_ITEMS.find((i) => i.id === activeSection)!;
    return {
      activePrimaryNavId: primary.id,
      parentLabel: null,
      parentSection: null,
      currentLabel: primary.label,
    };
  }

  const toolModule = TOOL_HUB_MODULES.find((m) => m.id === activeSection);
  return {
    activePrimaryNavId: 'tools',
    parentLabel: 'Tools',
    parentSection: 'tools',
    currentLabel: toolModule ? toolModule.title : 'Workspace',
  };
}

export function filterConversationsByQuery(
  conversations: readonly ConversationRecord[],
  rawQuery: string
): ConversationRecord[] {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) {
    return [...conversations];
  }
  return conversations.filter((conv) => {
    const titleMatch = conv.title.toLowerCase().includes(normalized);
    const previewMatch = conv.lastMessagePreview.toLowerCase().includes(normalized);
    const intentMatch = conv.lastIntent.toLowerCase().includes(normalized);
    return titleMatch || previewMatch || intentMatch;
  });
}
