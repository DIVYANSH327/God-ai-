import React, { useEffect, useRef, useState } from 'react';
import type { VoicePresenceState } from '../shared/voiceLogic';
import { computeOrbParticleBudget } from '../shared/VoiceProviderAdapter';

export interface GODParticleOrbProps {
  state: VoicePresenceState;
  /** Real normalized audio amplitude (0..1) from Web Audio AnalyserNode. */
  audioLevel?: number;
  /** Compact layout mode for mobile or secondary placements. */
  compact?: boolean;
  /** Explicit pixel diameter; when omitted, scales responsively with viewport. */
  size?: number;
  className?: string;
}

interface SphereParticle {
  bx: number;
  by: number;
  bz: number;
  phase: number;
  size: number;
  layer: 'shell' | 'core' | 'trail';
  hueMix: number;
  orbitTilt: number;
  orbitSpeed: number;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface StatePalette {
  cyan: RGB;
  violet: RGB;
  highlight: RGB;
  aura: RGB;
}

const STATE_PALETTES: Record<VoicePresenceState, StatePalette> = {
  idle: {
    cyan: { r: 34, g: 211, b: 238 },
    violet: { r: 129, g: 140, b: 248 },
    highlight: { r: 186, g: 243, b: 255 },
    aura: { r: 14, g: 165, b: 233 },
  },
  listening: {
    cyan: { r: 34, g: 211, b: 238 },
    violet: { r: 99, g: 102, b: 241 },
    highlight: { r: 224, g: 249, b: 255 },
    aura: { r: 6, g: 182, b: 212 },
  },
  thinking: {
    cyan: { r: 56, g: 189, b: 248 },
    violet: { r: 167, g: 139, b: 250 },
    highlight: { r: 221, g: 214, b: 254 },
    aura: { r: 129, g: 140, b: 248 },
  },
  speaking: {
    cyan: { r: 45, g: 226, b: 245 },
    violet: { r: 139, g: 92, b: 246 },
    highlight: { r: 240, g: 253, b: 255 },
    aura: { r: 34, g: 211, b: 238 },
  },
  error: {
    cyan: { r: 248, g: 113, b: 113 },
    violet: { r: 225, g: 29, b: 72 },
    highlight: { r: 254, g: 202, b: 202 },
    aura: { r: 220, g: 38, b: 38 },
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

function buildOrbParticles(
  shellCount: number,
  coreCount: number,
  trailCount: number
): SphereParticle[] {
  const particles: SphereParticle[] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (let i = 0; i < shellCount; i += 1) {
    const y = 1 - (i / Math.max(1, shellCount - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    particles.push({
      bx: Math.cos(theta) * radiusAtY,
      by: y,
      bz: Math.sin(theta) * radiusAtY,
      phase: (i * 0.41) % (Math.PI * 2),
      size: 0.95 + (i % 4) * 0.34,
      layer: 'shell',
      hueMix: (i % 19) / 19,
      orbitTilt: 0,
      orbitSpeed: 1,
    });
  }

  for (let i = 0; i < coreCount; i += 1) {
    const y = 1 - (i / Math.max(1, coreCount - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i * 1.618;
    const r = 0.62 + (i % 5) * 0.045;
    particles.push({
      bx: Math.cos(theta) * radiusAtY * r,
      by: y * r,
      bz: Math.sin(theta) * radiusAtY * r,
      phase: (i * 0.73) % (Math.PI * 2),
      size: 0.85 + (i % 3) * 0.28,
      layer: 'core',
      hueMix: ((i + 5) % 13) / 13,
      orbitTilt: 0,
      orbitSpeed: 1,
    });
  }

  const orbitalTilts = [-0.58, 0.44, 1.02];
  for (let i = 0; i < trailCount; i += 1) {
    const ringIndex = i % orbitalTilts.length;
    const angle = (i / Math.max(1, trailCount)) * Math.PI * 2;
    const tilt = orbitalTilts[ringIndex];
    const r = 1.08 + (ringIndex * 0.055) + ((i % 3) - 1) * 0.025;
    particles.push({
      bx: Math.cos(angle) * r,
      by: Math.sin(angle) * Math.sin(tilt) * r,
      bz: Math.sin(angle) * Math.cos(tilt) * r,
      phase: angle,
      size: 0.9 + (i % 3) * 0.3,
      layer: 'trail',
      hueMix: ringIndex === 1 ? 0.82 : 0.2,
      orbitTilt: tilt,
      orbitSpeed: ringIndex === 0 ? 0.85 : ringIndex === 1 ? -0.68 : 0.52,
    });
  }

  return particles;
}

const STATE_ARIA_DESCRIPTIONS: Record<VoicePresenceState, string> = {
  idle: 'GOD-X 3D particle sphere idling calmly',
  listening: 'GOD-X 3D particle sphere listening and reacting to live microphone input',
  thinking: 'GOD-X 3D particle sphere rotating while processing your request',
  speaking: 'GOD-X 3D particle sphere reacting to GOD Voice audio output',
  error: 'GOD-X 3D particle sphere indicating a voice attention error',
};

export const GODParticleOrb: React.FC<GODParticleOrbProps> = ({
  state,
  audioLevel = 0,
  compact = false,
  size,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<VoicePresenceState>(state);
  const audioLevelRef = useRef<number>(audioLevel);

  stateRef.current = state;
  audioLevelRef.current = Math.max(0, Math.min(1, Number.isFinite(audioLevel) ? audioLevel : 0));

  const [responsiveSize, setResponsiveSize] = useState<number>(() => {
    if (typeof size === 'number') return size;
    if (typeof window === 'undefined') return compact ? 220 : 320;
    const vw = window.innerWidth;
    if (compact) return vw < 420 ? 196 : 232;
    if (vw < 420) return 244;
    if (vw < 768) return 284;
    return 332;
  });

  useEffect(() => {
    if (typeof size === 'number') {
      setResponsiveSize(size);
      return;
    }
    const updateSize = () => {
      const vw = window.innerWidth;
      if (compact) {
        setResponsiveSize(vw < 420 ? 196 : 232);
      } else if (vw < 420) {
        setResponsiveSize(244);
      } else if (vw < 768) {
        setResponsiveSize(284);
      } else {
        setResponsiveSize(332);
      }
    };
    updateSize();
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [compact, size]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const budget = computeOrbParticleBudget({
      compact,
      viewportWidth,
      reducedMotion,
    });

    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    canvas.width = Math.round(responsiveSize * dpr);
    canvas.height = Math.round(responsiveSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const particles = buildOrbParticles(
      budget.shellCount,
      budget.coreCount,
      budget.trailParticles
    );

    const projected: Array<{
      x: number;
      y: number;
      z: number;
      r: number;
      color: string;
      glow: boolean;
    }> = new Array(particles.length);

    let animId = 0;
    let isPaused = typeof document !== 'undefined' && document.hidden;
    let time = 0;
    let rotY = 0.35;
    let rotX = 0.24;
    let smoothLevel = 0;

    let currCyan: RGB = { ...STATE_PALETTES[stateRef.current].cyan };
    let currViolet: RGB = { ...STATE_PALETTES[stateRef.current].violet };
    let currHighlight: RGB = { ...STATE_PALETTES[stateRef.current].highlight };
    let currAura: RGB = { ...STATE_PALETTES[stateRef.current].aura };

    const drawOrbitalRibbon = (
      cx: number,
      cy: number,
      radius: number,
      tiltX: number,
      tiltZ: number,
      spin: number,
      color: RGB,
      alpha: number,
      lineWidth: number
    ) => {
      const segments = 56;
      const cosSpin = Math.cos(spin);
      const sinSpin = Math.sin(spin);
      const cosTX = Math.cos(tiltX);
      const sinTX = Math.sin(tiltX);
      const cosTZ = Math.cos(tiltZ);
      const sinTZ = Math.sin(tiltZ);

      ctx.save();
      ctx.beginPath();
      for (let s = 0; s <= segments; s += 1) {
        const theta = (s / segments) * Math.PI * 2;
        const ox = Math.cos(theta);
        const oz = Math.sin(theta);
        const oy = Math.sin(theta * 2 + spin * 1.35) * 0.09;

        const x1 = ox * cosSpin - oz * sinSpin;
        const z1 = ox * sinSpin + oz * cosSpin;
        const y2 = oy * cosTX - z1 * sinTX;
        const z2 = oy * sinTX + z1 * cosTX;
        const x3 = x1 * cosTZ - y2 * sinTZ;
        const y3 = x1 * sinTZ + y2 * cosTZ;

        const fov = 3.4;
        const persp = fov / (fov - z2 * 0.85);
        const px = cx + x3 * radius * persp;
        const py = cy + y3 * radius * persp;
        if (s === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      const rgb = `${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}`;
      // Soft outer luminous trail pass
      ctx.strokeStyle = `rgba(${rgb}, ${(alpha * 0.34).toFixed(3)})`;
      ctx.lineWidth = lineWidth * 3.4;
      ctx.stroke();
      // Crisp inner orbital filament
      ctx.strokeStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
      ctx.restore();
    };

    const drawFrame = (dtSec: number) => {
      const advanceTime = dtSec > 0;
      const mode = stateRef.current;
      const targetPalette = STATE_PALETTES[mode];
      const targetLevel = audioLevelRef.current;

      const levelLerp = advanceTime ? Math.min(1, dtSec * 10) : 1;
      const colorStep = advanceTime ? Math.min(1, dtSec * 3.8) : 1;
      smoothLevel = lerp(smoothLevel, targetLevel, levelLerp);
      currCyan = lerpRgb(currCyan, targetPalette.cyan, colorStep);
      currViolet = lerpRgb(currViolet, targetPalette.violet, colorStep);
      currHighlight = lerpRgb(currHighlight, targetPalette.highlight, colorStep);
      currAura = lerpRgb(currAura, targetPalette.aura, colorStep);

      if (advanceTime) {
        const speed =
          mode === 'thinking'
            ? 2.15
            : mode === 'speaking'
              ? 1.15 + smoothLevel * 1.35
              : mode === 'listening'
                ? 0.9 + smoothLevel * 1.05
                : mode === 'error'
                  ? 0.32
                  : 0.46;

        time += dtSec * speed;
        rotY += dtSec * 0.42 * speed;
        rotX =
          mode === 'thinking'
            ? 0.26 + Math.sin(time * 0.85) * 0.42
            : 0.22 + Math.sin(time * 0.36) * 0.12;
      }

      const cx = responsiveSize / 2;
      const cy = responsiveSize / 2;
      const baseRadius = responsiveSize * 0.345;

      const idleBreath = Math.sin(time * 1.35) * 0.022;
      const stateScale =
        mode === 'listening'
          ? 1 - smoothLevel * 0.04 + Math.sin(time * 2.4) * 0.014 + smoothLevel * 0.14
          : mode === 'speaking'
            ? 1 + smoothLevel * 0.16
            : mode === 'thinking'
              ? 1.03 + Math.sin(time * 2.6) * 0.04
              : mode === 'error'
                ? 0.96
                : 1 + idleBreath;

      const sphereRadius = baseRadius * stateScale;

      ctx.clearRect(0, 0, responsiveSize, responsiveSize);

      // Restrained atmospheric aura behind the 3D sphere
      const auraGrad = ctx.createRadialGradient(
        cx,
        cy,
        sphereRadius * 0.28,
        cx,
        cy,
        responsiveSize * 0.49
      );
      const auraAlpha =
        mode === 'error'
          ? 0.15
          : 0.14 + smoothLevel * 0.15 + (mode === 'thinking' ? 0.07 : 0);
      auraGrad.addColorStop(
        0,
        `rgba(${Math.round(currAura.r)}, ${Math.round(currAura.g)}, ${Math.round(currAura.b)}, ${auraAlpha.toFixed(3)})`
      );
      auraGrad.addColorStop(
        0.58,
        `rgba(${Math.round(currViolet.r)}, ${Math.round(currViolet.g)}, ${Math.round(currViolet.b)}, ${(auraAlpha * 0.34).toFixed(3)})`
      );
      auraGrad.addColorStop(1, 'rgba(6, 9, 15, 0)');
      ctx.fillStyle = auraGrad;
      ctx.fillRect(0, 0, responsiveSize, responsiveSize);

      // Sweeping 3D orbital light-trail ribbons
      const ribbonBaseAlpha =
        mode === 'thinking'
          ? 0.38
          : mode === 'speaking'
            ? 0.28 + smoothLevel * 0.34
            : mode === 'listening'
              ? 0.26 + smoothLevel * 0.28
              : mode === 'error'
                ? 0.22
                : 0.24;

      drawOrbitalRibbon(
        cx,
        cy,
        sphereRadius * 1.03,
        0.92,
        -0.46,
        time * 0.65,
        currCyan,
        ribbonBaseAlpha,
        1.25
      );
      drawOrbitalRibbon(
        cx,
        cy,
        sphereRadius * 1.07,
        -0.78,
        0.58,
        -time * 0.52 + 1.1,
        currViolet,
        ribbonBaseAlpha * 0.82,
        1.05
      );
      drawOrbitalRibbon(
        cx,
        cy,
        sphereRadius * 0.99,
        1.15,
        0.22,
        time * 0.44 + 2.3,
        currHighlight,
        ribbonBaseAlpha * 0.58,
        0.9
      );

      // Project 3D particle coordinates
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
          let displacement = 0;
          if (mode === 'listening') {
            displacement =
              Math.cos(p.bx * 4.2 - time * 3.8 + p.phase) * (0.015 + smoothLevel * 0.18);
          } else if (mode === 'speaking') {
            displacement =
              Math.sin(p.by * 5.0 + time * 4.6 + p.phase) * (0.018 + smoothLevel * 0.22);
          } else if (mode === 'thinking') {
            displacement = Math.sin(p.phase * 2.0 + time * 3.2) * 0.075;
          } else if (mode === 'idle') {
            displacement = Math.sin(p.phase + time * 1.1) * 0.018;
          }
          const radial = 1 + displacement;
          px *= radial;
          py *= radial;
          pz *= radial;
        } else if (p.layer === 'trail') {
          const spin = time * p.orbitSpeed * (mode === 'thinking' ? 1.85 : 1);
          const cs = Math.cos(spin);
          const ss = Math.sin(spin);
          const tx = px * cs - pz * ss;
          const tz = px * ss + pz * cs;
          px = tx;
          pz = tz;
        }

        const x1 = px * cosY - pz * sinY;
        const z1 = px * sinY + pz * cosY;
        const y2 = py * cosX - z1 * sinX;
        const z2 = py * sinX + z1 * cosX;

        const fov = 3.4;
        const persp = fov / (fov - z2 * 0.88);
        const sx = cx + x1 * sphereRadius * persp;
        const sy = cy + y2 * sphereRadius * persp;

        const depth = Math.max(0.16, Math.min(1, (z2 + 1.35) / 2.5));
        // Subtle Fresnel edge emphasis so the 3D sphere silhouette reads crisp and volumetric
        const radialScreenDist = Math.min(1, Math.hypot(x1, y2));
        const rimBoost = 0.8 + radialScreenDist * 0.35;

        const col =
          p.hueMix > 0.84
            ? currHighlight
            : p.hueMix > 0.64
              ? currViolet
              : currCyan;

        const layerOpacity = p.layer === 'trail' ? 0.6 : p.layer === 'core' ? 0.56 : 0.94;
        const alpha = Math.min(1, layerOpacity * depth * rimBoost * (0.86 + smoothLevel * 0.24));

        projected[i] = {
          x: sx,
          y: sy,
          z: z2,
          r: p.size * persp * (0.88 + smoothLevel * 0.28),
          color: `rgba(${Math.round(col.r)}, ${Math.round(col.g)}, ${Math.round(col.b)}, ${alpha.toFixed(3)})`,
          glow: p.hueMix > 0.86 && depth > 0.68,
        };
      }

      projected.sort((a, b) => a.z - b.z);

      for (let i = 0; i < projected.length; i += 1) {
        const pt = projected[i];
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
        ctx.fillStyle = pt.color;
        ctx.fill();

        if (pt.glow) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, pt.r * 2.2, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${Math.round(currCyan.r)}, ${Math.round(currCyan.g)}, ${Math.round(currCyan.b)}, 0.16)`;
          ctx.fill();
        }
      }

      // Subtle central dark scrim behind the GOD-X emblem for crisp legibility
      const centerScrim = ctx.createRadialGradient(
        cx,
        cy,
        sphereRadius * 0.08,
        cx,
        cy,
        sphereRadius * 0.6
      );
      centerScrim.addColorStop(0, 'rgba(6, 9, 15, 0.72)');
      centerScrim.addColorStop(0.65, 'rgba(6, 9, 15, 0.32)');
      centerScrim.addColorStop(1, 'rgba(6, 9, 15, 0)');
      ctx.fillStyle = centerScrim;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereRadius * 0.6, 0, Math.PI * 2);
      ctx.fill();
    };

    // Cap to steady ~30fps (33ms) so iPhone battery & software-rendered browsers stay cool and responsive
    let lastFrameTime = 0;
    const FRAME_INTERVAL_MS = 33;

    const tick = (now: number) => {
      if (isPaused) return;
      if (lastFrameTime === 0) {
        lastFrameTime = now;
        drawFrame(0.016);
      } else {
        const elapsed = now - lastFrameTime;
        if (elapsed >= FRAME_INTERVAL_MS) {
          const dtSec = Math.min(0.05, elapsed / 1000);
          lastFrameTime = now;
          drawFrame(dtSec);
        }
      }
      animId = window.requestAnimationFrame(tick);
    };

    const handleVisibilityChange = () => {
      isPaused = document.hidden;
      if (isPaused) {
        if (animId) {
          window.cancelAnimationFrame(animId);
          animId = 0;
        }
        lastFrameTime = 0;
      } else if (!reducedMotion && !animId) {
        animId = window.requestAnimationFrame(tick);
      }
    };

    if (reducedMotion) {
      drawFrame(0);
    } else if (!isPaused) {
      animId = window.requestAnimationFrame(tick);
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (animId) {
        window.cancelAnimationFrame(animId);
      }
    };
  }, [compact, responsiveSize]);

  const emblemAccentClass =
    state === 'error'
      ? 'text-rose-300'
      : state === 'thinking'
        ? 'text-indigo-200'
        : 'text-cyan-200';

  return (
    <div
      data-testid="god-particle-orb"
      data-state={state}
      role="img"
      aria-label={STATE_ARIA_DESCRIPTIONS[state]}
      className={`relative flex items-center justify-center select-none ${className}`}
      style={{ width: responsiveSize, height: responsiveSize }}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="block w-full h-full pointer-events-none"
      />

      {/* Crisp Central GOD-X Identity Symbol */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center"
      >
        <svg
          width={compact ? 18 : 22}
          height={compact ? 18 : 22}
          viewBox="0 0 24 24"
          fill="none"
          className={`mb-1.5 transition-colors duration-300 ${emblemAccentClass}`}
        >
          <polygon
            points="12,2.2 20.5,7.1 20.5,16.9 12,21.8 3.5,16.9 3.5,7.1"
            stroke="currentColor"
            strokeWidth="1.7"
            fill="rgba(34,211,238,0.08)"
          />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" />
        </svg>
        <span
          className={`font-semibold tracking-[0.22em] text-white leading-none ${
            compact ? 'text-base' : 'text-xl sm:text-2xl'
          }`}
        >
          GOD-X
        </span>
        <span
          className={`mt-1.5 font-mono uppercase tracking-[0.26em] text-slate-400 ${
            compact ? 'text-[9px]' : 'text-[10px]'
          }`}
        >
          VOICE CORE
        </span>
      </div>
    </div>
  );
};
