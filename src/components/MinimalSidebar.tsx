import React, { useMemo, useState } from 'react';
import {
  AudioLines,
  BrainCircuit,
  Layers,
  LayoutGrid,
  LogIn,
  LogOut,
  MessageSquare,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ScanEye,
  Search,
  ServerCog,
  Settings,
  Shield,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import {
  PRIMARY_NAV_ITEMS,
  filterConversationsByQuery,
  type PrimaryNavId,
} from '../shared/navigationConfig';
import type { ConversationRecord, NavSection } from '../shared/types';

const NAV_ICONS: Record<PrimaryNavId, React.ComponentType<{ className?: string }>> = {
  chat: MessageSquare,
  voice: AudioLines,
  visionbench: ScanEye,
  research: Layers,
  security: Shield,
  knowledge: Network,
  tools: LayoutGrid,
  settings: Settings,
};

export interface MinimalSidebarProps {
  activePrimaryNavId: PrimaryNavId;
  activeSection: NavSection;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectSection: (section: NavSection) => void;
  conversations: ConversationRecord[];
  activeConversationId: string | null;
  onSelectConversation: (conversationId: string) => void;
  onNewConversation: () => void;
  onDeleteConversation: (conversationId: string) => Promise<void>;
  displayName: string;
  photoURL?: string;
  isSignedIn: boolean;
  emergencyStop: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
  onExitPreview: () => void;
}

const GodXMark: React.FC<{ className?: string }> = ({ className = 'w-6 h-6' }) => (
  <svg
    viewBox="0 0 28 28"
    fill="none"
    aria-hidden="true"
    className={className}
  >
    <path
      d="M14 2.5L24 8.25V19.75L14 25.5L4 19.75V8.25L14 2.5Z"
      stroke="url(#godx-hex-grad)"
      strokeWidth="2.1"
      strokeLinejoin="round"
    />
    <path
      d="M14 8.5L18.8 11.25V16.75L14 19.5L9.2 16.75V11.25L14 8.5Z"
      stroke="#22D3EE"
      strokeOpacity="0.6"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
    <defs>
      <linearGradient id="godx-hex-grad" x1="4" y1="3" x2="24" y2="25" gradientUnits="userSpaceOnUse">
        <stop stopColor="#22D3EE" />
        <stop offset="1" stopColor="#818CF8" />
      </linearGradient>
    </defs>
  </svg>
);

export const MinimalSidebar: React.FC<MinimalSidebarProps> = ({
  activePrimaryNavId,
  activeSection,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
  onSelectSection,
  conversations,
  activeConversationId,
  onSelectConversation,
  onNewConversation,
  onDeleteConversation,
  displayName,
  photoURL,
  isSignedIn,
  emergencyStop,
  onSignIn,
  onSignOut,
  onExitPreview,
}) => {
  const [searchQuery, setSearchQuery] = useState('');

  const filteredConversations = useMemo(
    () => filterConversationsByQuery(conversations, searchQuery),
    [conversations, searchQuery]
  );

  const handleNavClick = (section: NavSection) => {
    onSelectSection(section);
    onCloseMobile();
  };

  const handlePickConversation = (convId: string) => {
    onSelectConversation(convId);
    onSelectSection('chat');
    onCloseMobile();
  };

  const handleNewChat = () => {
    onSelectSection('chat');
    onNewConversation();
    onCloseMobile();
  };

  const renderSidebarBody = (isCompactRail: boolean, isMobileDrawer: boolean) => (
    <div className="flex flex-col h-full bg-[#090d14] text-slate-100 select-none overflow-y-auto">
      {/* Brand Header */}
      <div
        className={`h-14 px-4 flex items-center border-b border-white/[0.06] shrink-0 ${
          isCompactRail ? 'justify-center' : 'justify-between gap-2'
        }`}
      >
        <button
          type="button"
          onClick={() => handleNavClick('studio')}
          aria-label="GOD-X Home"
          className="flex items-center gap-2.5 min-w-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 rounded-lg py-1"
        >
          <GodXMark className="w-6 h-6 shrink-0" />
          {!isCompactRail && (
            <span className="text-[17px] font-semibold tracking-tight text-white font-display whitespace-nowrap">
              GOD-X
            </span>
          )}
        </button>

        {isMobileDrawer ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-white/[0.05] transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        ) : !isCompactRail ? (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            className="p-1.5 text-slate-500 hover:text-slate-200 rounded-lg hover:bg-white/[0.05] transition-colors cursor-pointer"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        ) : null}
      </div>

      {/* Expand button when collapsed */}
      {isCompactRail && !isMobileDrawer && (
        <div className="px-3 pt-3 flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="w-10 h-10 flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-white/[0.05] transition-colors cursor-pointer"
          >
            <PanelLeftOpen className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleNewChat}
            aria-label="New conversation"
            title="New conversation"
            className="w-10 h-10 flex items-center justify-center rounded-xl bg-white/[0.05] hover:bg-cyan-400/15 text-cyan-300 border border-white/[0.08] transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Primary Navigation (Exact 8 Minimal Destinations) */}
      <nav aria-label="Main navigation" className="px-3 pt-3 pb-2 space-y-0.5 shrink-0">
        <button className="gx-home" aria-label="Studio" aria-current={activeSection==='studio'?'page':undefined} onClick={()=>handleNavClick('studio')}>
          <LayoutGrid size={17}/>{!isCompactRail && 'Studio'}
        </button>
        {PRIMARY_NAV_ITEMS.map((item) => {
          const Icon = NAV_ICONS[item.id];
          const isActive =
            activeSection !== 'studio' && activeSection !== 'my_llm' &&
            activeSection !== 'server_intelligence' &&
            activePrimaryNavId === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNavClick(item.id)}
              title={isCompactRail ? item.label : undefined}
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center rounded-xl text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 ${
                isCompactRail
                  ? 'justify-center h-10 px-0'
                  : 'gap-3 px-3 py-2.5'
              } ${
                isActive
                  ? 'bg-white/[0.07] text-white border border-white/[0.1]'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] border border-transparent'
              }`}
            >
              <Icon
                className={`w-[18px] h-[18px] shrink-0 ${
                  isActive
                    ? 'text-cyan-400'
                    : item.id === 'security' && emergencyStop
                      ? 'text-red-400'
                      : 'text-slate-500'
                }`}
              />
              {!isCompactRail && <span>{item.label}</span>}
            </button>
          );
        })}

        {/* Dedicated GOD-X LLM v0.1 Workspace Section */}
        <div className="pt-2 mt-2 border-t border-white/[0.06]">
          <button
            type="button"
            onClick={() => handleNavClick('my_llm')}
            title={isCompactRail ? 'MY LLM' : undefined}
            aria-label="MY LLM"
            aria-current={activeSection === 'my_llm' ? 'page' : undefined}
            className={`w-full flex items-center rounded-xl text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 ${
              isCompactRail ? 'justify-center h-10 px-0' : 'gap-3 px-3 py-2.5'
            } ${
              activeSection === 'my_llm'
                ? 'bg-cyan-400/12 text-white border border-cyan-400/35'
                : 'text-slate-300 hover:text-white hover:bg-white/[0.05] border border-transparent'
            }`}
          >
            <BrainCircuit
              className={`w-[18px] h-[18px] shrink-0 ${
                activeSection === 'my_llm' ? 'text-cyan-400' : 'text-cyan-400/80'
              }`}
            />
            {!isCompactRail && <span>MY LLM</span>}
          </button>

          <button
            type="button"
            onClick={() => handleNavClick('server_intelligence')}
            title={isCompactRail ? 'Server Intelligence' : undefined}
            aria-label="Server Intelligence"
            aria-current={activeSection === 'server_intelligence' ? 'page' : undefined}
            className={`mt-1 w-full flex items-center rounded-xl text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 ${
              isCompactRail ? 'justify-center h-10 px-0' : 'gap-3 px-3 py-2.5'
            } ${
              activeSection === 'server_intelligence'
                ? 'bg-cyan-400/12 text-white border border-cyan-400/35'
                : 'text-slate-300 hover:text-white hover:bg-white/[0.05] border border-transparent'
            }`}
          >
            <ServerCog
              className={`w-[18px] h-[18px] shrink-0 ${
                activeSection === 'server_intelligence' ? 'text-cyan-400' : 'text-cyan-400/80'
              }`}
            />
            {!isCompactRail && <span>Server Intelligence</span>}
          </button>
        </div>
      </nav>

      {/* Searchable Conversation History (Shown when expanded) */}
      {!isCompactRail ? (
        <div className="flex-1 min-h-0 flex flex-col border-t border-white/[0.06] mt-2 pt-3 px-3">
          <div className="flex items-center justify-between gap-2 px-1 mb-2.5">
            <span className="text-xs font-medium text-slate-400">Recent Chats</span>
            <button
              type="button"
              onClick={handleNewChat}
              aria-label="New conversation"
              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-cyan-300 hover:text-white bg-cyan-400/10 hover:bg-cyan-400/20 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New</span>
            </button>
          </div>

          {/* Conversation Search */}
          <div className="relative mb-2.5">
            <Search
              aria-hidden="true"
              className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search chats..."
              aria-label="Search conversations"
              className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-[#0d131d] border border-white/[0.07] rounded-lg text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/45 transition-colors"
            />
          </div>

          {/* Thread List */}
          <div className="flex-1 overflow-y-auto space-y-0.5 pb-2 pr-0.5">
            {filteredConversations.length === 0 ? (
              <p className="text-xs text-slate-500 px-2 py-4">
                {searchQuery.trim()
                  ? 'No matching conversations.'
                  : 'Start a conversation to build history.'}
              </p>
            ) : (
              filteredConversations.map((conv) => {
                const isSelected =
                  activePrimaryNavId === 'chat' && conv.id === activeConversationId;
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-center gap-1 rounded-lg px-2.5 py-2 transition-colors ${
                      isSelected
                        ? 'bg-white/[0.06] text-white'
                        : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.03]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handlePickConversation(conv.id)}
                      className="flex-1 min-w-0 text-left cursor-pointer"
                    >
                      <span className="block text-xs font-medium truncate">{conv.title}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void onDeleteConversation(conv.id)}
                      aria-label={`Delete conversation ${conv.title}`}
                      className="p-1 text-slate-600 hover:text-red-400 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity shrink-0 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1" />
      )}

      {/* Bottom Operator Account Footer */}
      <div className="p-3 border-t border-white/[0.06] shrink-0">
        {isCompactRail ? (
          <div className="flex flex-col items-center gap-2">
            <button
              type="button"
              onClick={() => handleNavClick('settings')}
              title={displayName}
              aria-label={`Account settings for ${displayName}`}
              className="w-10 h-10 rounded-full bg-[#141b28] border border-white/[0.1] flex items-center justify-center overflow-hidden hover:border-cyan-400/40 transition-colors cursor-pointer"
            >
              {photoURL ? (
                <img
                  src={photoURL}
                  alt={displayName}
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                <UserIcon className="w-4 h-4 text-slate-300" />
              )}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl bg-[#0e141f] border border-white/[0.06]">
              <button
                type="button"
                onClick={() => handleNavClick('settings')}
                className="flex items-center gap-2.5 min-w-0 text-left flex-1 cursor-pointer"
              >
                <div className="w-8 h-8 rounded-full bg-[#161f30] border border-white/[0.1] flex items-center justify-center overflow-hidden shrink-0">
                  {photoURL ? (
                    <img
                      src={photoURL}
                      alt={displayName}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <UserIcon className="w-4 h-4 text-slate-300" />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-medium text-white truncate">{displayName}</p>
                  <p className="text-[11px] text-slate-500 truncate">
                    {isSignedIn ? 'Cloud Sync Active' : 'Preview Session'}
                  </p>
                </div>
              </button>

              {isSignedIn ? (
                <button
                  type="button"
                  onClick={onSignOut}
                  aria-label="Sign out"
                  title="Sign out"
                  className="p-1.5 text-slate-500 hover:text-white rounded-lg hover:bg-white/[0.05] transition-colors shrink-0 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onSignIn}
                  aria-label="Sign in with Google"
                  title="Sign in with Google"
                  className="p-1.5 text-cyan-400 hover:text-cyan-300 rounded-lg hover:bg-cyan-400/10 transition-colors shrink-0 cursor-pointer"
                >
                  <LogIn className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {!isSignedIn && (
              <button
                type="button"
                onClick={onExitPreview}
                className="w-full text-center text-[11px] text-slate-500 hover:text-slate-300 transition-colors py-0.5 cursor-pointer"
              >
                Return to Sign-In Gate
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Collapsible Sidebar */}
      <aside
        aria-label="GOD-X Sidebar"
        className={`hidden lg:flex shrink-0 flex-col border-r border-white/[0.07] sticky top-0 h-screen transition-[width] duration-200 ease-out ${
          collapsed ? 'w-[72px]' : 'w-[232px]'
        }`}
      >
        {renderSidebarBody(collapsed, false)}
      </aside>

      {/* Mobile Slide-Over Drawer */}
      {mobileOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          className="fixed inset-0 z-50 lg:hidden flex"
        >
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-[2px]"
            onClick={onCloseMobile}
          />
          <div className="relative z-10 w-[280px] max-w-[85vw] border-r border-white/[0.1] h-full shadow-2xl">
            {renderSidebarBody(false, true)}
          </div>
        </div>
      )}
    </>
  );
};
