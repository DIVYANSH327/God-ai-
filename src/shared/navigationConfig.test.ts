import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRIMARY_NAV_ITEMS,
  TOOL_HUB_MODULES,
  filterConversationsByQuery,
  resolveNavBreadcrumb,
} from './navigationConfig';
import type { ConversationRecord, NavSection } from './types';

test('PRIMARY_NAV_ITEMS exposes the exact 8 minimal navigation destinations starting with Chat', () => {
  const labels = PRIMARY_NAV_ITEMS.map((item) => item.label);
  assert.deepEqual(labels, [
    'Chat',
    'Voice',
    'Vision',
    'Research',
    'Security',
    'Knowledge',
    'Tools',
    'Settings',
  ]);
});

test('Every preserved GOD-X subsystem remains reachable via primary nav or Tools Hub', () => {
  const allKnownSections: NavSection[] = [
    'chat',
    'voice',
    'visionbench',
    'research',
    'security',
    'knowledge',
    'tools',
    'settings',
    'quantum_shield',
    'sentinel',
    'discovery',
    'kaggle',
    'agent_command',
    'agent_marketplace',
    'integrations',
    'dashboard',
    'webintel',
    'serverintel',
    'cveintel',
    'monitors',
    'network',
    'behaviour',
    'agents',
    'memory',
    'automation',
    'vision',
  ];
  const reachable = new Set<NavSection>([
    ...PRIMARY_NAV_ITEMS.map((i) => i.id),
    ...TOOL_HUB_MODULES.map((m) => m.id),
  ]);
  for (const section of allKnownSections) {
    assert.equal(reachable.has(section), true, `Missing section from navigation: ${section}`);
  }
});

test('resolveNavBreadcrumb maps primary routes directly and sub-tools back to Tools', () => {
  const chatCrumb = resolveNavBreadcrumb('chat');
  assert.equal(chatCrumb.activePrimaryNavId, 'chat');
  assert.equal(chatCrumb.parentLabel, null);
  assert.equal(chatCrumb.currentLabel, 'Chat');

  const shieldCrumb = resolveNavBreadcrumb('quantum_shield');
  assert.equal(shieldCrumb.activePrimaryNavId, 'tools');
  assert.equal(shieldCrumb.parentLabel, 'Tools');
  assert.equal(shieldCrumb.parentSection, 'tools');
  assert.equal(shieldCrumb.currentLabel, 'Quantum Shield');
});

test('filterConversationsByQuery filters by title, preview text, and intent case-insensitively', () => {
  const items: ConversationRecord[] = [
    {
      id: 'c1',
      userId: 'u1',
      title: 'Hybrid Architecture Notes',
      lastIntent: 'research',
      lastMessagePreview: 'Cloud KMS envelope encryption overview',
      messageCount: 4,
      createdAtMs: 1000,
      updatedAtMs: 2000,
    },
    {
      id: 'c2',
      userId: 'u1',
      title: 'TypeScript Rate Limiter',
      lastIntent: 'coding',
      lastMessagePreview: 'Token bucket implementation',
      messageCount: 2,
      createdAtMs: 1000,
      updatedAtMs: 1500,
    },
  ];

  assert.equal(filterConversationsByQuery(items, '').length, 2);
  assert.equal(filterConversationsByQuery(items, 'envelope').map((c) => c.id).join(','), 'c1');
  assert.equal(filterConversationsByQuery(items, 'CODING').map((c) => c.id).join(','), 'c2');
  assert.equal(filterConversationsByQuery(items, 'nonexistent').length, 0);
});
