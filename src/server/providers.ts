import { GoogleGenAI, type Content, type GenerateContentResponse } from '@google/genai';
import {
  GOD_CORE_MODEL,
  GOD_CORE_SYSTEM_INSTRUCTION,
} from '../shared/godCoreLogic.ts';
import type { IntentCategory } from '../shared/types.ts';

export interface ChatTurnInput {
  role: 'user' | 'assistant';
  content: string;
}

export interface StreamCompletionInput {
  prompt: string;
  history: ChatTurnInput[];
  classifiedIntent: IntentCategory;
  agentModuleNote: string;
  signal?: AbortSignal;
}

export interface IntelligenceProviderAdapter {
  readonly id: string;
  readonly name: string;
  readonly environment: 'cloud' | 'local';
  isAvailable(): boolean;
  streamCompletion(input: StreamCompletionInput): AsyncGenerator<string, void, unknown>;
}

let cachedGenAiClient: GoogleGenAI | null = null;

function redactSensitiveTokens(message: string): string {
  return message
    .replace(/\bAIza[0-9A-Za-z\-_]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/=]{12,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9]{12,}\b/g, '[REDACTED_KEY]');
}

export function formatUpstreamGeminiError(err: unknown, modelName = GOD_CORE_MODEL): string {
  const raw = redactSensitiveTokens(err instanceof Error ? err.message : String(err));
  const lower = raw.toLowerCase();

  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return raw;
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
    return raw || 'Upstream Gemini request timed out before completing the response.';
  }
  return raw || 'Unexpected error communicating with GOD Core Gemini service.';
}

function getServerGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Configure your Gemini API key in Settings > Secrets.'
    );
  }
  if (!cachedGenAiClient) {
    cachedGenAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGenAiClient;
}

export class GeminiCloudProviderAdapter implements IntelligenceProviderAdapter {
  public readonly id = 'gemini-cloud';
  public readonly name = 'Google Gemini Cloud';
  public readonly environment = 'cloud' as const;

  public isAvailable(): boolean {
    const key = process.env.GEMINI_API_KEY;
    return Boolean(key && key !== 'MY_GEMINI_API_KEY');
  }

  public async *streamCompletion(
    input: StreamCompletionInput
  ): AsyncGenerator<string, void, unknown> {
    if (input.signal?.aborted) {
      return;
    }

    const ai = getServerGeminiClient();

    const contents: Content[] = [];
    for (const turn of input.history.slice(-16)) {
      const trimmed = turn.content.trim();
      if (!trimmed) continue;
      contents.push({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: trimmed }],
      });
    }
    contents.push({
      role: 'user',
      parts: [{ text: input.prompt }],
    });

    const contextualInstruction = `${GOD_CORE_SYSTEM_INSTRUCTION}

CURRENT REQUEST ROUTING METADATA:
- Classified Intent Domain: ${input.classifiedIntent}
- v0.1 Module Disclosure: ${input.agentModuleNote}`;

    const stream = await ai.models.generateContentStream({
      model: GOD_CORE_MODEL,
      contents,
      config: {
        systemInstruction: contextualInstruction,
        abortSignal: input.signal,
      },
    });

    let emittedAnyText = false;
    let lastFinishReason: string | undefined;
    let blockReason: string | undefined;

    for await (const chunk of stream) {
      if (input.signal?.aborted) {
        return;
      }
      const c = chunk as GenerateContentResponse;
      if (c.promptFeedback?.blockReason) {
        blockReason = String(c.promptFeedback.blockReason);
      }
      const candidateFinish = c.candidates?.[0]?.finishReason;
      if (candidateFinish) {
        lastFinishReason = String(candidateFinish);
      }
      const delta = c.text;
      if (typeof delta === 'string' && delta.length > 0) {
        if (delta.trim().length > 0) {
          emittedAnyText = true;
        }
        yield delta;
      }
    }

    if (!emittedAnyText && !input.signal?.aborted) {
      const reasons = [
        blockReason ? `blockReason=${blockReason}` : null,
        lastFinishReason ? `finishReason=${lastFinishReason}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      throw new Error(
        reasons
          ? `Upstream Gemini completed without generating response text (${reasons}).`
          : 'Upstream Gemini completed without returning any response text.'
      );
    }
  }
}

/**
 * Provider abstraction stub for future local inference nodes (Ollama / vLLM)
 * connected via authenticated outbound WSS + mTLS relay.
 * Never attempts direct localhost or LAN connections from the cloud backend.
 */
export class OllamaLocalBridgeProviderAdapter implements IntelligenceProviderAdapter {
  public readonly id = 'ollama-local';
  public readonly name = 'Ollama Enrolled Node Bridge';
  public readonly environment = 'local' as const;
  private pairedNodeCount = 0;

  public isAvailable(): boolean {
    return this.pairedNodeCount > 0;
  }

  // eslint-disable-next-line require-yield
  public async *streamCompletion(): AsyncGenerator<string, void, unknown> {
    throw new Error(
      'Local inference unavailable: no Windows or Kali Linux node has completed outbound mTLS enrollment.'
    );
  }
}

export const geminiCloudProvider = new GeminiCloudProviderAdapter();
export const ollamaLocalProvider = new OllamaLocalBridgeProviderAdapter();
