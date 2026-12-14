const SENSITIVE_ASSIGNMENT_PATTERN =
  /(\b(?:GEMINI_API_KEY|API_KEY|SQL_PASSWORD|SQL_ADMIN_PASSWORD|DATABASE_URL|GOD_INGEST_TOKEN|GOD_SHIELD_MASTER_SEED|GCP_CLOUD_ASSET_ACCESS_TOKEN|ARTEX_RUNNER_TOKEN|POSTGRES_PASSWORD|ANTHROPIC_API_KEY|OPENAI_API_KEY|[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY))\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;

const BEARER_PATTERN = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const OPENAI_STYLE_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/**
 * Redacts API keys, passwords, bearer tokens, connection credentials, and PEM private keys
 * before displaying CLI diagnostics or streaming server logs.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(PEM_BLOCK_PATTERN, '[REDACTED_PRIVATE_KEY]')
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, '$1[REDACTED]')
    .replace(BEARER_PATTERN, '$1[REDACTED]')
    .replace(GOOGLE_API_KEY_PATTERN, '[REDACTED_GOOGLE_KEY]')
    .replace(OPENAI_STYLE_KEY_PATTERN, '[REDACTED_API_KEY]');
}
