import React, { useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import {
  computeActiveElapsedMs,
  formatSessionDuration,
} from '../shared/sessionDuration';

interface SessionDurationTrackerProps {
  /** Resets the active timer when switching workspace accounts/sessions. */
  sessionKey: string;
}

export const SessionDurationTracker: React.FC<SessionDurationTrackerProps> = ({
  sessionKey,
}) => {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const accumulatedMsRef = useRef(0);
  const lastTickRef = useRef<number>(Date.now());

  useEffect(() => {
    accumulatedMsRef.current = 0;
    lastTickRef.current = Date.now();
    setElapsedSeconds(0);

    const flushActiveDelta = () => {
      const now = Date.now();
      const visible =
        typeof document === 'undefined'
          ? true
          : document.visibilityState === 'visible';
      const deltaMs = computeActiveElapsedMs(lastTickRef.current, now, visible);
      lastTickRef.current = now;
      if (deltaMs > 0) {
        accumulatedMsRef.current += deltaMs;
        const nextSeconds = Math.floor(accumulatedMsRef.current / 1000);
        setElapsedSeconds((prev) => (prev === nextSeconds ? prev : nextSeconds));
      }
    };

    const intervalId = window.setInterval(flushActiveDelta, 1000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        lastTickRef.current = Date.now();
      } else {
        flushActiveDelta();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [sessionKey]);

  const formatted = formatSessionDuration(elapsedSeconds);

  return (
    <div
      role="timer"
      aria-label={`Session Duration: ${formatted}`}
      title={`Active workspace session duration (${formatted})`}
      data-testid="session-duration-tracker"
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#121722] border border-white/[0.08] text-xs text-slate-300 whitespace-nowrap shrink-0 select-none"
    >
      <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
      <span className="hidden md:inline text-slate-400">Session Duration</span>
      <span
        data-testid="session-duration-value"
        className="font-mono tabular-nums font-medium text-slate-100"
      >
        {formatted}
      </span>
    </div>
  );
};
