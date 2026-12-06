import React from 'react';
import type { VoicePresenceState } from '../shared/voiceLogic';

export interface VoiceWaveformProps {
  /** Normalized frequency bands (0..1) extracted directly from Web Audio AnalyserNode. */
  levels: number[];
  state: VoicePresenceState;
  /** Normalized RMS amplitude (0..1) for accessible meter reporting. */
  audioLevel: number;
  muted?: boolean;
  className?: string;
}

const DISPLAY_BAR_COUNT = 25;

/**
 * Symmetrical real-time audio waveform driven strictly by real Web Audio API
 * AnalyserNode frequency bands. Never uses Math.random() or simulated audio timers.
 */
export const VoiceWaveform: React.FC<VoiceWaveformProps> = ({
  levels,
  state,
  audioLevel,
  muted = false,
  className = '',
}) => {
  const isAudioLive = (state === 'listening' || state === 'speaking') && !muted;
  const centerIndex = Math.floor(DISPLAY_BAR_COUNT / 2);

  const barHeights = Array.from({ length: DISPLAY_BAR_COUNT }, (_, idx) => {
    const distanceFromCenter = Math.abs(idx - centerIndex);
    // Natural outer taper so center speech bands are tallest and edges feather cleanly
    const taper = Math.max(0.24, 1 - (distanceFromCenter / (centerIndex + 1)) * 0.72);

    if (!isAudioLive) {
      // Calm, flat deterministic resting baseline (3px-5px) when idle, thinking, muted, or error
      return Math.round(3 + taper * 2);
    }

    const bandIndex = Math.min(
      Math.max(0, levels.length - 1),
      Math.floor((distanceFromCenter / Math.max(1, centerIndex)) * Math.max(1, levels.length - 1))
    );
    const bandEnergy = levels.length > 0 ? Math.max(0, Math.min(1, levels[bandIndex] ?? 0)) : 0;
    const combinedEnergy = Math.max(bandEnergy, audioLevel * 0.65);
    return Math.round(4 + combinedEnergy * taper * 34);
  });

  const barColorClass =
    state === 'error'
      ? 'bg-rose-400/75'
      : state === 'thinking'
        ? 'bg-indigo-400/60'
        : muted
          ? 'bg-slate-600/70'
          : state === 'speaking'
            ? 'bg-cyan-300'
            : state === 'listening'
              ? 'bg-cyan-400'
              : 'bg-cyan-400/35';

  const percentLevel = Math.round(Math.max(0, Math.min(1, muted ? 0 : audioLevel)) * 100);

  return (
    <div
      data-testid="voice-waveform"
      data-state={state}
      role="meter"
      aria-label="Live voice audio waveform"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percentLevel}
      className={`flex items-center justify-center gap-[5px] h-10 px-3 select-none ${className}`}
    >
      {barHeights.map((heightPx, idx) => (
        <span
          key={idx}
          aria-hidden="true"
          className={`w-[3px] rounded-full transition-[height,background-color] duration-75 ease-out ${barColorClass}`}
          style={{ height: `${heightPx}px` }}
        />
      ))}
    </div>
  );
};
