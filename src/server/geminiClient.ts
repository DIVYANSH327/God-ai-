import { GoogleGenAI } from '@google/genai';
import { GOD_CORE_MODEL } from '../shared/godCoreLogic.ts';

export const DEFAULT_GEMINI_MODEL = GOD_CORE_MODEL; // 'gemini-4-hydrogen'
export const MAX_GEMINI_PROMPT_CHARS = 20_000;
export const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;
export const DEFAULT_GEMINI_MAX_RETRIES = 2;
export const DEFAULT_GEMINI_BASE_RETRY_DELAY_MS = 250;
export const MAX_GEMINI_RETRY_DELAY_MS = 2_000;

const SAFE_MODEL_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._\-/]{1,127}$/;

let cachedDefaultClient: GoogleGenAI | null = null;
let cachedDefaultKey: string | null = null;
const cachedVersionedClients = new Map<string, { apiKey: string; client: GoogleGenAI }>();

export function redactSensitiveTokens(message: string): string {
  return message
    .replace(/\bAIza[0-9A-Za-z\-_]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/=]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bghp_[A-Za-z0-9]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
}

export function formatSafeGeminiError(
  err: unknown,
  modelName = resolveGeminiModel()
): string {
  const raw = redactSensitiveTokens(err instanceof Error ? err.message : String(err)).trim();
  const lower = raw.toLowerCase();

  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return 'GEMINI_API_KEY is not configured on the server. Configure your Gemini API key in Settings > Secrets.';
  }
  if (
    raw.includes('API_KEY_INVALID') ||
    raw.includes('PERMISSION_DENIED') ||
    /\b(401|403)\b/.test(raw) ||
    lower.includes('unauthenticated')
  ) {
    return 'Gemini API authentication error. Please verify your server-side GEMINI_API_KEY configuration.';
  }
  if (
    raw.includes('RESOURCE_EXHAUSTED') ||
    /\b429\b/.test(raw) ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    return 'Gemini API rate limit or quota reached. Wait briefly or check your Gemini quota before retrying.';
  }
  if (raw.includes('NOT_FOUND') || /\b404\b/.test(raw)) {
    return `Requested Gemini model (${modelName}) was not found or is unavailable on the upstream API.`;
  }
  if (
    (err instanceof Error && err.name === 'AbortError') ||
    lower.includes('timed out') ||
    lower.includes('timeout')
  ) {
    return 'Upstream Gemini request timed out before completing the response.';
  }
  if (
    lower.includes('unavailable') ||
    /\b(500|502|503|504)\b/.test(raw) ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset')
  ) {
    return 'Gemini service is temporarily unavailable. Please try again shortly.';
  }
  return raw ? raw.slice(0, 320) : 'Unexpected error communicating with GOD Core Gemini service.';
}

export function readServerGeminiApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const apiKey = env.GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Configure your Gemini API key in Settings > Secrets.'
    );
  }
  return apiKey;
}

export function isGeminiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const key = env.GEMINI_API_KEY?.trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

export function resolveGeminiModel(
  options?: { overrideEnvVar?: string; env?: NodeJS.ProcessEnv; fallbackModel?: string }
): string {
  const env = options?.env ?? process.env;
  const fallback = options?.fallbackModel ?? DEFAULT_GEMINI_MODEL;

  const overrideVal = options?.overrideEnvVar ? env[options.overrideEnvVar]?.trim() : '';
  if (overrideVal && SAFE_MODEL_NAME_REGEX.test(overrideVal)) {
    return overrideVal;
  }

  const envModel = env.GEMINI_MODEL?.trim() ?? '';
  if (envModel && SAFE_MODEL_NAME_REGEX.test(envModel)) {
    return envModel;
  }

  return fallback;
}

/**
 * Returns a cached server-side GoogleGenAI client reading GEMINI_API_KEY strictly from
 * server-side environment configuration. Never import this module into browser code.
 */
export function getServerGeminiClient(options?: {
  apiVersion?: string;
  env?: NodeJS.ProcessEnv;
}): GoogleGenAI {
  const apiKey = readServerGeminiApiKey(options?.env ?? process.env);
  const apiVersion = options?.apiVersion?.trim();

  if (apiVersion) {
    const cacheKey = apiVersion;
    const cached = cachedVersionedClients.get(cacheKey);
    if (cached && cached.apiKey === apiKey) {
      return cached.client;
    }
    const client = new GoogleGenAI({
      apiKey,
      apiVersion,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedVersionedClients.set(cacheKey, { apiKey, client });
    return client;
  }

  if (cachedDefaultClient && cachedDefaultKey === apiKey) {
    return cachedDefaultClient;
  }

  cachedDefaultClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  cachedDefaultKey = apiKey;
  return cachedDefaultClient;
}

export function resetGeminiClientCacheForTesting(): void {
  cachedDefaultClient = null;
  cachedDefaultKey = null;
  cachedVersionedClients.clear();
}

export function isRetryableGeminiError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'AbortError') {
    return false;
  }
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();

  // Never retry auth, invalid request, missing key, or not-found errors
  if (
    message.includes('gemini_api_key is not configured') ||
    message.includes('api_key_invalid') ||
    message.includes('permission_denied') ||
    message.includes('invalid_argument') ||
    message.includes('unauthenticated') ||
    message.includes('not_found') ||
    /\b(400|401|403|404)\b/.test(message)
  ) {
    return false;
  }

  return (
    message.includes('resource_exhausted') ||
    message.includes('unavailable') ||
    message.includes('deadline_exceeded') ||
    message.includes('rate limit') ||
    message.includes('fetch failed') ||
    message.includes('econnreset') ||
    message.includes('etimedout') ||
    message.includes('network') ||
    /\b(429|500|502|503|504)\b/.test(message)
  );
}

export interface GeminiRetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  operationName?: string;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { operation: string; attempt: number; delayMs: number; reason: string }) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Operation aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Operation aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mergeAbortSignals(
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const abortWith = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };

  if (callerSignal?.aborted) {
    abortWith(callerSignal);
  }
  if (timeoutSignal.aborted) {
    abortWith(timeoutSignal);
  }

  const onCallerAbort = () => callerSignal && abortWith(callerSignal);
  const onTimeoutAbort = () => abortWith(timeoutSignal);

  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      timeoutSignal.removeEventListener('abort', onTimeoutAbort);
    },
  };
}

/**
 * Executes a Gemini SDK call with per-attempt timeout enforcement and bounded
 * exponential backoff retries exclusively for transient upstream failures.
 */
export async function withGeminiTimeoutAndRetry<T>(
  task: (attemptSignal: AbortSignal) => Promise<T>,
  options?: GeminiRetryOptions
): Promise<T> {
  const timeoutMs = Math.max(50, Math.min(options?.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS, 180_000));
  const maxRetries = Math.max(0, Math.min(options?.maxRetries ?? DEFAULT_GEMINI_MAX_RETRIES, 4));
  const baseDelayMs = Math.max(10, Math.min(options?.baseDelayMs ?? DEFAULT_GEMINI_BASE_RETRY_DELAY_MS, 1_000));
  const operationName = options?.operationName ?? 'gemini_request';
  const sleep = options?.sleepFn ?? defaultSleep;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Gemini request was cancelled by caller.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Gemini request (${operationName}) timed out after ${timeoutMs}ms.`);
      err.name = 'AbortError';
      timeoutController.abort(err);
    }, timeoutMs);

    const { signal: attemptSignal, cleanup } = mergeAbortSignals(
      options?.signal,
      timeoutController.signal
    );

    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutController.signal.addEventListener(
          'abort',
          () => {
            const reason =
              timeoutController.signal.reason instanceof Error
                ? timeoutController.signal.reason
                : new Error(`Gemini request (${operationName}) timed out after ${timeoutMs}ms.`);
            reject(reason);
          },
          { once: true }
        );
      });

      const result = await Promise.race([task(attemptSignal), timeoutPromise]);
      return result;
    } catch (err) {
      lastError = err;

      if (options?.signal?.aborted) {
        throw err;
      }

      // A timeout is an uncertain upstream outcome: the SDK may still be processing
      // or billing the request even after the local wait has expired. Do not launch
      // a duplicate paid generation request unless the SDK call itself failed with
      // a known transient response. The task still receives attemptSignal and must
      // forward it to the SDK's abortSignal option where supported.
      const canRetry = attempt < maxRetries && !timedOut && isRetryableGeminiError(err);
      if (!canRetry) {
        throw err;
      }

      const delayMs = Math.min(baseDelayMs * Math.pow(2, attempt), MAX_GEMINI_RETRY_DELAY_MS);
      const reason = redactSensitiveTokens(err instanceof Error ? err.message : String(err)).slice(0, 160);
      options?.onRetry?.({
        operation: operationName,
        attempt: attempt + 1,
        delayMs,
        reason,
      });
      await sleep(delayMs, options?.signal);
    } finally {
      clearTimeout(timeoutTimer);
      cleanup();
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Unexpected failure communicating with Gemini API.');
}

export interface AskGeminiOptions {
  model?: string;
  systemInstruction?: string;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  client?: Pick<GoogleGenAI, 'interactions'>;
}

/**
 * Validated, bounded, server-only Gemini text helper built on @google/genai v3.6.1
 * Interactions API (`store: false` by default so prompts are not retained server-side).
 * Never import this module into frontend/browser code.
 */
export async function askGemini(prompt: string, options?: AskGeminiOptions): Promise<string> {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('A non-empty prompt is required.');
  }
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length > MAX_GEMINI_PROMPT_CHARS) {
    throw new Error(`Prompt exceeds the allowed size (${MAX_GEMINI_PROMPT_CHARS} characters).`);
  }

  const candidateModel = options?.model?.trim();
  const model =
    candidateModel && SAFE_MODEL_NAME_REGEX.test(candidateModel)
      ? candidateModel
      : resolveGeminiModel();

  const ai = options?.client ?? getServerGeminiClient();
  const startedAt = Date.now();

  try {
    const interaction = await withGeminiTimeoutAndRetry(
      async (signal) =>
        ai.interactions.create({
          model,
          input: trimmedPrompt,
          ...(options?.systemInstruction ? { system_instruction: options.systemInstruction } : {}),
          store: false,
        }, { signal }),
      {
        timeoutMs: options?.timeoutMs,
        maxRetries: options?.maxRetries,
        signal: options?.signal,
        operationName: 'askGemini',
      }
    );

    const answer = typeof interaction?.output_text === 'string' ? interaction.output_text.trim() : '';
    if (!answer) {
      throw new Error('Gemini returned an empty response.');
    }

    return answer;
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const safeMsg = formatSafeGeminiError(err, model);
    console.warn(`[GOD-X Gemini] askGemini failed (model=${model}, elapsedMs=${elapsedMs}): ${safeMsg}`);
    throw new Error(safeMsg);
  }
}
