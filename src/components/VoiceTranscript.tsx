import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Send, Trash2, Wrench } from 'lucide-react';
import type {
  GeminiVoiceName,
  VoicePresenceState,
  VoiceTranscriptTurn,
} from '../shared/voiceLogic';

export interface VoiceTranscriptProps {
  turns: VoiceTranscriptTurn[];
  interimTranscript: string;
  activeCaption: string;
  voiceState: VoicePresenceState;
  selectedVoice: GeminiVoiceName;
  textDraft: string;
  disabled: boolean;
  onTextDraftChange: (value: string) => void;
  onSubmitText: (text: string) => void;
  onClear: () => void;
}

const STARTER_PROMPTS = [
  'Check my Sentinel fleet status',
  'Inspect public DNS for cloudflare.com',
  'नमस्ते GOD-X, आज की स्थिति बताओ',
];

export const VoiceTranscript: React.FC<VoiceTranscriptProps> = ({
  turns,
  interimTranscript,
  activeCaption,
  voiceState,
  selectedVoice,
  textDraft,
  disabled,
  onTextDraftChange,
  onSubmitText,
  onClear,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, interimTranscript, activeCaption]);

  const handleCopy = async () => {
    if (turns.length === 0 || typeof navigator === 'undefined' || !navigator.clipboard) return;
    const text = turns
      .map((t) => `${t.role === 'assistant' ? 'GOD-X' : 'You'}: ${t.text}`)
      .join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard denial
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textDraft.trim();
    if (!trimmed || disabled) return;
    onTextDraftChange('');
    onSubmitText(trimmed);
  };

  return (
    <aside
      aria-label="Voice conversation transcript"
      className="flex flex-col rounded-2xl bg-[#0a0f18] border border-white/[0.08] overflow-hidden min-h-[380px] lg:h-[calc(100vh-9rem)] lg:max-h-[780px]"
    >
      {/* Transcript Header */}
      <div className="px-4 py-3.5 border-b border-white/[0.07] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-white truncate">Voice Transcript</h2>
          <p className="text-[11px] text-slate-400 truncate">
            GOD Voice ({selectedVoice}) · {turns.length}{' '}
            {turns.length === 1 ? 'message' : 'messages'}
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {turns.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label="Copy transcript"
                title="Copy transcript"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer"
              >
                {copied ? (
                  <Check className="w-4 h-4 text-emerald-400" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
              </button>
              <button
                type="button"
                onClick={onClear}
                aria-label="Clear transcript"
                title="Clear transcript"
                className="p-2 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-white/[0.06] transition-colors cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Live Speech Preview / Synchronized Caption */}
      {(voiceState === 'listening' && interimTranscript) ||
      (voiceState === 'speaking' && activeCaption) ? (
        <div className="px-4 py-2.5 border-b border-white/[0.06] bg-cyan-400/[0.05]">
          {voiceState === 'listening' && interimTranscript && (
            <p className="text-xs text-cyan-200 leading-relaxed">
              <span className="font-mono uppercase tracking-wider text-[10px] text-cyan-400 mr-2">
                Hearing
              </span>
              “{interimTranscript}”
            </p>
          )}
          {voiceState === 'speaking' && activeCaption && (
            <p aria-live="polite" className="text-xs text-slate-100 leading-relaxed">
              <span className="font-mono uppercase tracking-wider text-[10px] text-indigo-300 mr-2">
                Speaking
              </span>
              {activeCaption}
            </p>
          )}
        </div>
      ) : null}

      {/* Scrollable Turn History */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {turns.length === 0 ? (
          <div className="py-6 space-y-4">
            <p className="text-xs text-slate-400 leading-relaxed">
              Speak naturally in English or Hindi, or send a quick prompt below. Every response is
              synthesized through Gemini Neural Voice rather than browser text-to-speech.
            </p>
            <div className="space-y-2">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={disabled}
                  onClick={() => onSubmitText(prompt)}
                  className="w-full text-left px-3 py-2 text-xs text-slate-300 hover:text-white bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.07] rounded-xl transition-colors disabled:opacity-40 cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map((turn) => (
            <div key={turn.id} className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-mono text-slate-500">
                <span
                  className={
                    turn.role === 'assistant' ? 'text-cyan-300 font-medium' : 'text-slate-300'
                  }
                >
                  {turn.role === 'assistant' ? 'GOD-X' : 'You'} · {turn.language.toUpperCase()}
                </span>
                <span className="tabular-nums">
                  {new Date(turn.timestamp).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
              <p
                className={`text-sm leading-relaxed whitespace-pre-wrap ${
                  turn.role === 'assistant' ? 'text-slate-100' : 'text-slate-300'
                }`}
              >
                {turn.text}
              </p>
              {turn.toolsUsed && turn.toolsUsed.length > 0 && (
                <div className="pt-1 space-y-1">
                  {turn.toolsUsed.map((tool, idx) => (
                    <div
                      key={`${turn.id}-tool-${idx}`}
                      className="flex items-center gap-1.5 text-[11px] font-mono text-indigo-300/90"
                    >
                      <Wrench className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {tool.name}: {tool.summary}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Text Fallback Input */}
      <form
        onSubmit={handleSubmit}
        className="p-3 border-t border-white/[0.07] bg-[#070b12] flex items-center gap-2"
      >
        <input
          type="text"
          value={textDraft}
          onChange={(e) => onTextDraftChange(e.target.value)}
          disabled={disabled}
          placeholder="Type a message if mic is unavailable…"
          aria-label="Send a text prompt to GOD Voice"
          className="flex-1 min-w-0 min-h-[42px] px-3.5 py-2 text-sm bg-[#0d1320] border border-white/[0.09] rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/60"
        />
        <button
          type="submit"
          disabled={disabled || !textDraft.trim()}
          aria-label="Send prompt"
          className="w-10 h-10 rounded-xl bg-cyan-400 hover:bg-cyan-300 text-[#041017] flex items-center justify-center transition-colors shrink-0 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </aside>
  );
};
