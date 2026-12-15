import React, { useId, useState } from 'react';

export interface NeuralCoreTelemetry {
  modeLabel?: string;
  shieldLabel?: string;
  signalLabel?: string;
}

interface NeuralCoreOrbProps {
  emergencyStop: boolean;
  isStreaming?: boolean;
  size?: 'sm' | 'md' | 'lg';
  telemetry?: NeuralCoreTelemetry;
}

export const NeuralCoreOrb: React.FC<NeuralCoreOrbProps> = ({
  emergencyStop,
  isStreaming = false,
  size = 'md',
  telemetry,
}) => {
  const [isHovered, setIsHovered] = useState(false);
  const [isActive, setIsActive] = useState(false);
  const gradientId = useId();

  const dims =
    size === 'lg' ? 'w-44 h-44' : size === 'sm' ? 'w-11 h-11' : 'w-32 h-32';

  const primaryStroke = emergencyStop
    ? '#ef4444'
    : isStreaming || isActive
      ? '#60a5fa'
      : '#3b82f6';
  const accentStroke = emergencyStop ? '#991b1b' : '#dc2626';

  const modeLabel =
    telemetry?.modeLabel ??
    (emergencyStop ? 'LOCKDOWN' : isStreaming ? 'STREAMING' : 'STANDBY');
  const shieldLabel =
    telemetry?.shieldLabel ?? (emergencyStop ? 'HALTED' : 'SHIELD ACTIVE');
  const signalLabel =
    telemetry?.signalLabel ??
    (emergencyStop ? '0% EGRESS' : isStreaming ? 'HIGH SYNC' : 'NOMINAL');

  const showPopover = isHovered && size !== 'sm';
  const statusSummary = `GOD-X Neural Core — ${modeLabel}, ${shieldLabel}, ${signalLabel}`;
  const isEnergized = isHovered || isActive || isStreaming;

  return (
    <div
      className={`group relative ${dims} flex items-center justify-center select-none shrink-0 rounded-full outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400/70`}
      role={size === 'sm' ? undefined : 'status'}
      aria-label={size === 'sm' ? undefined : statusSummary}
      aria-hidden={size === 'sm' ? true : undefined}
      tabIndex={size === 'sm' ? undefined : 0}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => {
        setIsHovered(false);
        setIsActive(false);
      }}
      onFocus={() => setIsHovered(true)}
      onBlur={() => {
        setIsHovered(false);
        setIsActive(false);
      }}
      onPointerDown={() => setIsActive(true)}
      onPointerUp={() => setIsActive(false)}
      onPointerCancel={() => setIsActive(false)}
    >
      {/* Ambient outer bloom with butter-smooth GPU-composited pulse & hover/active transitions */}
      <div
        className={`absolute inset-1 rounded-full blur-2xl transition-[background-color,transform,opacity] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          isActive || isStreaming ? 'neural-glow-pulse-active' : 'neural-glow-pulse'
        } ${
          emergencyStop
            ? isActive
              ? 'bg-red-500/50 scale-115 opacity-100'
              : isHovered
                ? 'bg-red-600/42 scale-110 opacity-100'
                : 'bg-red-600/25 scale-100 opacity-90'
            : isActive
              ? 'bg-sky-400/48 scale-115 opacity-100'
              : isStreaming
                ? isHovered
                  ? 'bg-blue-400/42 scale-110 opacity-100'
                  : 'bg-blue-500/34 scale-105 opacity-95'
                : isHovered
                  ? 'bg-blue-400/36 scale-110 opacity-100'
                  : 'bg-blue-600/20 scale-100 opacity-75'
        }`}
      />

      {/* Secondary tight core halo for layered luminance breathing */}
      <div
        className={`absolute inset-5 rounded-full blur-lg transition-[background-color,transform,opacity] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          isEnergized ? 'neural-core-breathe' : ''
        } ${
          emergencyStop
            ? isActive
              ? 'bg-red-400/42 scale-110 opacity-100'
              : isHovered
                ? 'bg-red-500/32 scale-105 opacity-95'
                : 'bg-red-500/15 scale-100 opacity-75'
            : isActive
              ? 'bg-cyan-300/40 scale-110 opacity-100'
              : isStreaming
                ? 'bg-sky-400/32 scale-105 opacity-95'
                : isHovered
                  ? 'bg-blue-400/28 scale-105 opacity-95'
                  : 'bg-blue-500/10 scale-100 opacity-60'
        }`}
      />

      <svg
        viewBox="0 0 200 200"
        className={`w-full h-full relative z-10 overflow-visible transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          isActive ? 'scale-[0.985]' : isHovered ? 'scale-[1.035]' : 'scale-100'
        }`}
      >
        <defs>
          <radialGradient id={gradientId} cx="50%" cy="50%" r="50%">
            <stop
              offset="0%"
              stopColor={emergencyStop ? '#fca5a5' : isEnergized ? '#dbeafe' : '#93c5fd'}
              stopOpacity={isEnergized ? '1' : '0.95'}
            />
            <stop
              offset="45%"
              stopColor={primaryStroke}
              stopOpacity={isHovered || isStreaming ? '0.6' : '0.45'}
            />
            <stop offset="100%" stopColor="#090b10" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Outer calibration ring */}
        <circle
          cx="100"
          cy="100"
          r="90"
          fill="none"
          stroke={isHovered ? 'rgba(147,197,253,0.24)' : 'rgba(255,255,255,0.08)'}
          strokeWidth={isHovered ? '1.35' : '1'}
          className="transition-all duration-500 ease-out"
        />

        {/* Clockwise primary neural ring */}
        <g className={emergencyStop ? '' : 'neural-orbit-cw'}>
          <circle
            cx="100"
            cy="100"
            r="76"
            fill="none"
            stroke={primaryStroke}
            strokeWidth={isHovered ? '1.9' : '1.5'}
            strokeDasharray="68 28 18 28"
            strokeLinecap="round"
            opacity={isHovered ? '0.96' : '0.85'}
            className="transition-all duration-500 ease-out"
          />
          <circle cx="176" cy="100" r={isHovered ? '3.6' : '3'} fill={primaryStroke} />
          <circle cx="24" cy="100" r={isHovered ? '3' : '2.5'} fill={accentStroke} />
        </g>

        {/* Counter-clockwise crimson/sapphire dual ring */}
        <g className={emergencyStop ? '' : 'neural-orbit-ccw'}>
          <circle
            cx="100"
            cy="100"
            r="56"
            fill="none"
            stroke={accentStroke}
            strokeWidth={isHovered ? '1.5' : '1.25'}
            strokeDasharray="36 44"
            strokeLinecap="round"
            opacity={isHovered ? '0.9' : '0.75'}
            className="transition-all duration-500 ease-out"
          />
          <polygon
            points="100,34 104,42 96,42"
            fill={primaryStroke}
            opacity={isHovered ? '0.98' : '0.85'}
          />
        </g>

        {/* Inner geometric lattice */}
        <circle
          cx="100"
          cy="100"
          r="38"
          fill={`url(#${gradientId})`}
          stroke={isHovered ? 'rgba(191,219,254,0.32)' : 'rgba(255,255,255,0.14)'}
          strokeWidth="1"
          className="transition-all duration-500 ease-out"
        />
        <circle
          cx="100"
          cy="100"
          r={isHovered || isStreaming ? '13.5' : '12'}
          fill={emergencyStop ? '#ef4444' : isStreaming ? '#60a5fa' : '#3b82f6'}
          opacity={isHovered ? '0.98' : '0.9'}
          className="transition-all duration-500 ease-out"
        />
        <circle cx="100" cy="100" r="4.5" fill="#f8fafc" />
      </svg>

      {/* Interactive hover/focus telemetry overlay positioned above the orb so it never obscures labels below */}
      {size !== 'sm' && (
        <div
          data-testid="neural-core-telemetry"
          className={`pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 z-30 flex items-center gap-3 whitespace-nowrap rounded-lg border border-white/12 bg-[#0b0f18]/95 px-3 py-1.5 shadow-xl backdrop-blur-md transition-all duration-300 ease-out ${
            showPopover
              ? 'opacity-100 translate-y-0'
              : 'opacity-0 translate-y-1.5'
          }`}
        >
          <div className="flex flex-col leading-tight">
            <span className="text-[9px] font-mono tracking-wider text-slate-400">STATE</span>
            <span
              className={`text-[10px] font-mono font-semibold ${
                emergencyStop
                  ? 'text-red-400'
                  : isStreaming
                    ? 'text-sky-300'
                    : 'text-blue-300'
              }`}
            >
              {modeLabel}
            </span>
          </div>
          <span className="h-5 w-px bg-white/10" aria-hidden="true" />
          <div className="flex flex-col leading-tight">
            <span className="text-[9px] font-mono tracking-wider text-slate-400">ENVELOPE</span>
            <span className="text-[10px] font-mono text-slate-200">{shieldLabel}</span>
          </div>
          <span className="h-5 w-px bg-white/10" aria-hidden="true" />
          <div className="flex flex-col leading-tight">
            <span className="text-[9px] font-mono tracking-wider text-slate-400">SIGNAL</span>
            <span className="text-[10px] font-mono text-slate-200">{signalLabel}</span>
          </div>
        </div>
      )}
    </div>
  );
};
