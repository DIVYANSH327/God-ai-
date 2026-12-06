import React from 'react';
import {
  MessageSquare,
  Mic,
  MicOff,
  PhoneOff,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  GEMINI_VOICE_OPTIONS,
  type GeminiVoiceName,
  type VoiceLanguageMode,
  type VoicePresenceState,
} from '../shared/voiceLogic';
import type { VoiceConnectionBadge } from '../shared/VoiceProviderAdapter';

export interface VoiceControlBarProps {
  voiceState: VoicePresenceState;
  sessionActive: boolean;
  isMicMuted: boolean;
  outputVolume: number; // 0..1
  outputMuted: boolean;
  selectedVoice: GeminiVoiceName;
  languageMode: VoiceLanguageMode;
  showTranscript: boolean;
  connectionBadge: VoiceConnectionBadge;
  disabled: boolean;
  onPrimaryMicAction: () => void;
  onToggleMicMute: () => void;
  onInterruptAI: () => void;
  onEndSession: () => void;
  onToggleTranscript: () => void;
  onVolumeChange: (volume: number) => void;
  onToggleOutputMute: () => void;
  onVoiceChange: (voice: GeminiVoiceName) => void;
  onLanguageChange: (language: VoiceLanguageMode) => void;
}

export const VoiceControlBar: React.FC<VoiceControlBarProps> = ({
  voiceState,
  sessionActive,
  isMicMuted,
  outputVolume,
  outputMuted,
  selectedVoice,
  languageMode,
  showTranscript,
  connectionBadge,
  disabled,
  onPrimaryMicAction,
  onToggleMicMute,
  onInterruptAI,
  onEndSession,
  onToggleTranscript,
  onVolumeChange,
  onToggleOutputMute,
  onVoiceChange,
  onLanguageChange,
}) => {
  const isListening = voiceState === 'listening';
  const isSpeaking = voiceState === 'speaking';
  const isThinking = voiceState === 'thinking';
  const canInterrupt = isSpeaking || isThinking;

  const primaryLabel = isListening
    ? 'Stop listening'
    : isSpeaking
      ? 'Interrupt and speak'
      : 'Start talking';

  const statusDotClass =
    connectionBadge.tone === 'active'
      ? 'bg-cyan-400'
      : connectionBadge.tone === 'ready'
        ? 'bg-emerald-400'
        : connectionBadge.tone === 'warning'
          ? 'bg-amber-400'
          : 'bg-rose-400';

  const statusTextClass =
    connectionBadge.tone === 'error'
      ? 'text-rose-300'
      : connectionBadge.tone === 'warning'
        ? 'text-amber-300'
        : connectionBadge.tone === 'active'
          ? 'text-cyan-200'
          : 'text-slate-300';

  return (
    <div className="w-full max-w-xl mx-auto flex flex-col items-center gap-4">
      {/* Primary Thumb-First Action Dock */}
      <div className="flex items-center justify-center gap-4 sm:gap-5">
        {/* Transcript Toggle */}
        <button
          type="button"
          onClick={onToggleTranscript}
          aria-label={showTranscript ? 'Hide transcript panel' : 'Show transcript panel'}
          aria-pressed={showTranscript}
          title={showTranscript ? 'Hide transcript' : 'Show transcript'}
          className={`w-12 h-12 rounded-full flex items-center justify-center border transition-colors cursor-pointer shrink-0 ${
            showTranscript
              ? 'bg-cyan-400/12 border-cyan-400/40 text-cyan-200'
              : 'bg-[#0e1420] border-white/[0.1] text-slate-300 hover:text-white hover:border-white/[0.2]'
          }`}
        >
          <MessageSquare className="w-5 h-5" />
        </button>

        {/* Microphone Mute Toggle */}
        <button
          type="button"
          onClick={onToggleMicMute}
          disabled={!isListening}
          aria-label={isMicMuted ? 'Unmute microphone' : 'Mute microphone'}
          aria-pressed={isMicMuted}
          title={
            !isListening
              ? 'Microphone mute is available while listening'
              : isMicMuted
                ? 'Unmute microphone'
                : 'Mute microphone'
          }
          className={`w-12 h-12 rounded-full flex items-center justify-center border transition-colors shrink-0 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer ${
            isMicMuted && isListening
              ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
              : 'bg-[#0e1420] border-white/[0.1] text-slate-300 hover:text-white hover:border-white/[0.2]'
          }`}
        >
          {isMicMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </button>

        {/* Central Prominent Microphone Control (>= 64px iPhone thumb target) */}
        <button
          type="button"
          data-testid="voice-primary-mic-btn"
          onClick={onPrimaryMicAction}
          disabled={disabled || isThinking}
          aria-label={primaryLabel}
          className={`relative w-16 h-16 sm:w-[70px] sm:h-[70px] rounded-full flex items-center justify-center transition-all duration-200 shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#06090f] ${
            isListening
              ? 'bg-cyan-400 text-[#041017] ring-4 ring-cyan-400/25 hover:bg-cyan-300'
              : isSpeaking
                ? 'bg-[#0d1826] text-cyan-200 border-2 border-cyan-400 hover:bg-cyan-400/15'
                : 'bg-[#0b1522] text-cyan-300 border-2 border-cyan-400/80 hover:bg-cyan-400/15 hover:border-cyan-300 shadow-[0_0_28px_rgba(34,211,238,0.2)]'
          }`}
        >
          {isListening ? (
            <Square className="w-6 h-6 fill-current" />
          ) : (
            <Mic className="w-7 h-7" />
          )}
        </button>

        {/* Interrupt AI Button */}
        <button
          type="button"
          onClick={onInterruptAI}
          disabled={!canInterrupt}
          aria-label="Interrupt AI response"
          title="Interrupt GOD-X"
          className={`w-12 h-12 rounded-full flex items-center justify-center border transition-colors shrink-0 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer ${
            canInterrupt
              ? 'bg-amber-500/15 border-amber-400/50 text-amber-200 hover:bg-amber-500/25'
              : 'bg-[#0e1420] border-white/[0.1] text-slate-400'
          }`}
        >
          <Square className="w-4 h-4 fill-current" />
        </button>

        {/* End Conversation Button */}
        <button
          type="button"
          onClick={onEndSession}
          disabled={!sessionActive && !isListening && !canInterrupt}
          aria-label="End voice conversation"
          title="End conversation"
          className="w-12 h-12 rounded-full flex items-center justify-center border bg-[#0e1420] border-white/[0.1] text-slate-300 hover:text-rose-200 hover:border-rose-400/40 hover:bg-rose-500/10 transition-colors shrink-0 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
        >
          <PhoneOff className="w-5 h-5" />
        </button>
      </div>

      {/* Primary Action Hint */}
      <div className="text-xs text-slate-400 text-center">
        {isListening
          ? 'Tap the cyan button to finish speaking'
          : isSpeaking
            ? 'Tap the microphone or Interrupt to speak immediately'
            : isThinking
              ? 'GOD-X is processing · Tap Interrupt to cancel'
              : 'Tap the microphone to start talking with GOD-X'}
      </div>

      {/* Voice Preset, Language & Volume Controls */}
      <div className="w-full rounded-2xl bg-[#0b101b]/90 border border-white/[0.08] px-3.5 py-3 grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
        <div className="sm:col-span-5 flex items-center gap-2 min-w-0">
          <label
            htmlFor="god-voice-select"
            className="text-[11px] font-medium text-slate-400 shrink-0"
          >
            Voice
          </label>
          <select
            id="god-voice-select"
            value={selectedVoice}
            onChange={(e) => onVoiceChange(e.target.value as GeminiVoiceName)}
            aria-label="Select GOD Voice preset"
            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-[#06090f] border border-white/[0.1] rounded-lg text-slate-100 focus:outline-none focus:border-cyan-400/60"
          >
            {GEMINI_VOICE_OPTIONS.map((voice) => {
              const shortTag =
                voice.id === 'Fenrir'
                  ? 'Deep Male'
                  : voice.id === 'Charon'
                    ? 'Analytical'
                    : voice.id === 'Kore'
                      ? 'Clear'
                      : voice.id === 'Zephyr'
                        ? 'Warm'
                        : 'Expressive';
              return (
                <option key={voice.id} value={voice.id}>
                  {voice.id} · {shortTag}
                </option>
              );
            })}
          </select>
        </div>

        <div className="sm:col-span-3 flex items-center gap-2 min-w-0">
          <label
            htmlFor="god-voice-language"
            className="text-[11px] font-medium text-slate-400 shrink-0"
          >
            Lang
          </label>
          <select
            id="god-voice-language"
            value={languageMode}
            onChange={(e) => onLanguageChange(e.target.value as VoiceLanguageMode)}
            aria-label="Select voice language"
            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-[#06090f] border border-white/[0.1] rounded-lg text-slate-100 focus:outline-none focus:border-cyan-400/60"
          >
            <option value="auto">Auto</option>
            <option value="en-US">English</option>
            <option value="hi-IN">Hindi</option>
          </select>
        </div>

        <div className="sm:col-span-4 flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onToggleOutputMute}
            aria-label={outputMuted ? 'Unmute GOD Voice output' : 'Mute GOD Voice output'}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/[0.06] transition-colors shrink-0 cursor-pointer"
          >
            {outputMuted || outputVolume === 0 ? (
              <VolumeX className="w-4 h-4 text-slate-500" />
            ) : (
              <Volume2 className="w-4 h-4 text-cyan-300" />
            )}
          </button>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={outputMuted ? 0 : Math.round(outputVolume * 100)}
            onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
            aria-label="GOD Voice output volume"
            className="flex-1 min-w-0 accent-cyan-400 cursor-pointer"
          />
          <span className="text-[11px] font-mono text-slate-400 tabular-nums w-8 text-right shrink-0">
            {outputMuted ? '0%' : `${Math.round(outputVolume * 100)}%`}
          </span>
        </div>
      </div>

      {/* Honest Connection & Provider Status */}
      <div
        data-testid="voice-connection-status"
        className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-xs text-center"
      >
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span className={`w-1.5 h-1.5 rounded-full ${statusDotClass}`} aria-hidden="true" />
          <span className={statusTextClass}>{connectionBadge.label}</span>
        </span>
        <span aria-hidden="true" className="text-slate-600">
          ·
        </span>
        <span className="text-slate-400">{connectionBadge.detail}</span>
      </div>
    </div>
  );
};
