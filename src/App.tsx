/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { ChevronRight, LogIn, Menu, OctagonAlert } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthGate } from './components/AuthGate';
import { MinimalSidebar } from './components/MinimalSidebar';
import { NeuralCoreOrb } from './components/NeuralCoreOrb';
import {
  GodWorkspaceProvider,
  useGodWorkspace,
} from './context/GodWorkspaceContext';
import { GinIntelligenceProvider } from './context/GinIntelligenceContext';
import { GriResearchProvider } from './context/GriResearchContext';
import { SentinelProvider } from './context/SentinelContext';
import { MultiAgentProvider } from './context/MultiAgentContext';
import { DashboardView } from './views/DashboardView';
import { VisionBenchView } from './views/VisionBenchView';
import { QuantumShieldView } from './views/QuantumShieldView';
import { AgentCommandView } from './views/AgentCommandView';
import { AgentMarketplaceView } from './views/AgentMarketplaceView';
import { IntegrationsView } from './views/IntegrationsView';
import { SentinelView } from './views/SentinelView';
import { AutonomousDiscoveryView } from './views/AutonomousDiscoveryView';
import { KaggleLabView } from './views/KaggleLabView';
import { VoicePresenceView } from './views/VoicePresenceView';
import { NetworkObserverView } from './views/NetworkObserverView';
import { InternetExplorerView } from './views/InternetExplorerView';
import { BehaviourEngineView } from './views/BehaviourEngineView';
import { KnowledgeGraphView } from './views/KnowledgeGraphView';
import { WebTechIntelView } from './views/WebTechIntelView';
import { ServerIntelView } from './views/ServerIntelView';
import { SecurityResearchView } from './views/SecurityResearchView';
import { ContinuousResearchView } from './views/ContinuousResearchView';
import { CommandSearch } from './components/CommandSearch';
import { Studio } from './views/Studio';
import { ChatView } from './views/ChatView';
import { AgentsView } from './views/AgentsView';
import {
  AutomationModuleView,
  VisionModuleView,
} from './views/DomainModulesView';
import { MemoryView } from './views/MemoryView';
import { SecurityView } from './views/SecurityView';
import { SettingsView } from './views/SettingsView';
import { ToolsHubView } from './views/ToolsHubView';
import { MyLlmView } from './views/MyLlmView';
import { ServerIntelligenceView } from './views/ServerIntelligenceView';
import { resolveNavBreadcrumb } from './shared/navigationConfig';

const CommandCenterShell: React.FC = () => {
  const {
    authReady,
    firebaseUser,
    isPreviewMode,
    signInWithGoogle,
    signOutUser,
    exitPreviewMode,
    activeSection,
    setActiveSection,
    profile,
    conversations,
    activeConversationId,
    selectConversation,
    startNewConversation,
    deleteConversation,
    toggleEmergencyStop,
  } = useGodWorkspace();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  React.useEffect(() => {
    window.scrollTo(0, 0);
  }, [activeSection]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#06090f] text-slate-200 flex flex-col items-center justify-center gap-4">
        <NeuralCoreOrb emergencyStop={false} size="md" />
        <p className="text-sm text-slate-400">Initializing GOD-X…</p>
      </div>
    );
  }

  if (!firebaseUser && !isPreviewMode) {
    return <AuthGate />;
  }

  const breadcrumb = resolveNavBreadcrumb(activeSection);
  const displayName = firebaseUser
    ? firebaseUser.displayName || profile.displayName || 'GOD Operator'
    : 'GOD Operator';
  const isFullHeightChat = activeSection === 'chat';

  return (
    <div className="gx-shell min-h-screen bg-[#06090f] text-slate-100 flex">
      {/* Minimal Collapsible Sidebar */}
      <MinimalSidebar
        activePrimaryNavId={breadcrumb.activePrimaryNavId}
        activeSection={activeSection}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onSelectSection={setActiveSection}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={selectConversation}
        onNewConversation={() => startNewConversation()}
        onDeleteConversation={deleteConversation}
        displayName={displayName}
        photoURL={firebaseUser?.photoURL || profile.photoURL || undefined}
        isSignedIn={Boolean(firebaseUser)}
        emergencyStop={profile.emergencyStop}
        onSignIn={() => void signInWithGoogle()}
        onSignOut={() => void signOutUser()}
        onExitPreview={exitPreviewMode}
      />

      {/* Main Content Viewport */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Clean Minimal Top Bar */}
        <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 border-b border-white/[0.06] bg-[#06090f]/90 backdrop-blur-md flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-1.5 text-slate-300 hover:text-white rounded-xl hover:bg-white/[0.05] transition-colors shrink-0 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>

            <nav aria-label="Current location" className="flex items-center gap-1.5 text-sm min-w-0">
              {breadcrumb.parentLabel && breadcrumb.parentSection && (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveSection(breadcrumb.parentSection!)}
                    className="text-slate-400 hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {breadcrumb.parentLabel}
                  </button>
                  <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                </>
              )}
              <span className="font-medium text-white truncate">{breadcrumb.currentLabel}</span>
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <CommandSearch/>
            {firebaseUser && !profile.emergencyStop && <button className="gx-stop" onClick={()=>void toggleEmergencyStop(true)}><OctagonAlert size={16}/> Emergency stop</button>}
            {!firebaseUser && <span className="gx-preview">Preview</span>}
            {profile.emergencyStop && (
              <button
                type="button"
                onClick={() => void toggleEmergencyStop(false)}
                aria-label="Release Emergency Stop"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-red-600 hover:bg-red-500 text-white rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <OctagonAlert className="w-3.5 h-3.5" />
                <span>Stop Active · Release</span>
              </button>
            )}

            {!firebaseUser && (
              <button
                type="button"
                onClick={() => void signInWithGoogle()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>
                  Sign in<span className="hidden sm:inline"> with Google</span>
                </span>
              </button>
            )}
          </div>
        </header>

        {/* Active View Canvas */}
        <main
          className={
            isFullHeightChat
              ? 'flex-1 min-w-0 flex flex-col'
              : 'flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 lg:py-8'
          }
        >
          {activeSection === 'studio' && <Studio key={firebaseUser?.uid ?? 'preview'}/>}
          {activeSection === 'chat' && <ChatView />}
          {activeSection === 'voice' && <VoicePresenceView />}
          {activeSection === 'visionbench' && <VisionBenchView />}
          {activeSection === 'research' && <InternetExplorerView />}
          {activeSection === 'security' && <SecurityView />}
          {activeSection === 'knowledge' && <KnowledgeGraphView />}
          {activeSection === 'tools' && <ToolsHubView />}
          {activeSection === 'settings' && <SettingsView />}
          {activeSection === 'my_llm' && <MyLlmView />}
          {activeSection === 'server_intelligence' && <ServerIntelligenceView />}

          {/* Preserved GOD-X Subsystems accessible from Tools Hub */}
          {activeSection === 'dashboard' && <DashboardView />}
          {activeSection === 'quantum_shield' && <QuantumShieldView />}
          {activeSection === 'agent_command' && <AgentCommandView />}
          {activeSection === 'agent_marketplace' && <AgentMarketplaceView />}
          {activeSection === 'integrations' && <IntegrationsView />}
          {activeSection === 'sentinel' && <SentinelView />}
          {activeSection === 'discovery' && <AutonomousDiscoveryView />}
          {activeSection === 'kaggle' && <KaggleLabView />}
          {activeSection === 'webintel' && <WebTechIntelView />}
          {activeSection === 'serverintel' && <ServerIntelView />}
          {activeSection === 'cveintel' && <SecurityResearchView />}
          {activeSection === 'monitors' && <ContinuousResearchView />}
          {activeSection === 'network' && <NetworkObserverView />}
          {activeSection === 'behaviour' && <BehaviourEngineView />}
          {activeSection === 'agents' && <AgentsView />}
          {activeSection === 'vision' && <VisionModuleView />}
          {activeSection === 'memory' && <MemoryView />}
          {activeSection === 'automation' && <AutomationModuleView />}
        </main>
      </div>
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <GodWorkspaceProvider>
        <GinIntelligenceProvider>
          <GriResearchProvider>
            <SentinelProvider>
              <MultiAgentProvider>
                <CommandCenterShell />
              </MultiAgentProvider>
            </SentinelProvider>
          </GriResearchProvider>
        </GinIntelligenceProvider>
      </GodWorkspaceProvider>
    </ErrorBoundary>
  );
}
