import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AudioLines,
  Camera,
  Check,
  Copy,
  Image as ImageIcon,
  Loader2,
  LogIn,
  MessageSquarePlus,
  Mic,
  Plus,
  RotateCcw,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import { MarkdownRenderer } from '../components/MarkdownRenderer';
import { GODParticleOrb } from '../components/GODParticleOrb';
import { UnifiedComposer, type UnifiedComposerHandle } from '../components/UnifiedComposer';
import {
  extractVerifiedVisualObservations,
  type ChatImageAttachment,
} from '../shared/chatComposerLogic';
import {
  DEFAULT_GOD_VOICE,
  computeNormalizedRmsAmplitude,
  detectSpokenLanguage,
} from '../shared/voiceLogic';
import {
  GeminiNeuralVoiceAdapter,
  VoiceProviderError,
} from '../shared/VoiceProviderAdapter';

const SUGGESTED_PROMPTS = [
  {
    title: 'Design a system architecture',
    prompt: 'Design a resilient multi-agent architecture with strict least-privilege tool boundaries.',
  },
  {
    title: 'Write production TypeScript',
    prompt: 'Write a TypeScript token-bucket rate limiter with clean unit tests and zero external dependencies.',
  },
  {
    title: 'Analyze security trade-offs',
    prompt: 'Compare Cloud KMS envelope encryption with client-side field encryption for multi-tenant apps.',
  },
];

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

function parseUserImageReference(content: string): { fileRef: string | null; text: string } {
  const match = content.match(/^\[Image attached:\s*([^\]]+)\]\n?([\s\S]*)$/);
  if (!match) {
    return { fileRef: null, text: content };
  }
  return {
    fileRef: match[1].trim() || 'image',
    text: match[2].trim(),
  };
}

export const ChatView: React.FC = () => {
  const {
    firebaseUser,
    signInWithGoogle,
    profile,
    setActiveSection,
    conversations,
    activeConversationId,
    startNewConversation,
    prefillChatInput,
    clearPrefillChatInput,
    messages,
    ephemeralVisionByMessageId,
    isStreamingChat,
    streamingText,
    streamingMeta,
    chatError,
    failedGeneration,
    clearChatError,
    clearFailedGeneration,
    retryLastFailedGeneration,
    sendChatMessage,
    abortActiveStream,
  } = useGodWorkspace();

  const voiceAdapter = useMemo(() => new GeminiNeuralVoiceAdapter(), []);
  const composerRef = useRef<UnifiedComposerHandle | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const [input, setInput] = useState('');
  const [attachment, setAttachment] = useState<ChatImageAttachment | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Inline GOD Neural Voice playback state (uses existing Gemini Neural TTS without leaving Chat)
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [voicePlaybackState, setVoicePlaybackState] = useState<
    'idle' | 'synthesizing' | 'speaking'
  >('idle');
  const [voicePlaybackLevel, setVoicePlaybackLevel] = useState<number>(0);
  const [voicePlaybackError, setVoicePlaybackError] = useState<string | null>(null);

  const playbackCtxRef = useRef<AudioContext | null>(null);
  const playbackSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const playbackRafRef = useRef<number | null>(null);
  const speakAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (prefillChatInput) {
      setInput(prefillChatInput);
      clearPrefillChatInput();
    }
  }, [prefillChatInput, clearPrefillChatInput]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingText]);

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

  const stopInlineVoicePlayback = useCallback(() => {
    if (speakAbortRef.current) {
      speakAbortRef.current.abort();
      speakAbortRef.current = null;
    }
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
    setVoicePlaybackLevel(0);
    setVoicePlaybackState('idle');
    setSpeakingMessageId(null);
  }, []);

  useEffect(() => {
    const onVisChange = () => {
      if (document.hidden) {
        stopInlineVoicePlayback();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
      stopInlineVoicePlayback();
      if (playbackCtxRef.current) {
        playbackCtxRef.current.close().catch(() => {});
        playbackCtxRef.current = null;
      }
    };
  }, [stopInlineVoicePlayback]);

  useEffect(() => {
    if (profile.emergencyStop) {
      stopInlineVoicePlayback();
    }
  }, [profile.emergencyStop, stopInlineVoicePlayback]);

  const speakReplyWithGodNeuralVoice = useCallback(
    async (messageId: string, text: string, lang?: 'en' | 'hi') => {
      const cleaned = text.trim();
      if (!cleaned || profile.emergencyStop) return;

      stopInlineVoicePlayback();
      setVoicePlaybackError(null);

      if (!firebaseUser) {
        setVoicePlaybackError(
          'Sign in with Google to play responses with Gemini Neural Voice.'
        );
        return;
      }

      const ctx = ensurePlaybackAudioContext();
      if (!ctx) {
        setVoicePlaybackError('Web Audio API is unavailable in this browser.');
        return;
      }

      const controller = new AbortController();
      speakAbortRef.current = controller;
      setSpeakingMessageId(messageId);
      setVoicePlaybackState('synthesizing');

      try {
        const idToken = await firebaseUser.getIdToken();
        const language = lang || detectSpokenLanguage(cleaned, 'auto');
        const ttsResult = await voiceAdapter.synthesizeSpeech({
          text: cleaned.slice(0, 1800),
          voiceName: DEFAULT_GOD_VOICE,
          language,
          emergencyStop: profile.emergencyStop,
          idToken,
          signal: controller.signal,
        });

        if (ctx.state === 'suspended') {
          await ctx.resume();
        }

        const binary = window.atob(ttsResult.audioBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }

        const decoded = await ctx.decodeAudioData(bytes.buffer.slice(0));
        const source = ctx.createBufferSource();
        source.buffer = decoded;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyser.connect(ctx.destination);

        playbackSourceRef.current = source;
        setVoicePlaybackState('speaking');

        const timeData = new Uint8Array(analyser.frequencyBinCount);
        let active = true;
        let lastUi = 0;

        const pump = (now: number) => {
          if (!active) return;
          if (now - lastUi >= 45) {
            lastUi = now;
            analyser.getByteTimeDomainData(timeData);
            setVoicePlaybackLevel(computeNormalizedRmsAmplitude(timeData));
          }
          playbackRafRef.current = window.requestAnimationFrame(pump);
        };
        playbackRafRef.current = window.requestAnimationFrame(pump);

        source.onended = () => {
          active = false;
          if (playbackRafRef.current) {
            window.cancelAnimationFrame(playbackRafRef.current);
            playbackRafRef.current = null;
          }
          playbackSourceRef.current = null;
          setVoicePlaybackLevel(0);
          setVoicePlaybackState('idle');
          setSpeakingMessageId(null);
        };

        source.start(0);
      } catch (err) {
        if (err instanceof VoiceProviderError && err.code === 'aborted') {
          setVoicePlaybackState('idle');
          setSpeakingMessageId(null);
          return;
        }
        setVoicePlaybackError(
          err instanceof Error ? err.message : 'Unable to synthesize GOD Neural Voice audio.'
        );
        setVoicePlaybackState('idle');
        setSpeakingMessageId(null);
      } finally {
        if (speakAbortRef.current === controller) {
          speakAbortRef.current = null;
        }
      }
    },
    [
      ensurePlaybackAudioContext,
      firebaseUser,
      profile.emergencyStop,
      stopInlineVoicePlayback,
      voiceAdapter,
    ]
  );

  const activeConversation = activeConversationId
    ? conversations.find((c) => c.id === activeConversationId) || null
    : null;

  const handleComposerSubmit = async (options?: {
    overrideText?: string;
    spokenResponse?: boolean;
  }) => {
    if (isStreamingChat) return;
    const currentPrompt = options?.overrideText !== undefined ? options.overrideText : input;
    const currentAttachment = attachment;
    if (!currentPrompt.trim() && !currentAttachment) {
      return;
    }

    if (options?.spokenResponse) {
      ensurePlaybackAudioContext();
    }

    if (firebaseUser && !profile.emergencyStop && profile.executionMode !== 'local') {
      setInput('');
      setAttachment(null);
    }

    const result = await sendChatMessage(currentPrompt, currentAttachment, {
      spokenResponse: options?.spokenResponse,
    });

    if (!result) {
      // Preserve user prompt & attachment in composer when generation fails or is aborted
      if (firebaseUser && !profile.emergencyStop && profile.executionMode !== 'local') {
        setInput((prev) => (prev.trim() ? prev : currentPrompt));
        if (currentAttachment) {
          setAttachment((prev) => prev ?? currentAttachment);
        }
      }
      return;
    }

    if (options?.spokenResponse) {
      void speakReplyWithGodNeuralVoice(
        result.assistantMessageId,
        result.replyText,
        result.language
      );
    }
  };

  const handleRetryFailedGeneration = async () => {
    if (isStreamingChat || !failedGeneration) return;
    if (failedGeneration.spokenResponse) {
      ensurePlaybackAudioContext();
    }
    const result = await retryLastFailedGeneration();
    if (result) {
      setInput('');
      setAttachment(null);
      if (failedGeneration.spokenResponse) {
        void speakReplyWithGodNeuralVoice(
          result.assistantMessageId,
          result.replyText,
          result.language
        );
      }
    }
  };

  const handleFollowUpOnImage = (image: ChatImageAttachment) => {
    setAttachment(image);
    composerRef.current?.focusInput();
  };

  const handleCopyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const getAuthToken = useCallback(async () => {
    if (!firebaseUser) return null;
    try {
      return await firebaseUser.getIdToken();
    } catch {
      return null;
    }
  }, [firebaseUser]);

  const showEmptyWelcome = messages.length === 0 && !isStreamingChat;

  return (
    <div className="flex flex-col h-[calc(100dvh-3.5rem)] w-full relative overflow-hidden">
      {/* Subtle atmospheric top radiance (restrained, minimal) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 left-1/2 -translate-x-1/2 w-[560px] h-[260px] rounded-full opacity-25 blur-[110px]"
        style={{
          background:
            'radial-gradient(circle, rgba(34,211,238,0.28) 0%, rgba(124,58,237,0.16) 55%, transparent 75%)',
        }}
      />

      {/* Quiet Conversation Sub-Header (only shown when inside an active thread) */}
      {!showEmptyWelcome && (
        <div className="shrink-0 px-4 sm:px-6 py-2.5 border-b border-white/[0.05] flex items-center justify-between gap-3">
          <p className="text-sm font-medium text-slate-200 truncate">
            {activeConversation?.title || 'Conversation'}
          </p>
          <button
            type="button"
            onClick={() => {
              stopInlineVoicePlayback();
              setAttachment(null);
              startNewConversation();
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.07] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New chat</span>
          </button>
        </div>
      )}

      {/* Main Scrollable Conversation Canvas */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6">
        {showEmptyWelcome ? (
          <div className="min-h-full max-w-3xl mx-auto flex flex-col items-center justify-center py-6 sm:py-12 space-y-6 sm:space-y-8">
            {/* Minimal GOD-X Identity Anchor */}
            <div className="flex flex-col items-center text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-[#0e141f] border border-white/[0.1] flex items-center justify-center shadow-[0_0_40px_rgba(34,211,238,0.12)]">
                <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" className="w-7 h-7">
                  <path
                    d="M14 2.5L24 8.25V19.75L14 25.5L4 19.75V8.25L14 2.5Z"
                    stroke="url(#godx-chat-hex)"
                    strokeWidth="2"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M14 8.5L18.8 11.25V16.75L14 19.5L9.2 16.75V11.25L14 8.5Z"
                    stroke="#22D3EE"
                    strokeOpacity="0.65"
                    strokeWidth="1.2"
                    strokeLinejoin="round"
                  />
                  <defs>
                    <linearGradient
                      id="godx-chat-hex"
                      x1="4"
                      y1="3"
                      x2="24"
                      y2="25"
                      gradientUnits="userSpaceOnUse"
                    >
                      <stop stopColor="#22D3EE" />
                      <stop offset="1" stopColor="#818CF8" />
                    </linearGradient>
                  </defs>
                </svg>
              </div>

              <div className="space-y-2">
                <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
                  How can GOD-X help?
                </h1>
                <p className="text-sm text-slate-400 max-w-md mx-auto leading-relaxed">
                  Type a question, capture a photo, upload an image, or speak directly — all inside
                  one conversation.
                </p>
              </div>

              {/* Direct Inline Multimodal Actions (stay right inside Chat) */}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => composerRef.current?.openCamera()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-200 hover:text-white bg-[#0d131d] hover:bg-[#131b29] border border-white/[0.08] hover:border-cyan-400/35 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Camera className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Camera</span>
                </button>
                <button
                  type="button"
                  onClick={() => composerRef.current?.openGallery()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-200 hover:text-white bg-[#0d131d] hover:bg-[#131b29] border border-white/[0.08] hover:border-cyan-400/35 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Upload Image</span>
                </button>
                <button
                  type="button"
                  onClick={() => composerRef.current?.toggleVoice()}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-200 hover:text-white bg-[#0d131d] hover:bg-[#131b29] border border-white/[0.08] hover:border-cyan-400/35 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Mic className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Speak</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSection('voice')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.07] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <AudioLines className="w-3.5 h-3.5 text-indigo-300" />
                  <span>Voice Orb</span>
                </button>
              </div>
            </div>

            {/* Clean Starter Prompts */}
            <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-3">
              {SUGGESTED_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => {
                    setInput(item.prompt);
                    composerRef.current?.focusInput();
                  }}
                  className="text-left p-4 rounded-2xl bg-[#0c111a] hover:bg-[#111826] border border-white/[0.07] hover:border-cyan-400/30 transition-all space-y-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50"
                >
                  <p className="text-xs font-semibold text-slate-200">{item.title}</p>
                  <p className="text-xs text-slate-400 leading-relaxed line-clamp-2">
                    {item.prompt}
                  </p>
                </button>
              ))}
            </div>

            {!firebaseUser && (
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-slate-400">
                <span>Preview workspace active. Sign in for live Gemini Vision, Voice &amp; Chat.</span>
                <button
                  type="button"
                  onClick={() => void signInWithGoogle()}
                  className="inline-flex items-center gap-1.5 text-cyan-300 hover:text-cyan-200 font-medium whitespace-nowrap cursor-pointer"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  <span>Sign in with Google</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="max-w-3xl mx-auto py-6 sm:py-8 space-y-7">
            {messages.map((msg) => {
              const ephemeralMeta = ephemeralVisionByMessageId[msg.id];
              const isSpeakingThis = speakingMessageId === msg.id && voicePlaybackState !== 'idle';

              if (msg.role === 'user') {
                const parsed = parseUserImageReference(msg.content);
                return (
                  <article key={msg.id} className="flex justify-end">
                    <div className="max-w-[88%] sm:max-w-xl rounded-2xl px-4 py-3 bg-[#121a28] border border-white/[0.08] text-slate-100 space-y-2.5">
                      {ephemeralMeta?.image ? (
                        <div className="overflow-hidden rounded-xl border border-white/[0.1] bg-black/40">
                          <img
                            src={ephemeralMeta.image.dataUrl}
                            alt={ephemeralMeta.image.fileName}
                            referrerPolicy="no-referrer"
                            className="max-h-56 w-auto max-w-full object-contain block"
                          />
                        </div>
                      ) : parsed.fileRef ? (
                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.05] border border-white/[0.08] text-[11px] text-slate-300">
                          <ImageIcon className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                          <span className="truncate max-w-[220px]">{parsed.fileRef}</span>
                        </div>
                      ) : null}
                      {parsed.text && (
                        <p className="text-[15px] leading-relaxed whitespace-pre-wrap">
                          {parsed.text}
                        </p>
                      )}
                    </div>
                  </article>
                );
              }

              // Assistant response: render verified inline Vision observations when present
              const verifiedVision = ephemeralMeta?.analysis
                ? extractVerifiedVisualObservations(ephemeralMeta.analysis)
                : null;

              return (
                <article key={msg.id} className="group space-y-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-medium text-cyan-300">GOD-X</span>
                      {msg.intent === 'vision' && (
                        <span className="text-[11px] font-mono text-slate-500 truncate">
                          · Gemini Vision ({verifiedVision?.modelName || msg.modelUsed})
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (isSpeakingThis) {
                            stopInlineVoicePlayback();
                          } else {
                            ensurePlaybackAudioContext();
                            void speakReplyWithGodNeuralVoice(
                              msg.id,
                              verifiedVision ? verifiedVision.answer : msg.content
                            );
                          }
                        }}
                        aria-label={isSpeakingThis ? 'Stop voice playback' : 'Play with GOD Voice'}
                        className={`inline-flex items-center gap-1 text-xs transition-colors cursor-pointer ${
                          isSpeakingThis
                            ? 'text-cyan-300'
                            : 'text-slate-500 hover:text-slate-200'
                        }`}
                      >
                        {isSpeakingThis ? (
                          <>
                            <Square className="w-3 h-3 fill-current" />
                            <span>Stop</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="w-3.5 h-3.5" />
                            <span>Listen</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleCopyMessage(msg.id, msg.content)}
                        aria-label="Copy response"
                        className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-200 transition-colors cursor-pointer"
                      >
                        {copiedId === msg.id ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-cyan-400" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {verifiedVision ? (
                    <div
                      data-testid="inline-vision-response-card"
                      className="space-y-3 rounded-2xl bg-[#0b111c] border border-white/[0.08] p-4"
                    >
                      {/* Compact thumbnail reference + asked question */}
                      {ephemeralMeta?.image && (
                        <div className="flex items-center gap-3 pb-2.5 border-b border-white/[0.06]">
                          <img
                            src={ephemeralMeta.image.dataUrl}
                            alt={ephemeralMeta.image.fileName}
                            referrerPolicy="no-referrer"
                            className="w-11 h-11 rounded-lg object-cover border border-white/[0.1] shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-xs text-slate-300 truncate">
                              {ephemeralMeta.question || 'Image analysis'}
                            </p>
                            <p className="text-[11px] text-slate-500 truncate">
                              {verifiedVision.environmentType
                                ? `${verifiedVision.environmentType}`
                                : ephemeralMeta.image.fileName}
                              {verifiedVision.totalVisibleObjectCount !== null
                                ? ` · ${verifiedVision.totalVisibleObjectCount} observed`
                                : ''}
                            </p>
                          </div>
                        </div>
                      )}

                      {/* Direct Gemini Answer */}
                      <p className="text-[15px] leading-relaxed text-slate-100 whitespace-pre-wrap">
                        {verifiedVision.answer}
                      </p>

                      {verifiedVision.sceneOverview && (
                        <p className="text-sm leading-relaxed text-slate-300">
                          {verifiedVision.sceneOverview}
                        </p>
                      )}

                      {/* Strictly Verified Visual Observations (zero fabricated boxes or confidence) */}
                      {verifiedVision.groups.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                          {verifiedVision.groups.map((group) => (
                            <div
                              key={group.title}
                              className="rounded-xl bg-[#070b12] border border-white/[0.06] p-3 space-y-1.5"
                            >
                              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-cyan-300/90">
                                {group.title}
                              </h3>
                              <ul className="space-y-1 text-xs text-slate-300 leading-relaxed">
                                {group.items.map((item, idx) => (
                                  <li key={idx}>• {item}</li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Follow-up Action right in Conversation */}
                      {ephemeralMeta?.image && (
                        <div className="pt-1 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06]">
                          <button
                            type="button"
                            onClick={() => handleFollowUpOnImage(ephemeralMeta.image!)}
                            className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-300 hover:text-cyan-200 transition-colors cursor-pointer"
                          >
                            <MessageSquarePlus className="w-3.5 h-3.5" />
                            <span>Ask a follow-up about this image</span>
                          </button>
                          <span className="text-[11px] text-slate-500">
                            Image kept ephemeral in-session only
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-slate-200 text-[15px] leading-relaxed">
                      <MarkdownRenderer content={msg.content} />
                    </div>
                  )}
                </article>
              );
            })}

            {/* Live Streaming Turn */}
            {isStreamingChat && (
              <article className="space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-medium text-cyan-300">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>
                    {streamingMeta?.intent === 'vision'
                      ? 'Analyzing image with Gemini Vision…'
                      : 'GOD-X is thinking…'}
                  </span>
                </div>
                <div className="text-slate-200 text-[15px] leading-relaxed">
                  {streamingText ? (
                    <MarkdownRenderer content={streamingText} />
                  ) : (
                    <p className="text-sm text-slate-400">Preparing response…</p>
                  )}
                </div>
              </article>
            )}

            <div ref={bottomRef} className="h-4" />
          </div>
        )}
      </div>

      {/* Anchored Bottom Multimodal Tray (safe-area aware for iPhone Safari) */}
      <div className="shrink-0 px-3 sm:px-6 pt-2 pb-[max(0.85rem,env(safe-area-inset-bottom))] sm:pb-4 bg-gradient-to-t from-[#06090f] via-[#06090f]/95 to-transparent space-y-2">
        {/* Compact Inline GOD Neural Voice Playback Dock */}
        {voicePlaybackState !== 'idle' && (
          <div
            data-testid="chat-inline-voice-playback"
            className="max-w-3xl mx-auto rounded-2xl bg-[#0a1220] border border-cyan-400/35 px-3.5 py-2 flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-3 min-w-0">
              <GODParticleOrb
                state={voicePlaybackState === 'speaking' ? 'speaking' : 'thinking'}
                audioLevel={voicePlaybackLevel}
                compact
                size={46}
              />
              <div className="min-w-0">
                <p className="text-xs font-medium text-cyan-200 truncate">
                  {voicePlaybackState === 'speaking'
                    ? 'GOD Neural Voice speaking…'
                    : 'Synthesizing GOD Neural Voice…'}
                </p>
                <p className="text-[11px] text-slate-400 truncate">
                  Gemini Neural TTS ({DEFAULT_GOD_VOICE})
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={stopInlineVoicePlayback}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-white/[0.08] hover:bg-white/[0.14] text-white shrink-0 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Stop</span>
            </button>
          </div>
        )}

        {voicePlaybackError && (
          <div
            role="alert"
            className="max-w-3xl mx-auto rounded-2xl px-3.5 py-2 bg-amber-950/35 border border-amber-500/30 flex items-center justify-between gap-3 text-xs text-amber-200"
          >
            <span className="truncate">{voicePlaybackError}</span>
            <button
              type="button"
              onClick={() => setVoicePlaybackError(null)}
              aria-label="Dismiss voice playback error"
              className="text-amber-300 hover:text-white shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {chatError && (
          <div
            role="alert"
            data-testid="chat-error-banner"
            className="max-w-3xl mx-auto rounded-2xl px-4 py-2.5 bg-red-950/35 border border-red-500/30 flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm text-red-200"
          >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <p className="leading-relaxed">{chatError}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {failedGeneration && !isStreamingChat && (
                <button
                  type="button"
                  data-testid="chat-retry-button"
                  onClick={() => void handleRetryFailedGeneration()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              )}
              <button
                type="button"
                onClick={failedGeneration ? clearFailedGeneration : clearChatError}
                className="text-xs text-red-300 hover:text-white whitespace-nowrap cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <UnifiedComposer
          ref={composerRef}
          value={input}
          onChange={setInput}
          attachment={attachment}
          onAttachmentChange={setAttachment}
          onSubmit={(opts) => void handleComposerSubmit(opts)}
          onStopStreaming={abortActiveStream}
          onOpenVoiceScreen={() => setActiveSection('voice')}
          onVoiceGestureUnlock={() => {
            ensurePlaybackAudioContext();
          }}
          getAuthToken={getAuthToken}
          isStreaming={isStreamingChat}
          emergencyStop={profile.emergencyStop}
        />
      </div>
    </div>
  );
};
