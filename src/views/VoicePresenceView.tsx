import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AudioLines,
  LogIn,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from 'lucide-react';
import { GODParticleOrb } from '../components/GODParticleOrb';
import { VoiceControlBar } from '../components/VoiceControlBar';
import { VoiceTranscript } from '../components/VoiceTranscript';
import { VoiceWaveform } from '../components/VoiceWaveform';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  DEFAULT_GOD_VOICE,
  computeNormalizedRmsAmplitude,
  detectSpokenLanguage,
  splitTextForCaptions,
  type GeminiVoiceName,
  type VoiceLanguageMode,
  type VoicePresenceState,
  type VoiceTranscriptTurn,
} from '../shared/voiceLogic';
import {
  GeminiNeuralVoiceAdapter,
  VoiceProviderError,
  classifyMicAccessError,
  extractWaveformBandsFromFrequencyData,
  resolveVoiceConnectionStatus,
  type VoiceProviderCapabilities,
} from '../shared/VoiceProviderAdapter';

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string };
  }>;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

interface VoiceErrorNotice {
  title: string;
  message: string;
  recoveryHint?: string;
  canRetryMic?: boolean;
  requiresSignIn?: boolean;
}

const WAVEFORM_BAND_COUNT = 13;
const EMPTY_WAVEFORM_BANDS: number[] = new Array<number>(WAVEFORM_BAND_COUNT).fill(0);

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

function pickSupportedRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/aac',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

const STATE_BADGES: Record<
  VoicePresenceState,
  { label: string; dotClass: string; borderClass: string; textClass: string }
> = {
  idle: {
    label: 'Ready',
    dotClass: 'bg-cyan-400/70',
    borderClass: 'border-white/[0.1] bg-[#0b111d]/80',
    textClass: 'text-slate-200',
  },
  listening: {
    label: 'Listening…',
    dotClass: 'bg-cyan-400 animate-pulse',
    borderClass: 'border-cyan-400/45 bg-cyan-400/[0.08]',
    textClass: 'text-cyan-200',
  },
  thinking: {
    label: 'Thinking…',
    dotClass: 'bg-indigo-400 animate-pulse',
    borderClass: 'border-indigo-400/45 bg-indigo-400/[0.08]',
    textClass: 'text-indigo-200',
  },
  speaking: {
    label: 'Speaking',
    dotClass: 'bg-cyan-300',
    borderClass: 'border-cyan-300/45 bg-cyan-400/[0.1]',
    textClass: 'text-cyan-100',
  },
  error: {
    label: 'Attention Needed',
    dotClass: 'bg-rose-400',
    borderClass: 'border-rose-400/40 bg-rose-500/[0.08]',
    textClass: 'text-rose-200',
  },
};

export const VoicePresenceView: React.FC = () => {
  const { firebaseUser, profile, recordAuditEvent, signInWithGoogle } = useGodWorkspace();

  const adapter = useMemo(() => new GeminiNeuralVoiceAdapter(), []);

  // Core voice state machine (driven strictly by real audio/network events)
  const [voiceState, setVoiceState] = useState<VoicePresenceState>('idle');
  const [sessionActive, setSessionActive] = useState<boolean>(false);
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [waveformBands, setWaveformBands] = useState<number[]>(EMPTY_WAVEFORM_BANDS);
  const [isMicMuted, setIsMicMuted] = useState<boolean>(false);
  const [outputVolume, setOutputVolume] = useState<number>(0.9);
  const [outputMuted, setOutputMuted] = useState<boolean>(false);
  const [selectedVoice, setSelectedVoice] = useState<GeminiVoiceName>(DEFAULT_GOD_VOICE);
  const [languageMode, setLanguageMode] = useState<VoiceLanguageMode>('auto');
  const [showTranscript, setShowTranscript] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // Provider capabilities (honestly probed from /api/voice/status)
  const [capabilities, setCapabilities] = useState<VoiceProviderCapabilities | null>(null);
  const [statusChecking, setStatusChecking] = useState<boolean>(false);

  // Conversation, captions & error recovery
  const [turns, setTurns] = useState<VoiceTranscriptTurn[]>([]);
  const [interimTranscript, setInterimTranscript] = useState<string>('');
  const [activeCaption, setActiveCaption] = useState<string>('');
  const [textDraft, setTextDraft] = useState<string>('');
  const [errorNotice, setErrorNotice] = useState<VoiceErrorNotice | null>(null);

  // Hardware & async cancellation refs
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  const playbackCtxRef = useRef<AudioContext | null>(null);
  const playbackSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const playbackRafRef = useRef<number | null>(null);
  const captionTimersRef = useRef<number[]>([]);
  const activeRequestAbortRef = useRef<AbortController | null>(null);

  const turnsRef = useRef<VoiceTranscriptTurn[]>(turns);
  turnsRef.current = turns;
  const outputVolumeRef = useRef<number>(outputVolume);
  outputVolumeRef.current = outputVolume;
  const outputMutedRef = useRef<boolean>(outputMuted);
  outputMutedRef.current = outputMuted;

  // Probe real backend Gemini Neural Voice status
  const refreshCapabilities = useCallback(async () => {
    setStatusChecking(true);
    const controller = new AbortController();
    try {
      const idToken = firebaseUser ? await firebaseUser.getIdToken() : null;
      if (!idToken) throw new Error('Sign in to view voice service capabilities.');
      const caps = await adapter.getStatus(controller.signal, idToken);
      setCapabilities(caps);
    } catch {
      setCapabilities({
        providerId: 'unconfigured',
        providerName: 'Unavailable',
        configured: false,
        supportsFullDuplexStream: false,
        supportsTurnBasedNeuralAudio: false,
        supportsServerTranscription: false,
        supportsInterruption: true,
        chatModel: 'gemini-4-hydrogen',
        ttsModel: 'gemini-3.8-flash-lite-tts',
        transcribeModel: 'gemini-3.5-transcribe',
        missingConfiguration: ['Unable to reach GOD-X backend voice service (/api/voice/status).'],
      });
    } finally {
      setStatusChecking(false);
    }
  }, [adapter, firebaseUser]);

  useEffect(() => {
    void refreshCapabilities();
  }, [refreshCapabilities]);

  // Keep live GainNode synchronized when volume or mute changes mid-utterance
  useEffect(() => {
    if (playbackGainRef.current) {
      playbackGainRef.current.gain.value = outputMuted ? 0 : outputVolume;
    }
  }, [outputMuted, outputVolume]);

  const clearCaptionTimers = useCallback(() => {
    for (const id of captionTimersRef.current) {
      window.clearTimeout(id);
    }
    captionTimersRef.current = [];
  }, []);

  /**
   * Unlocks / creates the Web Audio playback context synchronously inside a user
   * tap/click gesture so iPhone Safari allows subsequent neural WAV playback.
   */
  const ensurePlaybackAudioContext = useCallback((): AudioContext | null => {
    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx) return null;
    if (!playbackCtxRef.current || playbackCtxRef.current.state === 'closed') {
      playbackCtxRef.current = new AudioCtx();
    }
    if (playbackCtxRef.current.state === 'suspended') {
      playbackCtxRef.current.resume().catch(() => {});
    }
    return playbackCtxRef.current;
  }, []);

  const abortInFlightRequests = useCallback(() => {
    if (activeRequestAbortRef.current) {
      activeRequestAbortRef.current.abort();
      activeRequestAbortRef.current = null;
    }
  }, []);

  const stopSpeakingHardware = useCallback(() => {
    clearCaptionTimers();
    if (playbackRafRef.current) {
      window.cancelAnimationFrame(playbackRafRef.current);
      playbackRafRef.current = null;
    }
    if (playbackSourceRef.current) {
      try {
        playbackSourceRef.current.onended = null;
        playbackSourceRef.current.stop();
      } catch {
        // Already stopped
      }
      playbackSourceRef.current = null;
    }
    playbackGainRef.current = null;
    setActiveCaption('');
    setAudioLevel(0);
    setWaveformBands(EMPTY_WAVEFORM_BANDS);
  }, [clearCaptionTimers]);

  const stopListeningHardware = useCallback((preserveRecorderOnStop = false) => {
    if (micRafRef.current) {
      window.cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.abort();
      } catch {
        // Ignore
      }
      recognitionRef.current = null;
    }
    if (
      !preserveRecorderOnStop &&
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== 'inactive'
    ) {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
      mediaRecorderRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    if (micAudioCtxRef.current) {
      micAudioCtxRef.current.close().catch(() => {});
      micAudioCtxRef.current = null;
    }
    setIsMicMuted(false);
    setInterimTranscript('');
    setAudioLevel(0);
    setWaveformBands(EMPTY_WAVEFORM_BANDS);
  }, []);

  // Full teardown on unmount and when iOS/mobile browser tabs move to background
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        abortInFlightRequests();
        stopListeningHardware();
        stopSpeakingHardware();
        setVoiceState((prev) => (prev === 'error' ? 'error' : 'idle'));
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      abortInFlightRequests();
      stopListeningHardware();
      stopSpeakingHardware();
      if (playbackCtxRef.current) {
        playbackCtxRef.current.close().catch(() => {});
        playbackCtxRef.current = null;
      }
    };
  }, [abortInFlightRequests, stopListeningHardware, stopSpeakingHardware]);

  // Immediate hardware halt if Emergency Stop is engaged
  useEffect(() => {
    if (profile.emergencyStop) {
      abortInFlightRequests();
      stopListeningHardware();
      stopSpeakingHardware();
      setSessionActive(false);
      setVoiceState('idle');
      setErrorNotice({
        title: 'Emergency Stop Active',
        message: 'All microphone capture and voice synthesis have been halted.',
        recoveryHint: 'Release Emergency Stop from the top bar to resume GOD Voice.',
      });
    }
  }, [abortInFlightRequests, profile.emergencyStop, stopListeningHardware, stopSpeakingHardware]);

  const scheduleSynchronizedCaptions = useCallback(
    (fullText: string, durationMs: number) => {
      clearCaptionTimers();
      const sentences = splitTextForCaptions(fullText);
      if (sentences.length === 0) return;
      setActiveCaption(sentences[0]);
      if (sentences.length === 1) return;

      const totalChars = sentences.reduce((acc, s) => acc + s.length, 0) || 1;
      let elapsed = 0;
      for (let i = 1; i < sentences.length; i += 1) {
        elapsed += (sentences[i - 1].length / totalChars) * durationMs;
        const timerId = window.setTimeout(() => {
          setActiveCaption(sentences[i]);
        }, Math.max(220, Math.round(elapsed)));
        captionTimersRef.current.push(timerId);
      }
    },
    [clearCaptionTimers]
  );

  /**
   * Decodes and plays genuine Gemini Neural WAV audio through a Web Audio
   * AnalyserNode so both GODParticleOrb and VoiceWaveform react to real sound.
   */
  const playNeuralAudio = useCallback(
    async (base64Wav: string, spokenText: string): Promise<void> => {
      const ctx = ensurePlaybackAudioContext();
      if (!ctx) {
        throw new VoiceProviderError(
          'provider_unavailable',
          'Web Audio API is unavailable in this browser for neural voice playback.'
        );
      }
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      const binary = window.atob(base64Wav);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }

      const decoded = await ctx.decodeAudioData(bytes.buffer.slice(0));
      const source = ctx.createBufferSource();
      source.buffer = decoded;

      const gain = ctx.createGain();
      gain.gain.value = outputMutedRef.current ? 0 : outputVolumeRef.current;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;

      source.connect(gain);
      gain.connect(analyser);
      analyser.connect(ctx.destination);

      playbackSourceRef.current = source;
      playbackGainRef.current = gain;

      const timeData = new Uint8Array(analyser.frequencyBinCount);
      const freqData = new Uint8Array(analyser.frequencyBinCount);

      setVoiceState('speaking');
      scheduleSynchronizedCaptions(spokenText, decoded.duration * 1000);

      return new Promise((resolve) => {
        let active = true;
        let lastUiUpdate = 0;

        const pumpAudioLevels = (now: number) => {
          if (!active) return;
          if (now - lastUiUpdate >= 40) {
            lastUiUpdate = now;
            if (outputMutedRef.current || outputVolumeRef.current === 0) {
              setAudioLevel(0);
              setWaveformBands(EMPTY_WAVEFORM_BANDS);
            } else {
              analyser.getByteTimeDomainData(timeData);
              analyser.getByteFrequencyData(freqData);
              setAudioLevel(computeNormalizedRmsAmplitude(timeData));
              setWaveformBands(
                extractWaveformBandsFromFrequencyData(freqData, WAVEFORM_BAND_COUNT)
              );
            }
          }
          playbackRafRef.current = window.requestAnimationFrame(pumpAudioLevels);
        };
        playbackRafRef.current = window.requestAnimationFrame(pumpAudioLevels);

        source.onended = () => {
          active = false;
          if (playbackRafRef.current) {
            window.cancelAnimationFrame(playbackRafRef.current);
            playbackRafRef.current = null;
          }
          playbackSourceRef.current = null;
          playbackGainRef.current = null;
          clearCaptionTimers();
          setAudioLevel(0);
          setWaveformBands(EMPTY_WAVEFORM_BANDS);
          setActiveCaption('');
          setVoiceState((prev) => (prev === 'speaking' ? 'idle' : prev));
          resolve();
        };

        source.start(0);
      });
    },
    [clearCaptionTimers, ensurePlaybackAudioContext, scheduleSynchronizedCaptions]
  );

  const submitVoiceTurn = useCallback(
    async (spokenText: string) => {
      const cleaned = spokenText.trim();
      if (!cleaned) return;
      if (profile.emergencyStop) {
        setErrorNotice({
          title: 'Emergency Stop Active',
          message: 'Disengage Emergency Stop before conversing with GOD-X.',
        });
        setVoiceState('error');
        return;
      }

      abortInFlightRequests();
      stopSpeakingHardware();
      setErrorNotice(null);
      setInterimTranscript('');
      setSessionActive(true);

      const detectedLang = detectSpokenLanguage(cleaned, languageMode);
      const userTurn: VoiceTranscriptTurn = {
        id: `vt-u-${Date.now()}`,
        role: 'user',
        text: cleaned,
        language: detectedLang,
        timestamp: new Date().toISOString(),
      };
      setTurns((prev) => [...prev, userTurn]);

      // Honest auth gate: never fake Gemini Neural Voice with robotic browser speechSynthesis
      if (!firebaseUser) {
        const noticeText =
          detectedLang === 'hi'
            ? 'Gemini Neural Voice और लाइव GOD-X टूल्स के लिए कृपया Google से साइन इन करें।'
            : 'Sign in with Google to authenticate Gemini Neural Voice and live GOD-X reasoning. Generic browser speech synthesis is intentionally disabled so you only hear genuine neural voice audio.';
        setTurns((prev) => [
          ...prev,
          {
            id: `vt-a-${Date.now()}`,
            role: 'assistant',
            text: noticeText,
            language: detectedLang,
            timestamp: new Date().toISOString(),
          },
        ]);
        setVoiceState('idle');
        setErrorNotice({
          title: 'Google Sign-In Required for Neural Voice',
          message:
            'Your prompt was recorded in the transcript, but authenticated Gemini Neural Voice requires signing in.',
          requiresSignIn: true,
        });
        return;
      }

      const controller = new AbortController();
      activeRequestAbortRef.current = controller;
      setVoiceState('thinking');
      setAudioLevel(0);
      setWaveformBands(EMPTY_WAVEFORM_BANDS);

      try {
        const idToken = await firebaseUser.getIdToken();
        const historyPayload = turnsRef.current.slice(-8).map((t) => ({
          role: t.role,
          text: t.text,
        }));

        const converseResult = await adapter.converse({
          text: cleaned,
          language: languageMode,
          history: historyPayload,
          emergencyStop: profile.emergencyStop,
          idToken,
          signal: controller.signal,
        });

        const assistantTurn: VoiceTranscriptTurn = {
          id: `vt-a-${Date.now()}`,
          role: 'assistant',
          text: converseResult.reply,
          language: converseResult.language,
          timestamp: new Date().toISOString(),
          toolsUsed: converseResult.toolsUsed,
        };
        setTurns((prev) => [...prev, assistantTurn]);

        recordAuditEvent({
          action: 'GOD_VOICE_TURN',
          category: 'voice',
          severity: 'info',
          summary: `Voice exchange (${converseResult.language.toUpperCase()})${
            converseResult.toolsUsed.length
              ? ` · ${converseResult.toolsUsed.length} tool(s)`
              : ''
          }`,
        }).catch(() => {});

        if (outputMutedRef.current || outputVolumeRef.current === 0) {
          setVoiceState('idle');
          return;
        }

        // Synthesize genuine Gemini Neural Voice audio (zero browser speechSynthesis fallback)
        const speakResult = await adapter.synthesizeSpeech({
          text: converseResult.reply,
          voiceName: selectedVoice,
          language: converseResult.language,
          emergencyStop: profile.emergencyStop,
          idToken,
          signal: controller.signal,
        });

        await playNeuralAudio(speakResult.audioBase64, converseResult.reply);
      } catch (err) {
        if (err instanceof VoiceProviderError && err.code === 'aborted') {
          setVoiceState('idle');
          return;
        }

        if (err instanceof VoiceProviderError && err.code === 'unauthenticated') {
          setErrorNotice({
            title: 'Session Authentication Expired',
            message: err.message,
            requiresSignIn: true,
          });
        } else {
          setErrorNotice({
            title: 'GOD Neural Voice Error',
            message:
              err instanceof Error
                ? err.message
                : 'Unable to complete Gemini Neural Voice turn.',
            recoveryHint:
              'Check your connection or backend GEMINI_API_KEY configuration, then try again.',
          });
        }
        setVoiceState('error');
        setAudioLevel(0);
        setWaveformBands(EMPTY_WAVEFORM_BANDS);
      } finally {
        if (activeRequestAbortRef.current === controller) {
          activeRequestAbortRef.current = null;
        }
      }
    },
    [
      abortInFlightRequests,
      adapter,
      firebaseUser,
      languageMode,
      playNeuralAudio,
      profile.emergencyStop,
      recordAuditEvent,
      selectedVoice,
      stopSpeakingHardware,
    ]
  );

  const startListening = useCallback(async () => {
    if (profile.emergencyStop) {
      setErrorNotice({
        title: 'Emergency Stop Active',
        message: 'Release Emergency Stop before enabling microphone listening.',
      });
      setVoiceState('error');
      return;
    }

    ensurePlaybackAudioContext();
    abortInFlightRequests();
    stopSpeakingHardware();
    stopListeningHardware();
    setErrorNotice(null);

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      const classified = classifyMicAccessError(new Error('HTTPS secure context required'));
      setErrorNotice({
        title: classified.title,
        message: classified.message,
        recoveryHint: classified.recoveryHint,
      });
      setVoiceState('error');
      return;
    }

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const classified = classifyMicAccessError(
        new Error('navigator.mediaDevices.getUserMedia unavailable')
      );
      setErrorNotice({
        title: classified.title,
        message: classified.message,
        recoveryHint: classified.recoveryHint,
      });
      setVoiceState('error');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;
      setSessionActive(true);
      setIsMicMuted(false);
      setVoiceState('listening');

      // Attach real Web Audio AnalyserNode to drive GODParticleOrb + VoiceWaveform
      const AudioCtx = getAudioContextCtor();
      if (AudioCtx) {
        const micCtx = new AudioCtx();
        micAudioCtxRef.current = micCtx;
        if (micCtx.state === 'suspended') {
          await micCtx.resume().catch(() => {});
        }
        const source = micCtx.createMediaStreamSource(stream);
        const analyser = micCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);

        const timeData = new Uint8Array(analyser.frequencyBinCount);
        const freqData = new Uint8Array(analyser.frequencyBinCount);
        let lastUiUpdate = 0;

        const pumpMicAudio = (now: number) => {
          if (!micStreamRef.current) return;
          if (now - lastUiUpdate >= 40) {
            lastUiUpdate = now;
            const tracks = micStreamRef.current.getAudioTracks();
            const muted = tracks.length > 0 && !tracks[0].enabled;
            if (muted) {
              setAudioLevel(0);
              setWaveformBands(EMPTY_WAVEFORM_BANDS);
            } else {
              analyser.getByteTimeDomainData(timeData);
              analyser.getByteFrequencyData(freqData);
              setAudioLevel(computeNormalizedRmsAmplitude(timeData));
              setWaveformBands(
                extractWaveformBandsFromFrequencyData(freqData, WAVEFORM_BAND_COUNT)
              );
            }
          }
          micRafRef.current = window.requestAnimationFrame(pumpMicAudio);
        };
        micRafRef.current = window.requestAnimationFrame(pumpMicAudio);
      }

      const SpeechRecCtor = getSpeechRecognitionCtor();
      if (SpeechRecCtor) {
        const recognition = new SpeechRecCtor();
        recognition.lang = languageMode === 'hi-IN' ? 'hi-IN' : 'en-IN';
        recognition.continuous = false;
        recognition.interimResults = true;
        recognitionRef.current = recognition;

        let finalBuffer = '';

        recognition.onresult = (event) => {
          let interim = '';
          for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const res = event.results[i];
            const chunk = res[0]?.transcript || '';
            if (res.isFinal) {
              finalBuffer = `${finalBuffer} ${chunk}`.trim();
            } else {
              interim = `${interim} ${chunk}`.trim();
            }
          }
          setInterimTranscript(finalBuffer || interim);

          if (finalBuffer) {
            const toSend = finalBuffer;
            finalBuffer = '';
            stopListeningHardware();
            void submitVoiceTurn(toSend);
          }
        };

        recognition.onerror = (ev) => {
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
            const classified = classifyMicAccessError({ name: 'NotAllowedError' });
            stopListeningHardware();
            setErrorNotice({
              title: classified.title,
              message: classified.message,
              recoveryHint: classified.recoveryHint,
              canRetryMic: true,
            });
            setVoiceState('error');
          } else if (ev.error === 'no-speech') {
            stopListeningHardware();
            setVoiceState('idle');
          } else if (ev.error !== 'aborted') {
            stopListeningHardware();
            setErrorNotice({
              title: 'Speech Recognition Notice',
              message: `Browser speech recognition reported "${ev.error}".`,
              recoveryHint: 'Tap the microphone to retry or type your prompt in the transcript panel.',
              canRetryMic: true,
            });
            setVoiceState('error');
          }
        };

        recognition.onend = () => {
          if (micStreamRef.current && !finalBuffer) {
            stopListeningHardware();
            setVoiceState((prev) => (prev === 'listening' ? 'idle' : prev));
          }
        };

        recognition.start();
      } else if (typeof MediaRecorder !== 'undefined') {
        // Real server-side audio transcription fallback (gemini-3.5-transcribe)
        recordedChunksRef.current = [];
        const preferredMime = pickSupportedRecorderMimeType();
        const recorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime })
          : new MediaRecorder(stream);
        mediaRecorderRef.current = recorder;

        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) {
            recordedChunksRef.current.push(ev.data);
          }
        };

        recorder.onstop = async () => {
          mediaRecorderRef.current = null;
          const mimeType = recorder.mimeType || preferredMime || 'audio/webm';
          const blob = new Blob(recordedChunksRef.current, { type: mimeType });
          recordedChunksRef.current = [];

          if (blob.size < 350) {
            setVoiceState('idle');
            return;
          }

          if (!firebaseUser) {
            setVoiceState('idle');
            setErrorNotice({
              title: 'Google Sign-In Required for Transcription',
              message: 'Sign in with Google to transcribe recorded audio with Gemini.',
              requiresSignIn: true,
            });
            return;
          }

          const controller = new AbortController();
          activeRequestAbortRef.current = controller;
          setVoiceState('thinking');

          try {
            const base64: string = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onloadend = () => {
                const raw = String(reader.result || '');
                resolve(raw.includes(',') ? raw.split(',')[1] : raw);
              };
              reader.onerror = () => reject(new Error('Failed to encode captured audio.'));
              reader.readAsDataURL(blob);
            });

            const idToken = await firebaseUser.getIdToken();
            const transcribed = await adapter.transcribeAudio({
              audioBase64: base64,
              mimeType,
              emergencyStop: profile.emergencyStop,
              idToken,
              signal: controller.signal,
            });

            if (!transcribed.transcript) {
              setVoiceState('idle');
              setErrorNotice({
                title: 'No Speech Detected',
                message: 'No clear speech was detected in that recording.',
                recoveryHint: 'Tap the microphone and speak clearly, or check your input device.',
                canRetryMic: true,
              });
              return;
            }

            await submitVoiceTurn(transcribed.transcript);
          } catch (err) {
            if (err instanceof VoiceProviderError && err.code === 'aborted') {
              setVoiceState('idle');
              return;
            }
            setErrorNotice({
              title: 'Audio Transcription Failed',
              message:
                err instanceof Error ? err.message : 'Unable to transcribe recorded audio.',
              canRetryMic: true,
            });
            setVoiceState('error');
          } finally {
            if (activeRequestAbortRef.current === controller) {
              activeRequestAbortRef.current = null;
            }
          }
        };

        recorder.start();
      }
    } catch (err) {
      stopListeningHardware();
      const classified = classifyMicAccessError(err);
      setErrorNotice({
        title: classified.title,
        message: classified.message,
        recoveryHint: classified.recoveryHint,
        canRetryMic: classified.kind !== 'unsupported' && classified.kind !== 'insecure_context',
      });
      setVoiceState('error');
    }
  }, [
    abortInFlightRequests,
    adapter,
    ensurePlaybackAudioContext,
    firebaseUser,
    languageMode,
    profile.emergencyStop,
    stopListeningHardware,
    stopSpeakingHardware,
    submitVoiceTurn,
  ]);

  const handlePrimaryMicAction = () => {
    ensurePlaybackAudioContext();

    if (voiceState === 'speaking') {
      // Immediate barge-in: stop neural audio playback and start listening
      abortInFlightRequests();
      stopSpeakingHardware();
      void startListening();
      return;
    }

    if (voiceState === 'listening') {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        const recorder = mediaRecorderRef.current;
        stopListeningHardware(true);
        recorder.stop();
        return;
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          stopListeningHardware();
          setVoiceState('idle');
        }
        return;
      }
      stopListeningHardware();
      setVoiceState('idle');
      return;
    }

    void startListening();
  };

  const handleToggleMicMute = () => {
    if (!micStreamRef.current) return;
    const nextMuted = !isMicMuted;
    for (const track of micStreamRef.current.getAudioTracks()) {
      track.enabled = !nextMuted;
    }
    setIsMicMuted(nextMuted);
    if (nextMuted) {
      setAudioLevel(0);
      setWaveformBands(EMPTY_WAVEFORM_BANDS);
    }
  };

  const handleInterruptAI = () => {
    abortInFlightRequests();
    stopSpeakingHardware();
    setVoiceState('idle');
  };

  const handleEndSession = () => {
    abortInFlightRequests();
    stopListeningHardware();
    stopSpeakingHardware();
    setSessionActive(false);
    setErrorNotice(null);
    setVoiceState('idle');
  };

  const handleVolumeChange = (nextVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextVolume));
    setOutputVolume(clamped);
    if (clamped > 0 && outputMuted) {
      setOutputMuted(false);
    }
  };

  const handleToggleOutputMute = () => {
    setOutputMuted((prev) => !prev);
  };

  const handleDismissError = () => {
    setErrorNotice(null);
    setVoiceState((prev) => (prev === 'error' ? 'idle' : prev));
  };

  const handleSubmitText = (text: string) => {
    ensurePlaybackAudioContext();
    void submitVoiceTurn(text);
  };

  const connectionBadge = resolveVoiceConnectionStatus({
    isSignedIn: Boolean(firebaseUser),
    emergencyStop: profile.emergencyStop,
    sessionActive,
    voiceState,
    capabilities,
  });

  const stateBadge = STATE_BADGES[voiceState];

  return (
    <section
      aria-label="GOD-X Voice Core"
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 bg-[#06090f] text-slate-100 flex flex-col overflow-y-auto px-4 sm:px-8 py-5'
          : 'w-full text-slate-100 flex flex-col min-h-[calc(100vh-8rem)]'
      }
    >
      {/* Minimal Header Strip */}
      <div className="flex items-center justify-between gap-3 pb-4">
        <div className="min-w-0">
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-white truncate">
            GOD Voice Core
          </h1>
          <p className="text-xs text-slate-400 truncate">
            Gemini Neural Voice · Natural English &amp; Hindi · Turn-based audio with interruption
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {capabilities && !capabilities.configured && (
            <button
              type="button"
              onClick={() => void refreshCapabilities()}
              disabled={statusChecking}
              aria-label="Recheck voice provider status"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${statusChecking ? 'animate-spin' : ''}`} />
              <span>Recheck</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsFullscreen((v) => !v)}
            aria-label={isFullscreen ? 'Exit full screen voice mode' : 'Enter full screen voice mode'}
            title={isFullscreen ? 'Exit full screen' : 'Full screen'}
            className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.07] text-slate-300 hover:text-white transition-colors cursor-pointer"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Main Split Stage: Centered 3D Particle Orb + Toggleable Transcript */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div
          className={`${
            showTranscript ? 'lg:col-span-7 xl:col-span-8' : 'lg:col-span-12'
          } flex flex-col items-center justify-between py-2 sm:py-4 gap-5`}
        >
          {/* 3D Particle Sphere Focal Point */}
          <div className="flex flex-col items-center justify-center w-full">
            <GODParticleOrb
              state={voiceState}
              audioLevel={isMicMuted && voiceState === 'listening' ? 0 : audioLevel}
              size={isFullscreen ? 380 : undefined}
            />

            {/* Minimal State Indicator Pill */}
            <div
              data-testid="voice-state-indicator"
              className={`mt-2 inline-flex items-center gap-2 px-4 py-1.5 rounded-full border text-xs font-medium transition-colors ${stateBadge.borderClass} ${stateBadge.textClass}`}
            >
              <AudioLines className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                {voiceState === 'listening' && isMicMuted ? 'Microphone Muted' : stateBadge.label}
              </span>
              <span
                className={`w-1.5 h-1.5 rounded-full ${stateBadge.dotClass}`}
                aria-hidden="true"
              />
            </div>

            {/* Real Web Audio Waveform */}
            <VoiceWaveform
              levels={waveformBands}
              state={voiceState}
              audioLevel={audioLevel}
              muted={isMicMuted && voiceState === 'listening'}
              className="mt-3 w-full max-w-md"
            />

            {/* Reserved Live Caption / Interim Speech Slot (Zero Layout Shift) */}
            <div className="mt-1 min-h-[2.75rem] max-w-lg w-full px-3 flex items-center justify-center text-center">
              {voiceState === 'listening' && interimTranscript && (
                <p className="text-sm text-cyan-200 leading-relaxed line-clamp-2">
                  “{interimTranscript}”
                </p>
              )}
              {voiceState === 'speaking' && activeCaption && (
                <p aria-live="polite" className="text-sm text-slate-100 leading-relaxed line-clamp-2">
                  {activeCaption}
                </p>
              )}
              {voiceState === 'thinking' && (
                <p className="text-xs font-mono text-indigo-300">
                  Reasoning with Gemini &amp; synthesizing neural speech…
                </p>
              )}
            </div>
          </div>

          {/* Honest Error & Recovery Panel */}
          {errorNotice && (
            <div
              role="alert"
              data-testid="voice-error-recovery"
              className="w-full max-w-xl rounded-2xl bg-rose-950/35 border border-rose-500/35 px-4 py-3.5 text-left space-y-2.5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <div className="space-y-1 min-w-0">
                    <p className="text-xs font-semibold text-rose-100">{errorNotice.title}</p>
                    <p className="text-xs text-rose-200/90 leading-relaxed">
                      {errorNotice.message}
                    </p>
                    {errorNotice.recoveryHint && (
                      <p className="text-[11px] text-slate-300 leading-relaxed">
                        {errorNotice.recoveryHint}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleDismissError}
                  aria-label="Dismiss voice error"
                  className="p-1 rounded-lg text-rose-300 hover:text-white hover:bg-white/[0.08] shrink-0 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pl-6">
                {errorNotice.canRetryMic && (
                  <button
                    type="button"
                    onClick={() => void startListening()}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-400 hover:bg-cyan-300 text-[#041017] transition-colors cursor-pointer"
                  >
                    Retry Microphone
                  </button>
                )}
                {errorNotice.requiresSignIn && !firebaseUser && (
                  <button
                    type="button"
                    onClick={() => void signInWithGoogle()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-400 hover:bg-cyan-300 text-[#041017] transition-colors cursor-pointer"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>Sign in with Google</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleDismissError}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 transition-colors cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* Voice Controls Dock */}
          <VoiceControlBar
            voiceState={voiceState}
            sessionActive={sessionActive}
            isMicMuted={isMicMuted}
            outputVolume={outputVolume}
            outputMuted={outputMuted}
            selectedVoice={selectedVoice}
            languageMode={languageMode}
            showTranscript={showTranscript}
            connectionBadge={connectionBadge}
            disabled={profile.emergencyStop}
            onPrimaryMicAction={handlePrimaryMicAction}
            onToggleMicMute={handleToggleMicMute}
            onInterruptAI={handleInterruptAI}
            onEndSession={handleEndSession}
            onToggleTranscript={() => setShowTranscript((v) => !v)}
            onVolumeChange={handleVolumeChange}
            onToggleOutputMute={handleToggleOutputMute}
            onVoiceChange={setSelectedVoice}
            onLanguageChange={setLanguageMode}
          />
        </div>

        {/* Toggleable Side Transcript & Typed Fallback Panel */}
        {showTranscript && (
          <div className="lg:col-span-5 xl:col-span-4 w-full">
            <VoiceTranscript
              turns={turns}
              interimTranscript={interimTranscript}
              activeCaption={activeCaption}
              voiceState={voiceState}
              selectedVoice={selectedVoice}
              textDraft={textDraft}
              disabled={profile.emergencyStop || voiceState === 'thinking'}
              onTextDraftChange={setTextDraft}
              onSubmitText={handleSubmitText}
              onClear={() => setTurns([])}
            />
          </div>
        )}
      </div>
    </section>
  );
};
