import type { IntentClassificationResult } from './types.ts';
import { GOD_CORE_MODEL } from './godCoreLogic.ts';

export interface ConsumedChatStreamResult {
  text: string;
  modelUsed: string;
  agentModuleNote?: string;
  meta: IntentClassificationResult | null;
  doneReceived: boolean;
  chunkCount: number;
}

export interface ConsumeStreamCallbacks {
  onMeta?: (meta: IntentClassificationResult) => void;
  onDelta?: (delta: string, accumulated: string) => void;
}

/**
 * Parses an SSE Response body reliably:
 * - Normalizes CRLF (\r\n) line endings cleanly
 * - Reassembles multi-chunk JSON payloads across arbitrary read boundaries
 * - Flushes trailing un-terminated buffer on EOF
 * - Fails explicitly on `event: error` or empty accumulated content (NEVER substitutes a fake reply)
 */
export async function consumeGodCoreSseResponse(
  response: Response,
  callbacks: ConsumeStreamCallbacks = {}
): Promise<ConsumedChatStreamResult> {
  if (!response.body) {
    throw new Error('GOD Core streaming response did not include a readable body.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  let chunkCount = 0;
  let finalModel = GOD_CORE_MODEL;
  let finalNote: string | undefined;
  let finalMeta: IntentClassificationResult | null = null;
  let doneReceived = false;

  const processBlock = (rawBlock: string) => {
    const trimmedBlock = rawBlock.trim();
    if (!trimmedBlock) return;

    const lines = trimmedBlock.split('\n');
    let eventType = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(':')) continue; // SSE comment / keep-alive heartbeat
      if (line.startsWith('event:')) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    const dataRaw = dataLines.join('\n').trim();
    if (!dataRaw) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataRaw) as Record<string, unknown>;
    } catch {
      throw new Error('Malformed server event payload received from GOD Core stream.');
    }

    if (eventType === 'meta') {
      const meta = parsed as unknown as IntentClassificationResult;
      finalMeta = meta;
      callbacks.onMeta?.(meta);
    } else if (eventType === 'delta') {
      const deltaText = typeof parsed.text === 'string' ? parsed.text : '';
      if (deltaText.length > 0) {
        accumulated += deltaText;
        chunkCount += 1;
        callbacks.onDelta?.(deltaText, accumulated);
      }
    } else if (eventType === 'done') {
      doneReceived = true;
      if (typeof parsed.modelUsed === 'string' && parsed.modelUsed.trim()) {
        finalModel = parsed.modelUsed;
      }
      if (typeof parsed.agentModuleNote === 'string' && parsed.agentModuleNote.trim()) {
        finalNote = parsed.agentModuleNote;
      }
    } else if (eventType === 'error') {
      const errMessage =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error
          : 'GOD Core stream failed with an unspecified error.';
      throw new Error(errMessage);
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      processBlock(block);
    }
  }

  // Flush final decoder bytes and any trailing SSE block without a final \n\n
  const tail = decoder.decode().replace(/\r\n/g, '\n');
  if (tail) {
    buffer += tail;
  }
  if (buffer.trim()) {
    const remainingBlocks = buffer.split('\n\n');
    for (const block of remainingBlocks) {
      processBlock(block);
    }
  }

  if (!accumulated.trim()) {
    throw new Error(
      'Model stream completed without returning any response text. Your prompt was preserved so you can retry.'
    );
  }

  if (!doneReceived) {
    throw new Error(
      'Model stream ended unexpectedly before completion confirmation. Your prompt was preserved so you can retry.'
    );
  }

  return {
    text: accumulated,
    modelUsed: finalModel,
    agentModuleNote: finalNote,
    meta: finalMeta,
    doneReceived,
    chunkCount,
  };
}

/**
 * Guard helper ensuring failed or empty generations NEVER create phantom assistant records in Firestore.
 */
export function shouldPersistAssistantMessage(outcome: {
  ok: boolean;
  content: string;
}): boolean {
  if (!outcome.ok) return false;
  const trimmed = outcome.content.trim();
  if (!trimmed) return false;
  if (trimmed === 'No response content returned by model.') return false;
  return true;
}
