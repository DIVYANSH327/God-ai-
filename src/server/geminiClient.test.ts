import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_GEMINI_MODEL,
  MAX_GEMINI_PROMPT_CHARS,
  askGemini,
  formatSafeGeminiError,
  getServerGeminiClient,
  isGeminiConfigured,
  isRetryableGeminiError,
  redactSensitiveTokens,
  resolveGeminiModel,
  resetGeminiClientCacheForTesting,
  withGeminiTimeoutAndRetry,
} from './geminiClient.ts';

const ORIGINAL_KEY = process.env.GEMINI_API_KEY;
const ORIGINAL_MODEL = process.env.GEMINI_MODEL;

afterEach(() => {
  resetGeminiClientCacheForTesting();
  if (ORIGINAL_KEY === undefined) {
    delete process.env.GEMINI_API_KEY;
  } else {
    process.env.GEMINI_API_KEY = ORIGINAL_KEY;
  }
  if (ORIGINAL_MODEL === undefined) {
    delete process.env.GEMINI_MODEL;
  } else {
    process.env.GEMINI_MODEL = ORIGINAL_MODEL;
  }
});

describe('Centralized Server-Side Gemini Client', () => {
  it('defaults to gemini-4-hydrogen when GEMINI_MODEL is unset and validates overrides', () => {
    assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-4-hydrogen');
    assert.equal(resolveGeminiModel({ env: {} }), 'gemini-4-hydrogen');
    assert.equal(resolveGeminiModel({ env: { GEMINI_MODEL: 'gemini-2.5-flash' } }), 'gemini-2.5-flash');
    assert.equal(
      resolveGeminiModel({ env: { GEMINI_MODEL: 'bad model with spaces; rm -rf' } }),
      'gemini-4-hydrogen'
    );
    assert.equal(
      resolveGeminiModel({
        env: { GEMINI_MODEL: 'gemini-2.5-flash', GOD_VISION_MODEL: 'gemini-helium' },
        overrideEnvVar: 'GOD_VISION_MODEL',
      }),
      'gemini-helium'
    );
  });

  it('rejects missing or placeholder GEMINI_API_KEY and caches client instances per key', () => {
    assert.equal(isGeminiConfigured({}), false);
    assert.equal(isGeminiConfigured({ GEMINI_API_KEY: 'MY_GEMINI_API_KEY' }), false);
    assert.equal(isGeminiConfigured({ GEMINI_API_KEY: 'test-server-key-value' }), true);

    assert.throws(
      () => getServerGeminiClient({ env: {} }),
      /GEMINI_API_KEY is not configured/i
    );
    assert.throws(
      () => getServerGeminiClient({ env: { GEMINI_API_KEY: 'MY_GEMINI_API_KEY' } }),
      /GEMINI_API_KEY is not configured/i
    );

    const a = getServerGeminiClient({ env: { GEMINI_API_KEY: 'unit-test-key-alpha' } });
    const b = getServerGeminiClient({ env: { GEMINI_API_KEY: 'unit-test-key-alpha' } });
    const c = getServerGeminiClient({ env: { GEMINI_API_KEY: 'unit-test-key-beta' } });
    assert.equal(a, b, 'same API key must reuse cached client');
    assert.notEqual(a, c, 'rotated API key must refresh cached client');
  });

  it('redacts API keys, bearer tokens, and query secrets from error messages', () => {
    const sample =
      'Request failed for https://example.com?key=secretQueryVal123 using AIzaSyTestFakeKeyValue1234567890 and Bearer abcdefghijklmnopqrstuvwxyz';
    const redacted = redactSensitiveTokens(sample);
    assert.doesNotMatch(redacted, /AIzaSyTestFakeKeyValue1234567890/);
    assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz/);
    assert.doesNotMatch(redacted, /secretQueryVal123/);
    assert.match(redacted, /\[REDACTED_KEY\]/);
    assert.match(redacted, /Bearer \[REDACTED_TOKEN\]/);
    assert.match(redacted, /\[REDACTED\]/);

    const authMsg = formatSafeGeminiError(
      new Error('401 API_KEY_INVALID: AIzaSyTestFakeKeyValue1234567890')
    );
    assert.match(authMsg, /authentication error/i);
    assert.doesNotMatch(authMsg, /AIza/);

    const quotaMsg = formatSafeGeminiError(new Error('429 RESOURCE_EXHAUSTED quota exceeded'));
    assert.match(quotaMsg, /rate limit or quota/i);

    const notFoundMsg = formatSafeGeminiError(new Error('404 NOT_FOUND'), 'gemini-test-model');
    assert.match(notFoundMsg, /gemini-test-model/);
  });

  it('retries only transient upstream errors with bounded backoff and enforces timeouts', async () => {
    assert.equal(isRetryableGeminiError(new Error('429 RESOURCE_EXHAUSTED')), true);
    assert.equal(isRetryableGeminiError(new Error('503 Service UNAVAILABLE')), true);
    assert.equal(isRetryableGeminiError(new Error('400 INVALID_ARGUMENT')), false);
    assert.equal(isRetryableGeminiError(new Error('403 PERMISSION_DENIED')), false);
    assert.equal(isRetryableGeminiError(new Error('GEMINI_API_KEY is not configured')), false);

    let attempts = 0;
    const retryDelays: number[] = [];
    const value = await withGeminiTimeoutAndRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error('503 UNAVAILABLE temporary blip');
        }
        return 'ok-after-retry';
      },
      {
        maxRetries: 2,
        baseDelayMs: 20,
        sleepFn: async (ms) => {
          retryDelays.push(ms);
        },
      }
    );
    assert.equal(value, 'ok-after-retry');
    assert.equal(attempts, 3);
    assert.deepEqual(retryDelays, [20, 40]);

    let nonRetryAttempts = 0;
    await assert.rejects(
      () =>
        withGeminiTimeoutAndRetry(
          async () => {
            nonRetryAttempts += 1;
            throw new Error('400 INVALID_ARGUMENT');
          },
          { maxRetries: 3, sleepFn: async () => undefined }
        ),
      /INVALID_ARGUMENT/
    );
    assert.equal(nonRetryAttempts, 1, 'non-retryable 400 error must not retry');

    await assert.rejects(
      () =>
        withGeminiTimeoutAndRetry(
          async () =>
            new Promise((resolve) => {
              const t = setTimeout(() => resolve('late'), 500);
              t.unref?.();
            }),
          { timeoutMs: 60, maxRetries: 0, operationName: 'timeout_test' }
        ),
      /timed out/i
    );

    let timeoutAttempts = 0;
    let timeoutSignalAborted = false;
    await assert.rejects(
      () =>
        withGeminiTimeoutAndRetry(
          async (signal) => {
            timeoutAttempts += 1;
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => {
                timeoutSignalAborted = true;
                resolve();
              }, { once: true });
            });
            throw signal.reason ?? new Error('aborted');
          },
          { timeoutMs: 60, maxRetries: 3, operationName: 'no_duplicate_timeout_test' }
        ),
      /timed out/i
    );
    assert.equal(timeoutSignalAborted, true, 'timeout must abort the attempt signal');
    assert.equal(timeoutAttempts, 1, 'uncertain timed-out generation must not be retried');
  });

  it('validates prompt bounds and calls Interactions API with store=false in askGemini()', async () => {
    let capturedPayload: Record<string, unknown> | null = null;
    const mockClient = {
      interactions: {
        create: async (payload: Record<string, unknown>) => {
          capturedPayload = payload;
          return { output_text: '  Hello from GOD-X backend.  ' };
        },
      },
    } as unknown as Parameters<typeof askGemini>[1] extends infer O
      ? O extends { client?: infer C }
        ? C
        : never
      : never;

    await assert.rejects(
      () => askGemini('   ', { client: mockClient }),
      /non-empty prompt/i
    );
    await assert.rejects(
      () => askGemini('x'.repeat(MAX_GEMINI_PROMPT_CHARS + 1), { client: mockClient }),
      /exceeds the allowed size/i
    );

    const answer = await askGemini('Summarize defense posture', {
      client: mockClient,
      systemInstruction: 'Respond concisely.',
    });
    assert.equal(answer, 'Hello from GOD-X backend.');
    assert.ok(capturedPayload);
    assert.equal(capturedPayload['model'], 'gemini-4-hydrogen');
    assert.equal(capturedPayload['input'], 'Summarize defense posture');
    assert.equal(capturedPayload['system_instruction'], 'Respond concisely.');
    assert.equal(capturedPayload['store'], false);
  });

  it('surfaces safe redacted errors when askGemini() encounters empty or failing upstream responses', async () => {
    const emptyClient = {
      interactions: {
        create: async () => ({ output_text: '   ' }),
      },
    } as unknown as Parameters<typeof askGemini>[1] extends infer O
      ? O extends { client?: infer C }
        ? C
        : never
      : never;

    await assert.rejects(() => askGemini('hello', { client: emptyClient }), /empty response/i);

    const secretLeakingClient = {
      interactions: {
        create: async () => {
          throw new Error('403 PERMISSION_DENIED key=AIzaSyShouldNeverLeak1234567890ABCD');
        },
      },
    } as unknown as Parameters<typeof askGemini>[1] extends infer O
      ? O extends { client?: infer C }
        ? C
        : never
      : never;

    await assert.rejects(
      () => askGemini('hello', { client: secretLeakingClient, maxRetries: 0 }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /authentication error/i);
        assert.doesNotMatch(msg, /AIzaSyShouldNeverLeak/);
        return true;
      }
    );
  });
});

it('passes a live attempt signal to Interactions and cancels without a retry', async () => {
  const caller = new AbortController();
  let attempts = 0;
  let observedAbort = false;
  const client = {
    interactions: {
      create: (_payload: unknown, options: { signal: AbortSignal }) => {
        attempts++;
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => {
            observedAbort = true;
            reject(options.signal.reason);
          }, { once: true });
        });
      },
    },
  } as unknown as NonNullable<Parameters<typeof askGemini>[1]>['client'];
  const pending = askGemini('Cancel this request', { client, signal: caller.signal, timeoutMs: 500 });
  caller.abort();
  await assert.rejects(pending);
  assert.equal(observedAbort, true);
  assert.equal(attempts, 1);
});
