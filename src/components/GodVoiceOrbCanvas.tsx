import React, { useEffect, useRef } from 'react';
import type { VoicePresenceState } from '../shared/voiceLogic';

interface GodVoiceOrbCanvasProps {
  state: VoicePresenceState;
  amplitude: number; // 0..1 normalized real mic or audio output level
  size?: number;
  className?: string;
}

interface SphereParticle {
  bx: number;
  by: number;
  bz: number;
  phase: number;
  size: number;
  layer: 'core' | 'shell' | 'halo';
  hueMix: number;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

const PALETTES: Record<VoicePresenceState, { primary: RGB; secondary: RGB; accent: RGB; glow: RGB }> = {
  idle: {
    primary: { r: 79, g: 140, b: 255 },
    secondary: { r: 129, g: 140, b: 248 },
    accent: { r: 245, g: 196, b: 81 },
    glow: { r: 59, g: 130, b: 246 },
  },
  listening: {
    primary: { r: 34, g: 211, b: 238 },
    secondary: { r: 59, g: 130, b: 246 },
    accent: { r: 125, g: 211, b: 252 },
    glow: { r: 14, g: 165, b: 233 },
  },
  thinking: {
    primary: { r: 168, g: 85, b: 247 },
    secondary: { r: 99, g: 102, b: 241 },
    accent: { r: 216, g: 180, b: 254 },
    glow: { r: 147, g: 51, b: 234 },
  },
  speaking: {
    primary: { r: 251, g: 191, b: 36 },
    secondary: { r: 56, g: 189, b: 248 },
    accent: { r: 253, g: 224, b: 71 },
    glow: { r: 245, g: 158, b: 11 },
  },
  error: {
    primary: { r: 248, g: 113, b: 113 },
    secondary: { r: 239, g: 68, b: 68 },
    accent: { r: 252, g: 165, b: 165 },
    glow: { r: 220, g: 38, b: 38 },
  },
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(curr: RGB, target: RGB, t: number): RGB {
  return {
    r: lerp(curr.r, target.r, t),
    g: lerp(curr.g, target.g, t),
    b: lerp(curr.b, target.b, t),
  };
}

function buildFibonacciParticles(): SphereParticle[] {
  const particles: SphereParticle[] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  // Primary luminous shell (440 particles)
  const shellCount = 440;
  for (let i = 0; i < shellCount; i += 1) {
    const y = 1 - (i / (shellCount - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    particles.push({
      bx: Math.cos(theta) * radiusAtY,
      by: y,
      bz: Math.sin(theta) * radiusAtY,
      phase: (i * 0.37) % (Math.PI * 2),
      size: 1.15 + (i % 4) * 0.36,
      layer: 'shell',
      hueMix: (i % 17) / 17,
    });
  }

  // Dense energy inner core (110 particles)
  const coreCount = 110;
  for (let i = 0; i < coreCount; i += 1) {
    const y = 1 - (i / (coreCount - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i * 1.618;
    const scale = 0.56 + (i % 5) * 0.04;
    particles.push({
      bx: Math.cos(theta) * radiusAtY * scale,
      by: y * scale,
      bz: Math.sin(theta) * radiusAtY * scale,
      phase: (i * 0.71) % (Math.PI * 2),
      size: 1.0 + (i % 3) * 0.3,
      layer: 'core',
      hueMix: ((i + 7) % 13) / 13,
    });
  }

  // Outer orbital halo particles (90 particles)
  const haloCount = 90;
  for (let i = 0; i < haloCount; i += 1) {
    const angle = (i / haloCount) * Math.PI * 2;
    const tilt = ((i % 3) - 1) * 0.52;
    const r = 1.24 + (i % 4) * 0.05;
    particles.push({
      bx: Math.cos(angle) * r,
      by: Math.sin(angle) * Math.sin(tilt) * r,
      bz: Math.sin(angle) * Math.cos(tilt) * r,
      phase: angle,
      size: 0.95 + (i % 3) * 0.28,
      layer: 'halo',
      hueMix: ((i + 3) % 11) / 11,
    });
  }

  return particles;
}

export const GodVoiceOrbCanvas: React.FC<GodVoiceOrbCanvasProps> = ({
  state,
  amplitude,
  size = 360,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<VoicePresenceState>(state);
  const ampRef = useRef<number>(amplitude);

  stateRef.current = state;
  ampRef.current = amplitude;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const particles = buildFibonacciParticles();

    let animId = 0;
    let time = 0;
    let smoothAmp = 0;
    let rotY = 0;
    let rotX = 0.22;

    let currentPrimary: RGB = { ...PALETTES[stateRef.current].primary };
    let currentSecondary: RGB = { ...PALETTES[stateRef.current].secondary };
    let currentAccent: RGB = { ...PALETTES[stateRef.current].accent };
    let currentGlow: RGB = { ...PALETTES[stateRef.current].glow };

    const projected: Array<{
      x: number;
      y: number;
      z: number;
      size: number;
      alpha: number;
      color: string;
    }> = new Array(particles.length);

    const renderFrame = () => {
      const mode = stateRef.current;
      const targetPalette = PALETTES[mode];
      const targetAmp = Math.max(0, Math.min(1, ampRef.current));

      smoothAmp = lerp(smoothAmp, targetAmp, 0.16);
      currentPrimary = lerpRgb(currentPrimary, targetPalette.primary, 0.06);
      currentSecondary = lerpRgb(currentSecondary, targetPalette.secondary, 0.06);
      currentAccent = lerpRgb(currentAccent, targetPalette.accent, 0.06);
      currentGlow = lerpRgb(currentGlow, targetPalette.glow, 0.06);

      const speedFactor = prefersReducedMotion
        ? 0.2
        : mode === 'thinking'
          ? 2.25
          : mode === 'speaking'
            ? 1.35 + smoothAmp * 1.4
            : mode === 'listening'
              ? 1.0 + smoothAmp * 1.1
              : 0.48;

      time += 0.016 * speedFactor;
      rotY += 0.0075 * speedFactor;
      rotX =
        mode === 'thinking'
          ? 0.25 + Math.sin(time * 0.7) * 0.42
          : 0.22 + Math.sin(time * 0.35) * 0.14;

      const cx = size / 2;
      const cy = size / 2;
      const baseRadius = size * 0.285;
      const breath = Math.sin(time * 1.6) * 0.03;
      const activeExpansion =
        mode === 'listening'
          ? smoothAmp * 0.18
          : mode === 'speaking'
            ? smoothAmp * 0.22
            : mode === 'thinking'
              ? 0.06 + Math.sin(time * 2.4) * 0.045
              : 0;
      const sphereRadius = baseRadius * (1 + breath + activeExpansion);

      ctx.clearRect(0, 0, size, size);

      // Deep ambient radial aura behind orb
      const outerGlow = ctx.createRadialGradient(
        cx,
        cy,
        sphereRadius * 0.1,
        cx,
        cy,
        size * 0.49
      );
      const glowAlpha = 0.22 + smoothAmp * 0.18 + (mode === 'thinking' ? 0.08 : 0);
      outerGlow.addColorStop(
        0,
        `rgba(${Math.round(currentGlow.r)}, ${Math.round(currentGlow.g)}, ${Math.round(currentGlow.b)}, ${glowAlpha.toFixed(3)})`
      );
      outerGlow.addColorStop(
        0.52,
        `rgba(${Math.round(currentSecondary.r)}, ${Math.round(currentSecondary.g)}, ${Math.round(currentSecondary.b)}, ${(glowAlpha * 0.35).toFixed(3)})`
      );
      outerGlow.addColorStop(1, 'rgba(4, 6, 13, 0)');
      ctx.fillStyle = outerGlow;
      ctx.fillRect(0, 0, size, size);

      // Subtle acoustic ring for listening & speaking states
      if (mode === 'listening' || mode === 'speaking') {
        ctx.save();
        ctx.beginPath();
        const ringSegments = 72;
        for (let s = 0; s <= ringSegments; s += 1) {
          const theta = (s / ringSegments) * Math.PI * 2;
          const wave =
            Math.sin(theta * 6 + time * 4) * (4 + smoothAmp * 16) +
            Math.cos(theta * 3 - time * 2.5) * (2 + smoothAmp * 8);
          const rr = sphereRadius * 1.28 + wave;
          const rx = cx + Math.cos(theta) * rr;
          const ry = cy + Math.sin(theta) * rr;
          if (s === 0) ctx.moveTo(rx, ry);
          else ctx.lineTo(rx, ry);
        }
        ctx.closePath();
        ctx.strokeStyle = `rgba(${Math.round(currentPrimary.r)}, ${Math.round(currentPrimary.g)}, ${Math.round(currentPrimary.b)}, ${(0.18 + smoothAmp * 0.42).toFixed(3)})`;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.restore();
      }

      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      for (let i = 0; i < particles.length; i += 1) {
        const p = particles[i];
        let px = p.bx;
        let py = p.by;
        let pz = p.bz;

        if (p.layer === 'shell') {
          const harmonic =
            mode === 'thinking'
              ? Math.sin(p.phase * 2 + time * 3.1) * 0.1
              : mode === 'speaking'
                ? Math.sin(p.by * 5 + time * 5.2 + p.phase) * (0.04 + smoothAmp * 0.24)
                : mode === 'listening'
                  ? Math.cos(p.bx * 4 - time * 4.5 + p.phase) * (0.03 + smoothAmp * 0.2)
                  : Math.sin(p.phase + time * 1.2) * 0.025;
          const radial = 1 + harmonic;
          px *= radial;
          py *= radial;
          pz *= radial;
        } else if (p.layer === 'halo') {
          const haloSpin = time * (mode === 'thinking' ? 1.8 : 0.75);
          const ch = Math.cos(haloSpin);
          const sh = Math.sin(haloSpin);
          const hx = px * ch - pz * sh;
          const hz = px * sh + pz * ch;
          px = hx;
          pz = hz;
        }

        // Rotate around Y then X
        const x1 = px * cosY - pz * sinY;
        const z1 = px * sinY + pz * cosY;
        const y2 = py * cosX - z1 * sinX;
        const z2 = py * sinX + z1 * cosX;

        const fov = 3.2;
        const perspective = fov / (fov - z2 * 0.9);
        const sx = cx + x1 * sphereRadius * perspective;
        const sy = cy + y2 * sphereRadius * perspective;

        const depthFactor = Math.max(0.15, Math.min(1, (z2 + 1.4) / 2.6));

        const baseCol =
          p.hueMix > 0.72
            ? currentAccent
            : p.hueMix > 0.36
              ? currentSecondary
              : currentPrimary;

        const alpha =
          (p.layer === 'halo' ? 0.42 : p.layer === 'core' ? 0.78 : 0.92) * depthFactor;

        projected[i] = {
          x: sx,
          y: sy,
          z: z2,
          size: p.size * perspective * (0.85 + smoothAmp * 0.38),
          alpha,
          color: `rgba(${Math.round(baseCol.r)}, ${Math.round(baseCol.g)}, ${Math.round(baseCol.b)}, ${alpha.toFixed(3)})`,
        };
      }

      // Painter's depth sort (back to front)
      projected.sort((a, b) => a.z - b.z);

      for (let i = 0; i < projected.length; i += 1) {
        const pt = projected[i];
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size, 0, Math.PI * 2);
        ctx.fillStyle = pt.color;
        ctx.fill();
      }

      // Inner luminous nucleus highlight
      const nucleus = ctx.createRadialGradient(cx, cy, 0, cx, cy, sphereRadius * 0.45);
      nucleus.addColorStop(
        0,
        `rgba(${Math.round(currentAccent.r)}, ${Math.round(currentAccent.g)}, ${Math.round(currentAccent.b)}, ${(0.24 + smoothAmp * 0.25).toFixed(3)})`
      );
      nucleus.addColorStop(1, 'rgba(4, 6, 13, 0)');
      ctx.fillStyle = nucleus;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereRadius * 0.45, 0, Math.PI * 2);
      ctx.fill();

      animId = window.requestAnimationFrame(renderFrame);
    };

    animId = window.requestAnimationFrame(renderFrame);
    return () => {
      window.cancelAnimationFrame(animId);
    };
  }, [size]);

  return (
    <div
      className={`relative flex items-center justify-center select-none ${className}`}
      style={{ width: size, height: size }}
    >
      <canvas
        ref={canvasRef}
        aria-label={`GOD Voice presence orb — currently ${state}`}
        className="block w-full h-full"
      />
    </div>
  );
};
