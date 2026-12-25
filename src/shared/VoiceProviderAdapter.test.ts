import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeminiNeuralVoiceAdapter,
  VoiceProviderError,
  classifyMicAccessError,
  computeOrbParticleBudget,
  extractWaveformBandsFromFrequencyData,
  resolveVoiceConnectionStatus,
} from './VoiceProviderAdapter';

test('extractWaveformBandsFromFrequencyData maps real FFT silence to zeros and signal deterministically', () => {
  const silent = new Uint8Array(64).fill(0);
  const silentBands = extractWaveformBandsFromFrequencyData(silent, 16);
  assert.equal(silentBands.length, 16);
  assert.equal(silentBands.every((v) => v === 0), true);

  const signal = new Uint8Array(64);
  for (let i = 0; i < signal.length; i += 1) {
    signal[i] = i < 32 ? 128 : 255;
  }
  const bandsA = extractWaveformBandsFromFrequencyData(signal, 12);
  const bandsB = extractWaveformBandsFromFrequencyData(signal, 12);
  assert.deepEqual(bandsA, bandsB); // Deterministic, zero randomness
  assert.equal(bandsA.every((v) => v >= 0 && v <= 1), true);
  assert.ok(bandsA[0] > 0.45 && bandsA[0] < 0.55);
});

test('computeOrbParticleBudget scales down particle counts on mobile, compact, and reduced motion', () => {
  const desktop = computeOrbParticleBudget({ compact: false, viewportWidth: 1440, reducedMotion: false });
  const mobile = computeOrbParticleBudget({ compact: false, viewportWidth: 390, reducedMotion: false });
  const compact = computeOrbParticleBudget({ compact: true, viewportWidth: 1440, reducedMotion: false });
  const reduced = computeOrbParticleBudget({ compact: false, viewportWidth: 1440, reducedMotion: true });

  assert.ok(mobile.total < desktop.total);
  assert.ok(compact.total < desktop.total);
  assert.ok(reduced.total < desktop.total);
  assert.ok(mobile.total <= 260);
});

test('classifyMicAccessError handles permission denial, no device, busy device, and insecure context', () => {
  const denied = classifyMicAccessError(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
  assert.equal(denied.kind, 'permission_denied');

  const missing = classifyMicAccessError(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));
  assert.equal(missing.kind, 'not_found');

  const busy = classifyMicAccessError(Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' }));
  assert.equal(busy.kind, 'in_use');

  const insecure = classifyMicAccessError(new Error('Microphone requires HTTPS secure context'));
  assert.equal(insecure.kind, 'insecure_context');
});

test('resolveVoiceConnectionStatus reflects auth, Emergency Stop, unconfigured provider, and live state honestly', () => {
  assert.equal(
    resolveVoiceConnectionStatus({
      isSignedIn: false,
      emergencyStop: false,
      sessionActive: false,
      voiceState: 'idle',
      capabilities: null,
    }).label,
    'Sign-In Required'
  );

  assert.equal(
    resolveVoiceConnectionStatus({
      isSignedIn: true,
      emergencyStop: true,
      sessionActive: false,
      voiceState: 'idle',
      capabilities: null,
    }).label,
    'Emergency Stop Active'
  );

  assert.equal(
    resolveVoiceConnectionStatus({
      isSignedIn: true,
      emergencyStop: false,
      sessionActive: false,
      voiceState: 'idle',
      capabilities: {
        providerId: 'unconfigured',
        providerName: 'Unconfigured',
        configured: false,
        supportsFullDuplexStream: false,
        supportsTurnBasedNeuralAudio: false,
        supportsServerTranscription: false,
        supportsInterruption: true,
        chatModel: 'gemini-4-hydrogen',
        ttsModel: 'gemini-3.8-flash-lite-tts',
        transcribeModel: 'gemini-3.5-transcribe',
        missingConfiguration: ['GEMINI_API_KEY missing'],
      },
    }).label,
    'Provider Unconfigured'
  );
});

test('GeminiNeuralVoiceAdapter handles status, converse, neural speech, auth denial, provider unavailable, and abort', async () => {
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (url === '/api/voice/status') {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth !== 'Bearer status-test-token') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          geminiConfigured: true,
          chatModel: 'gemini-4-hydrogen',
          ttsModel: 'gemini-3.8-flash-lite-tts',
          transcribeModel: 'gemini-3.5-transcribe',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === '/api/voice/converse') {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth === 'Bearer bad-token') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }
      return new Response(
        JSON.stringify({ ok: true, reply: 'Systems nominal.', language: 'en', toolsUsed: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === '/api/voice/speak') {
      const body = JSON.parse(String(init?.body || '{}')) as { text?: string };
      if (body.text === 'trigger-503') {
        return new Response(JSON.stringify({ error: 'TTS backend unavailable' }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          audioBase64: 'UklGRg==',
          mimeType: 'audio/wav',
          voiceName: 'Fenrir',
          modelUsed: 'gemini-3.8-flash-lite-tts',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }) as typeof fetch;

  const adapter = new GeminiNeuralVoiceAdapter(mockFetch);

  const status = await adapter.getStatus(undefined, 'status-test-token');
  assert.equal(status.configured, true);
  assert.equal(status.ttsModel, 'gemini-3.8-flash-lite-tts');
  assert.equal(status.supportsFullDuplexStream, false);

  const reply = await adapter.converse({
    text: 'Status check',
    language: 'auto',
    history: [],
    emergencyStop: false,
    idToken: 'valid-token',
  });
  assert.equal(reply.reply, 'Systems nominal.');

  const speech = await adapter.synthesizeSpeech({
    text: 'Systems nominal.',
    voiceName: 'Fenrir',
    language: 'en',
    emergencyStop: false,
    idToken: 'valid-token',
  });
  assert.equal(speech.audioBase64, 'UklGRg==');
  assert.equal(speech.mimeType, 'audio/wav');

  await assert.rejects(
    () =>
      adapter.converse({
        text: 'Hello',
        language: 'auto',
        history: [],
        emergencyStop: false,
        idToken: 'bad-token',
      }),
    (err: unknown) => err instanceof VoiceProviderError && err.code === 'unauthenticated'
  );

  await assert.rejects(
    () =>
      adapter.synthesizeSpeech({
        text: 'trigger-503',
        voiceName: 'Fenrir',
        language: 'en',
        emergencyStop: false,
        idToken: 'valid-token',
      }),
    (err: unknown) => err instanceof VoiceProviderError && err.code === 'provider_unavailable'
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      adapter.synthesizeSpeech({
        text: 'Interrupted speech',
        voiceName: 'Fenrir',
        language: 'en',
        emergencyStop: false,
        idToken: 'valid-token',
        signal: ac.signal,
      }),
    (err: unknown) => err instanceof VoiceProviderError && err.code === 'aborted'
  );
});
