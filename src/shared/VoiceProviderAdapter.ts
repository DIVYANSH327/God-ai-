import { apiFetch } from './apiFetch.ts';
import {
  DEFAULT_GOD_VOICE,
  type GeminiVoiceName,
  type VoiceLanguageMode,
  type VoicePresenceState,
} from './voiceLogic';

export type VoiceProviderKind = 'gemini_neural_voice' | 'unconfigured';

export interface VoiceProviderCapabilities {
  providerId: VoiceProviderKind;
  providerName: string;
  configured: boolean;
  supportsFullDuplexStream: boolean;
  supportsTurnBasedNeuralAudio: boolean;
  supportsServerTranscription: boolean;
  supportsInterruption: boolean;
  chatModel: string;
  ttsModel: string;
  transcribeModel: string;
  missingConfiguration: string[];
}

export interface VoiceConverseRequest {
  text: string;
  language: VoiceLanguageMode;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  emergencyStop: boolean;
  idToken: string;
  signal?: AbortSignal;
}

export interface VoiceConverseResult {
  reply: string;
  language: 'en' | 'hi';
  toolsUsed: Array<{ name: string; summary: string }>;
}

export interface VoiceSpeakRequest {
  text: string;
  voiceName: GeminiVoiceName;
  language: 'en' | 'hi';
  emergencyStop: boolean;
  idToken: string;
  signal?: AbortSignal;
}

export interface VoiceSpeakResult {
  audioBase64: string;
  mimeType: string;
  voiceName: GeminiVoiceName;
  modelUsed: string;
}

export interface VoiceTranscribeRequest {
  audioBase64: string;
  mimeType: string;
  emergencyStop: boolean;
  idToken: string;
  signal?: AbortSignal;
}

export interface VoiceTranscribeResult {
  transcript: string;
  language: 'en' | 'hi';
}

export interface VoiceProviderAdapter {
  readonly id: VoiceProviderKind;
  readonly name: string;
  getStatus(signal?: AbortSignal): Promise<VoiceProviderCapabilities>;
  converse(request: VoiceConverseRequest): Promise<VoiceConverseResult>;
  synthesizeSpeech(request: VoiceSpeakRequest): Promise<VoiceSpeakResult>;
  transcribeAudio(request: VoiceTranscribeRequest): Promise<VoiceTranscribeResult>;
}

export class VoiceProviderError extends Error {
  readonly code:
    | 'unauthenticated'
    | 'provider_unavailable'
    | 'emergency_stop'
    | 'rate_limited'
    | 'aborted'
    | 'network_error';
  readonly httpStatus?: number;

  constructor(
    code: VoiceProviderError['code'],
    message: string,
    httpStatus?: number
  ) {
    super(message);
    this.name = 'VoiceProviderError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ClassifiedMicError {
  kind: 'permission_denied' | 'not_found' | 'in_use' | 'insecure_context' | 'unsupported' | 'unknown';
  title: string;
  message: string;
  recoveryHint: string;
}

/**
 * Classifies browser getUserMedia({ audio: true }) failures honestly across
 * Desktop browsers and iPhone Safari without simulating microphone access.
 */
export function classifyMicAccessError(err: unknown): ClassifiedMicError {
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name ?? '')
      : '';
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    /permission denied|not allowed|denied by system/i.test(msg)
  ) {
    return {
      kind: 'permission_denied',
      title: 'Microphone Permission Denied',
      message: 'GOD-X cannot listen until microphone permission is granted.',
      recoveryHint:
        'Allow Microphone access in your browser site settings (on iPhone Safari: Settings > Safari > Microphone, or tap the aA/Website Settings button in the address bar).',
    };
  }

  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    /requested device not found|no microphone|no audio input/i.test(msg)
  ) {
    return {
      kind: 'not_found',
      title: 'No Microphone Detected',
      message: 'No audio input device was found on this system.',
      recoveryHint: 'Connect a microphone or headset, or type directly in the Voice input field below.',
    };
  }

  if (
    name === 'NotReadableError' ||
    name === 'AbortError' ||
    /in use|could not start audio source/i.test(msg)
  ) {
    return {
      kind: 'in_use',
      title: 'Microphone Busy',
      message: 'Another application or call is currently using the microphone.',
      recoveryHint: 'Close other apps using audio capture and try Start Talking again.',
    };
  }

  if (/secure context|https/i.test(msg)) {
    return {
      kind: 'insecure_context',
      title: 'HTTPS Required for Microphone',
      message: 'Browsers (including iPhone Safari) require HTTPS or localhost for microphone capture.',
      recoveryHint: 'Open GOD-X over HTTPS to enable live voice conversations.',
    };
  }

  if (/mediaDevices|getUserMedia/i.test(msg)) {
    return {
      kind: 'unsupported',
      title: 'Microphone Capture Unavailable',
      message: 'This browser does not expose navigator.mediaDevices.getUserMedia for audio capture.',
      recoveryHint: 'Use Safari 15+, Chrome, or Edge over HTTPS, or type your message below.',
    };
  }

  return {
    kind: 'unknown',
    title: 'Unable to Access Microphone',
    message: msg || 'An unexpected audio hardware error occurred.',
    recoveryHint: 'Check your microphone settings and try again.',
  };
}

/**
 * Extracts deterministic normalized waveform bars (0..1) directly from real Web Audio
 * AnalyserNode byte frequency data (0..255). Never uses Math.random().
 */
export function extractWaveformBandsFromFrequencyData(
  frequencyData: ArrayLike<number>,
  barCount: number
): number[] {
  const safeCount = Math.max(4, Math.min(64, Math.floor(barCount)));
  if (!frequencyData || frequencyData.length === 0) {
    return new Array<number>(safeCount).fill(0);
  }

  // Focus on speech-relevant frequency bins (lower ~65% of FFT spectrum)
  const usableBins = Math.max(safeCount, Math.floor(frequencyData.length * 0.65));
  const clampedBins = Math.min(frequencyData.length, usableBins);
  const step = clampedBins / safeCount;
  const bands: number[] = new Array<number>(safeCount);

  for (let b = 0; b < safeCount; b += 1) {
    const start = Math.floor(b * step);
    const end = Math.max(start + 1, Math.floor((b + 1) * step));
    let sum = 0;
    let count = 0;
    for (let i = start; i < end && i < frequencyData.length; i += 1) {
      sum += Math.max(0, Math.min(255, frequencyData[i]));
      count += 1;
    }
    const avg = count > 0 ? sum / count : 0;
    bands[b] = Math.max(0, Math.min(1, Number((avg / 255).toFixed(4))));
  }

  return bands;
}

export interface OrbParticleBudget {
  shellCount: number;
  coreCount: number;
  trailParticles: number;
  total: number;
}

/**
 * Computes responsive particle budgets so iPhone / mobile Safari remains silky
 * smooth with low GPU/CPU overhead while desktop renders full density.
 */
export function computeOrbParticleBudget(options: {
  compact: boolean;
  viewportWidth: number;
  reducedMotion: boolean;
}): OrbParticleBudget {
  if (options.reducedMotion) {
    const shellCount = options.compact ? 110 : 180;
    const coreCount = options.compact ? 30 : 48;
    const trailParticles = options.compact ? 24 : 44;
    return { shellCount, coreCount, trailParticles, total: shellCount + coreCount + trailParticles };
  }
  if (options.compact || options.viewportWidth < 640) {
    const shellCount = 150;
    const coreCount = 44;
    const trailParticles = 46;
    return { shellCount, coreCount, trailParticles, total: shellCount + coreCount + trailParticles };
  }
  if (options.viewportWidth < 1024) {
    const shellCount = 260;
    const coreCount = 70;
    const trailParticles = 70;
    return { shellCount, coreCount, trailParticles, total: shellCount + coreCount + trailParticles };
  }
  const shellCount = 360;
  const coreCount = 96;
  const trailParticles = 96;
  return { shellCount, coreCount, trailParticles, total: shellCount + coreCount + trailParticles };
}

export interface VoiceConnectionBadge {
  tone: 'ready' | 'active' | 'warning' | 'error';
  label: string;
  detail: string;
}

/**
 * Produces an honest connection status label based on actual auth, backend status,
 * Emergency Stop, and live session state.
 */
export function resolveVoiceConnectionStatus(input: {
  isSignedIn: boolean;
  emergencyStop: boolean;
  sessionActive: boolean;
  voiceState: VoicePresenceState;
  capabilities: VoiceProviderCapabilities | null;
}): VoiceConnectionBadge {
  if (input.emergencyStop) {
    return {
      tone: 'error',
      label: 'Emergency Stop Active',
      detail: 'Voice capture and synthesis are halted.',
    };
  }
  if (!input.isSignedIn) {
    return {
      tone: 'warning',
      label: 'Sign-In Required',
      detail: 'Sign in with Google to authenticate Gemini Neural Voice.',
    };
  }
  if (input.capabilities && !input.capabilities.configured) {
    return {
      tone: 'error',
      label: 'Provider Unconfigured',
      detail:
        input.capabilities.missingConfiguration[0] ||
        'Configure GEMINI_API_KEY on the backend to enable Gemini Neural Voice.',
    };
  }
  if (input.voiceState === 'error') {
    return {
      tone: 'error',
      label: 'Voice Attention Needed',
      detail: 'Review the recovery message below.',
    };
  }
  if (input.sessionActive) {
    return {
      tone: 'active',
      label: 'Gemini Neural Voice · Active',
      detail: input.capabilities
        ? `${input.capabilities.ttsModel} · ${input.capabilities.chatModel}`
        : 'Authenticated session active',
    };
  }
  return {
    tone: 'ready',
    label: input.capabilities?.configured ? 'Gemini Neural Voice · Ready' : 'Checking Voice Service…',
    detail: input.capabilities
      ? `${input.capabilities.ttsModel} · Turn-based neural audio`
      : 'Connecting to backend voice capabilities',
  };
}

function mapHttpFailure(status: number, fallbackMessage: string): VoiceProviderError {
  if (status === 401 || status === 403) {
    return new VoiceProviderError(
      'unauthenticated',
      fallbackMessage || 'Authentication required to use GOD Voice.',
      status
    );
  }
  if (status === 423) {
    return new VoiceProviderError(
      'emergency_stop',
      fallbackMessage || 'Emergency Stop is engaged.',
      status
    );
  }
  if (status === 429) {
    return new VoiceProviderError(
      'rate_limited',
      fallbackMessage || 'Voice request rate limit reached. Please wait a moment and try again.',
      status
    );
  }
  return new VoiceProviderError(
    'provider_unavailable',
    fallbackMessage || `Voice service unavailable (HTTP ${status}).`,
    status
  );
}

/**
 * Concrete VoiceProviderAdapter backed by GOD-X's server-side Gemini endpoints:
 * - GET  /api/voice/status
 * - POST /api/voice/converse   (gemini-4-hydrogen + GOD tool calling)
 * - POST /api/voice/transcribe (gemini-3.5-transcribe)
 * - POST /api/voice/speak      (gemini-3.8-flash-lite-tts neural WAV)
 *
 * Never exposes API keys to the browser and never impersonates browser speechSynthesis.
 */
export class GeminiNeuralVoiceAdapter implements VoiceProviderAdapter {
  readonly id: VoiceProviderKind = 'gemini_neural_voice';
  readonly name = 'Gemini Neural Voice';
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl?: typeof fetch) {
    this.fetchImpl = fetchImpl
      ? (...args) => fetchImpl(...args)
      : (path, init) => {
          if (typeof path !== 'string') throw Error('Expected a voice API path');
          return apiFetch(path, init);
        };
  }

  async getStatus(signal?: AbortSignal): Promise<VoiceProviderCapabilities> {
    try {
      const res = await this.fetchImpl('/api/voice/status', { signal });
      if (!res.ok) {
        throw mapHttpFailure(res.status, `Voice status check failed (HTTP ${res.status}).`);
      }
      const data = (await res.json()) as {
        geminiConfigured?: boolean;
        chatModel?: string;
        ttsModel?: string;
        transcribeModel?: string;
      };
      const configured = Boolean(data.geminiConfigured);
      return {
        providerId: configured ? 'gemini_neural_voice' : 'unconfigured',
        providerName: configured ? 'Gemini Neural Voice' : 'Unconfigured',
        configured,
        supportsFullDuplexStream: false,
        supportsTurnBasedNeuralAudio: configured,
        supportsServerTranscription: configured,
        supportsInterruption: true,
        chatModel: data.chatModel || 'gemini-4-hydrogen',
        ttsModel: data.ttsModel || 'gemini-3.8-flash-lite-tts',
        transcribeModel: data.transcribeModel || 'gemini-3.5-transcribe',
        missingConfiguration: configured
          ? []
          : ['Server environment variable GEMINI_API_KEY is not configured.'],
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new VoiceProviderError('aborted', 'Status check cancelled.');
      }
      if (err instanceof VoiceProviderError) throw err;
      throw new VoiceProviderError(
        'network_error',
        err instanceof Error ? err.message : 'Unable to reach GOD-X voice service.'
      );
    }
  }

  async converse(request: VoiceConverseRequest): Promise<VoiceConverseResult> {
    try {
      const res = await this.fetchImpl('/api/voice/converse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${request.idToken}`,
        },
        body: JSON.stringify({
          text: request.text,
          language: request.language,
          history: request.history,
          emergencyStop: request.emergencyStop,
        }),
        signal: request.signal,
      });

      const data = (await res.json().catch(() => ({}))) as {
        reply?: string;
        language?: 'en' | 'hi';
        toolsUsed?: Array<{ name: string; summary: string }>;
        error?: string;
      };

      if (!res.ok || !data.reply) {
        throw mapHttpFailure(res.status, data.error || `Voice reasoning failed (HTTP ${res.status}).`);
      }

      return {
        reply: data.reply,
        language: data.language === 'hi' ? 'hi' : 'en',
        toolsUsed: Array.isArray(data.toolsUsed) ? data.toolsUsed : [],
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new VoiceProviderError('aborted', 'Voice request interrupted.');
      }
      if (err instanceof VoiceProviderError) throw err;
      throw new VoiceProviderError(
        'network_error',
        err instanceof Error ? err.message : 'Network error communicating with GOD Voice.'
      );
    }
  }

  async synthesizeSpeech(request: VoiceSpeakRequest): Promise<VoiceSpeakResult> {
    try {
      const res = await this.fetchImpl('/api/voice/speak', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${request.idToken}`,
        },
        body: JSON.stringify({
          text: request.text.slice(0, 2200),
          voiceName: request.voiceName || DEFAULT_GOD_VOICE,
          language: request.language,
          emergencyStop: request.emergencyStop,
        }),
        signal: request.signal,
      });

      const data = (await res.json().catch(() => ({}))) as {
        audioBase64?: string;
        mimeType?: string;
        voiceName?: GeminiVoiceName;
        modelUsed?: string;
        error?: string;
      };

      if (!res.ok || !data.audioBase64) {
        throw mapHttpFailure(
          res.status,
          data.error || `Gemini Neural TTS failed (HTTP ${res.status}).`
        );
      }

      return {
        audioBase64: data.audioBase64,
        mimeType: data.mimeType || 'audio/wav',
        voiceName: data.voiceName || request.voiceName || DEFAULT_GOD_VOICE,
        modelUsed: data.modelUsed || 'gemini-3.8-flash-lite-tts',
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new VoiceProviderError('aborted', 'Speech synthesis interrupted.');
      }
      if (err instanceof VoiceProviderError) throw err;
      throw new VoiceProviderError(
        'network_error',
        err instanceof Error ? err.message : 'Network error synthesizing GOD Voice audio.'
      );
    }
  }

  async transcribeAudio(request: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> {
    try {
      const res = await this.fetchImpl('/api/voice/transcribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${request.idToken}`,
        },
        body: JSON.stringify({
          audioBase64: request.audioBase64,
          mimeType: request.mimeType,
          emergencyStop: request.emergencyStop,
        }),
        signal: request.signal,
      });

      const data = (await res.json().catch(() => ({}))) as {
        transcript?: string;
        language?: 'en' | 'hi';
        error?: string;
      };

      if (!res.ok) {
        throw mapHttpFailure(
          res.status,
          data.error || `Audio transcription failed (HTTP ${res.status}).`
        );
      }

      return {
        transcript: typeof data.transcript === 'string' ? data.transcript.trim() : '',
        language: data.language === 'hi' ? 'hi' : 'en',
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new VoiceProviderError('aborted', 'Audio transcription cancelled.');
      }
      if (err instanceof VoiceProviderError) throw err;
      throw new VoiceProviderError(
        'network_error',
        err instanceof Error ? err.message : 'Network error transcribing audio.'
      );
    }
  }
}
