import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canQueryCloudConversation,
  isPreviewConversationId,
  resolveWritableCloudConversationId,
  sanitizeConversationIdForAuthTransition,
} from './conversationState';

test('isPreviewConversationId detects preview-only conversation IDs', () => {
  assert.equal(isPreviewConversationId('conv_preview_arch'), true);
  assert.equal(isPreviewConversationId('conv_preview_custom'), true);
  assert.equal(isPreviewConversationId('conv_1765000000_abc123'), false);
  assert.equal(isPreviewConversationId(null), false);
  assert.equal(isPreviewConversationId(''), false);
});

test('canQueryCloudConversation blocks preview IDs and empty IDs from Firestore listeners', () => {
  assert.equal(canQueryCloudConversation('conv_preview_arch'), false);
  assert.equal(canQueryCloudConversation(''), false);
  assert.equal(canQueryCloudConversation('   '), false);
  assert.equal(canQueryCloudConversation(null), false);
  assert.equal(canQueryCloudConversation('conv_1765000000_real'), true);
});

test('sanitizeConversationIdForAuthTransition clears preview IDs when signing in or signing out', () => {
  assert.equal(sanitizeConversationIdForAuthTransition('conv_preview_arch', true), null);
  assert.equal(sanitizeConversationIdForAuthTransition('conv_1765000000_real', true), 'conv_1765000000_real');
  assert.equal(sanitizeConversationIdForAuthTransition('conv_1765000000_real', false), null);
  assert.equal(sanitizeConversationIdForAuthTransition(null, true), null);
});

test('resolveWritableCloudConversationId rejects preview or nonexistent conversation IDs', () => {
  const cloudIds = ['conv_1765000000_a', 'conv_1765000001_b'];
  assert.equal(resolveWritableCloudConversationId('conv_preview_arch', cloudIds), null);
  assert.equal(resolveWritableCloudConversationId('conv_nonexistent', cloudIds), null);
  assert.equal(resolveWritableCloudConversationId(null, cloudIds), null);
  assert.equal(resolveWritableCloudConversationId('conv_1765000000_a', cloudIds), 'conv_1765000000_a');
});
