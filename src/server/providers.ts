import { type Content, type GenerateContentResponse } from '@google/genai';
import {
  GOD_CORE_SYSTEM_INSTRUCTION,
} from '../shared/godCoreLogic.ts';
import type { IntentCategory } from '../shared/types.ts';
import {
  formatSafeGeminiError,
  getServerGeminiClient,
  isGeminiConfigured,
  resolveGeminiModel,
} from './geminiClient.ts';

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

export function formatUpstreamGeminiError(err: unknown, modelName = resolveGeminiModel()): string {
  return formatSafeGeminiError(err, modelName);
}

export class GeminiCloudProviderAdapter implements IntelligenceProviderAdapter {
  public readonly id = 'gemini-cloud';
  public readonly name = 'Google Gemini Cloud';
  public readonly environment = 'cloud' as const;

  public isAvailable(): boolean {
    return isGeminiConfigured();
  }

  public async *streamCompletion(
    input: StreamCompletionInput
  ): AsyncGenerator<string, void, unknown> {
    if (input.signal?.aborted) {
      return;
    }

    const ai = getServerGeminiClient();
    const model = resolveGeminiModel();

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
      model,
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
