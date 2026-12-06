/**
 * Pure helpers guarding Firestore conversation & message queries so preview-only
 * conversation IDs never leak into authenticated Cloud Firestore listeners or writes.
 */

const PREVIEW_CONVERSATION_PREFIX = 'conv_preview_';

/** Returns true when a conversation ID belongs strictly to local unauthenticated preview mode. */
export function isPreviewConversationId(conversationId: string | null | undefined): boolean {
  if (typeof conversationId !== 'string') {
    return false;
  }
  const trimmed = conversationId.trim();
  return trimmed.startsWith(PREVIEW_CONVERSATION_PREFIX);
}

/**
 * Returns true only when `conversationId` is safe to subscribe to or query in Cloud Firestore.
 * Rejects null/empty strings and preview-only IDs like `conv_preview_arch`.
 */
export function canQueryCloudConversation(conversationId: string | null | undefined): conversationId is string {
  if (typeof conversationId !== 'string') {
    return false;
  }
  const trimmed = conversationId.trim();
  if (!trimmed || isPreviewConversationId(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Resolves the conversation ID to write into when sending a chat message while signed in.
 * Returns `null` if `activeConversationId` is missing, is a preview-only ID, or does not
 * exist in the signed-in operator's Cloud Firestore conversations list.
 */
export function resolveWritableCloudConversationId(
  activeConversationId: string | null | undefined,
  cloudConversationIds: readonly string[]
): string | null {
  if (!canQueryCloudConversation(activeConversationId)) {
    return null;
  }
  return cloudConversationIds.includes(activeConversationId) ? activeConversationId : null;
}

/**
 * Clears any preview-only active conversation ID when transitioning to an authenticated
 * Firebase session (or signing out).
 */
export function sanitizeConversationIdForAuthTransition(
  activeConversationId: string | null,
  isSignedIn: boolean
): string | null {
  if (!isSignedIn) {
    return null;
  }
  return isPreviewConversationId(activeConversationId) ? null : activeConversationId;
}
