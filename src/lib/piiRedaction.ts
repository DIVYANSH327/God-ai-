/**
 * Client-side PII redaction utilities ensuring email addresses, Firebase UIDs,
 * and bearer credentials are never emitted to browser console logs or user-visible
 * error boundaries.
 */

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi;
const FIRESTORE_USER_PATH_PATTERN = /\b(users\/)([^/\s,)"'|]+)/gi;
const UID_FIELD_PATTERN = /("(?:userId|uid|ownerUid|email)"\s*:\s*)"[^"]*"/gi;

export function redactFirestorePath(path: string | null): string | null {
  if (!path) return path;
  return path.replace(FIRESTORE_USER_PATH_PATTERN, '$1[redacted-uid]');
}

export function sanitizeClientErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '');
  return text
    .replace(EMAIL_PATTERN, '[redacted-email]')
    .replace(BEARER_PATTERN, 'Bearer [redacted-token]')
    .replace(FIRESTORE_USER_PATH_PATTERN, '$1[redacted-uid]')
    .replace(UID_FIELD_PATTERN, '$1"[redacted]"')
    .slice(0, 600);
}
