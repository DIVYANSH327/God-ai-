import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createAuthMiddlewares } from './authMiddleware.ts';
import { createGodCoreChatRouter } from './chatRoutes.ts';
import {
  geminiCloudProvider,
  type IntelligenceProviderAdapter,
  type StreamCompletionInput,
} from './providers.ts';
import {
  consumeGodCoreSseResponse,
  shouldPersistAssistantMessage,
} from '../shared/chatStreamClient.ts';

function buildTestApp(params: {
  provider: IntelligenceProviderAdapter;
  timeoutMs?: number;
}) {
  const { requireVerifiedFirebaseUser } = createAuthMiddlewares({
    verifyIdToken: async (token) => {
      if (token === 'valid-test-token') {
        return { uid: 'uid_chat_tester', email: 'tester@example.com', email_verified: true };
      }
      if (token === 'expired-token') {
        throw new Error('Firebase ID token has expired.');
      }
      throw new Error('Invalid Firebase token.');
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/god-core',
    createGodCoreChatRouter({
      requireVerifiedUser: requireVerifiedFirebaseUser,
      provider: params.provider,
      timeoutMs: params.timeoutMs,
    })
  );
  return app;
}

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeFakeProvider(
  impl: (input: StreamCompletionInput) => AsyncGenerator<string, void, unknown>
): IntelligenceProviderAdapter {
  return {
    id: 'test-gemini-provider',
    name: 'Test Provider',
    environment: 'cloud',
    isAvailable: () => true,
    streamCompletion: impl,
  };
}

test('Chat SSE #1: successful streaming completes with meta, delta, and done', async () => {
  const provider = makeFakeProvider(async function* () {
    yield 'Quantum Shield verified.';
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Explain defense in depth.', history: [] }),
    });
    assert.equal(res.status, 200);
    const result = await consumeGodCoreSseResponse(res);
    assert.equal(result.doneReceived, true);
    assert.equal(result.text, 'Quantum Shield verified.');
    assert.equal(result.chunkCount, 1);
    assert.ok(result.meta);
  });
});

test('Chat SSE #2: multiple text chunks reassemble cleanly without premature req close', async () => {
  const deltas: string[] = [];
  const provider = makeFakeProvider(async function* () {
    yield 'Chunk-1 ';
    await new Promise((r) => setTimeout(r, 15));
    yield 'Chunk-2 ';
    await new Promise((r) => setTimeout(r, 15));
    yield 'Chunk-3';
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Stream three distinct chunks.', history: [] }),
    });
    assert.equal(res.status, 200);
    const result = await consumeGodCoreSseResponse(res, {
      onDelta: (delta) => deltas.push(delta),
    });
    assert.equal(result.chunkCount, 3);
    assert.deepEqual(deltas, ['Chunk-1 ', 'Chunk-2 ', 'Chunk-3']);
    assert.equal(result.text, 'Chunk-1 Chunk-2 Chunk-3');
    assert.equal(result.doneReceived, true);
  });
});

test('Chat SSE #3: empty or whitespace Gemini response fails explicitly and never emits done', async () => {
  const provider = makeFakeProvider(async function* () {
    yield '   ';
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Return empty response.', history: [] }),
    });
    assert.equal(res.status, 200);
    await assert.rejects(
      () => consumeGodCoreSseResponse(res),
      /without returning any response text/i
    );
  });
});

test('Chat SSE #4: upstream authentication error (401/403) surfaces diagnostic error without leaking API key', async () => {
  const provider = makeFakeProvider(async function* () {
    // Throw an error containing a synthetic Google key pattern to ensure redaction too
    throw new Error('403 PERMISSION_DENIED API_KEY_INVALID for key AIzaSyFakeSecretValue1234567890ABCD');
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Trigger auth error.', history: [] }),
    });
    assert.equal(res.status, 200);
    await assert.rejects(
      () => consumeGodCoreSseResponse(res),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /authentication error/i);
        assert.ok(!msg.includes('AIzaSyFakeSecretValue'), 'API key pattern leaked in error!');
        return true;
      }
    );
  });
});

test('Chat SSE #5: upstream quota/rate-limit error (429 RESOURCE_EXHAUSTED) surfaces diagnostic error', async () => {
  const provider = makeFakeProvider(async function* () {
    throw new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for requests per minute.');
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Trigger quota error.', history: [] }),
    });
    assert.equal(res.status, 200);
    await assert.rejects(
      () => consumeGodCoreSseResponse(res),
      /rate limit or quota reached/i
    );
  });
});

test('Chat SSE #6: upstream timeout aborts provider stream and sends diagnostic timeout error', async () => {
  let upstreamAborted = false;
  const provider = makeFakeProvider(async function* (input) {
    yield 'Partial before stall ';
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5000);
      input.signal?.addEventListener('abort', () => {
        upstreamAborted = true;
        clearTimeout(t);
        resolve();
      });
    });
  });

  await withServer(buildTestApp({ provider, timeoutMs: 70 }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Trigger upstream timeout.', history: [] }),
    });
    assert.equal(res.status, 200);
    await assert.rejects(() => consumeGodCoreSseResponse(res), /timed out/i);
    assert.equal(upstreamAborted, true);
  });
});

test('Chat SSE #7: client socket disconnect during streaming triggers res.on("close") and aborts provider', async () => {
  let serverAbortTriggered = false;
  const provider = makeFakeProvider(async function* (input) {
    yield 'First chunk ';
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 4000);
      input.signal?.addEventListener('abort', () => {
        serverAbortTriggered = true;
        clearTimeout(timer);
        resolve();
      });
    });
  });

  await withServer(buildTestApp({ provider, timeoutMs: 4000 }), async (baseUrl) => {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-test-token',
      },
      body: JSON.stringify({ message: 'Disconnect mid stream.', history: [] }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read(); // Read initial meta/delta
    ac.abort();
    await reader.cancel().catch(() => {});

    // Give Node event loop a brief tick for TCP close to fire res.on('close')
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(serverAbortTriggered, true);
  });
});

test('Chat SSE #8: user Stop button / AbortController cancels fetch cleanly without saving response', async () => {
  const savedMessages: string[] = [];
  const provider = makeFakeProvider(async function* (input) {
    yield 'Initial token ';
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      input.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const userAbort = new AbortController();
    let caughtAbort = false;
    try {
      const res = await fetch(`${baseUrl}/api/god-core/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-test-token',
        },
        body: JSON.stringify({ message: 'Simulate user Stop button.', history: [] }),
        signal: userAbort.signal,
      });
      setTimeout(() => userAbort.abort(), 30);
      const parsed = await consumeGodCoreSseResponse(res);
      if (shouldPersistAssistantMessage({ ok: true, content: parsed.text })) {
        savedMessages.push(parsed.text);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        caughtAbort = true;
      } else if (err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message))) {
        caughtAbort = true;
      }
    }
    assert.equal(caughtAbort, true);
    assert.equal(savedMessages.length, 0);
  });
});

test('Chat SSE #9: missing, invalid, or expired Firebase auth token returns 401 before SSE opens', async () => {
  const provider = makeFakeProvider(async function* () {
    yield 'Should never run';
  });

  await withServer(buildTestApp({ provider }), async (baseUrl) => {
    const noTokenRes = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hello', history: [] }),
    });
    assert.equal(noTokenRes.status, 401);

    const expiredRes = await fetch(`${baseUrl}/api/god-core/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer expired-token',
      },
      body: JSON.stringify({ message: 'Hello', history: [] }),
    });
    assert.equal(expiredRes.status, 401);
  });
});

test('Chat SSE #10: failed or empty generation NEVER persists a fake assistant message', async () => {
  assert.equal(shouldPersistAssistantMessage({ ok: false, content: 'anything' }), false);
  assert.equal(shouldPersistAssistantMessage({ ok: true, content: '' }), false);
  assert.equal(shouldPersistAssistantMessage({ ok: true, content: '   \n\t ' }), false);
  assert.equal(
    shouldPersistAssistantMessage({
      ok: true,
      content: 'No response content returned by model.',
    }),
    false
  );
  assert.equal(
    shouldPersistAssistantMessage({
      ok: true,
      content: 'Verified real response text.',
    }),
    true
  );

  // Also test truncated SSE stream without 'done' event (e.g., premature drop)
  const truncatedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"partial"}\n\n'));
      controller.close();
    },
  });
  const syntheticResponse = new Response(truncatedStream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
  await assert.rejects(
    () => consumeGodCoreSseResponse(syntheticResponse),
    /ended unexpectedly before completion/i
  );

  // Verify CRLF + trailing block EOF parsing succeeds when complete
  const crlfCompleteStream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'event: delta\r\ndata: {"text":"Hello "}\r\n\r\nevent: delta\r\ndata: {"text":"GOD-X"}\r\n\r\nevent: done\r\ndata: {"modelUsed":"gemini-4-hydrogen"}'
        )
      );
      controller.close();
    },
  });
  const crlfRes = await consumeGodCoreSseResponse(new Response(crlfCompleteStream, { status: 200 }));
  assert.equal(crlfRes.text, 'Hello GOD-X');
  assert.equal(crlfRes.doneReceived, true);
});

const liveKeyConfigured = Boolean(
  process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
);

test(
  'Live Gemini API streaming smoke probe (executes ONLY when GEMINI_API_KEY is configured)',
  { skip: !liveKeyConfigured },
  async () => {
    await withServer(
      buildTestApp({ provider: geminiCloudProvider, timeoutMs: 30_000 }),
      async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/god-core/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-test-token',
          },
          body: JSON.stringify({
            message: 'Reply with two words confirming live Gemini connectivity.',
            history: [],
          }),
        });
        assert.equal(res.status, 200);
        const result = await consumeGodCoreSseResponse(res);
        assert.equal(result.doneReceived, true);
        assert.ok(result.text.trim().length > 0);
      }
    );
  }
);
