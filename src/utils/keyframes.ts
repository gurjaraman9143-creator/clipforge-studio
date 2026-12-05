import type {
  ClipKeyframe,
  CurvePoint,
  KeyframeEasing,
  KeyframeProperty,
  SpeedRampPoint,
  TimelineClip,
} from '../types/editor';

export function solveCubicBezier(t: number, x1: number, y1: number, x2: number, y2: number): number {
  const clampedT = Math.max(0, Math.min(1, t));
  if (clampedT === 0 || clampedT === 1) return clampedT;

  const sampleCurveX = (u: number) =>
    ((1 - 3 * x2 + 3 * x1) * u * u * u) + ((3 * x2 - 6 * x1) * u * u) + (3 * x1 * u);
  const sampleCurveY = (u: number) =>
    ((1 - 3 * y2 + 3 * y1) * u * u * u) + ((3 * y2 - 6 * y1) * u * u) + (3 * y1 * u);
  const sampleDerivativeX = (u: number) =>
    3 * (1 - 3 * x2 + 3 * x1) * u * u + 2 * (3 * x2 - 6 * x1) * u + 3 * x1;

  // Newton-Raphson with binary search fallback
  let u = clampedT;
  for (let i = 0; i < 6; i++) {
    const err = sampleCurveX(u) - clampedT;
    if (Math.abs(err) < 1e-5) break;
    const d = sampleDerivativeX(u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
  }

  if (u < 0 || u > 1 || Number.isNaN(u)) {
    let lo = 0;
    let hi = 1;
    u = clampedT;
    for (let i = 0; i < 12; i++) {
      const x = sampleCurveX(u);
      if (Math.abs(x - clampedT) < 1e-5) break;
      if (clampedT > x) lo = u;
      else hi = u;
      u = (lo + hi) * 0.5;
    }
  }

  return sampleCurveY(Math.max(0, Math.min(1, u)));
}

export function applyEasing(
  t: number,
  easing: KeyframeEasing,
  bezier?: [number, number, number, number]
): number {
  const p = Math.max(0, Math.min(1, t));
  switch (easing) {
    case 'linear':
      return p;
    case 'ease-in':
      return p * p * p;
    case 'ease-out':
      return 1 - Math.pow(1 - p, 3);
    case 'ease-in-out':
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    case 'bezier': {
      const [x1, y1, x2, y2] = bezier ?? [0.42, 0, 0.58, 1];
      return solveCubicBezier(p, x1, y1, x2, y2);
    }
    default:
      return p;
  }
}

export function evaluateKeyframeProperty(
  keyframes: ClipKeyframe[] | undefined,
  property: KeyframeProperty,
  localTime: number,
  fallbackValue: number
): number {
  if (!keyframes || keyframes.length === 0) return fallbackValue;
  const list = keyframes
    .filter((k) => k.property === property)
    .sort((a, b) => a.time - b.time);

  if (list.length === 0) return fallbackValue;
  if (localTime <= list[0].time) return list[0].value;
  if (localTime >= list[list.length - 1].time) return list[list.length - 1].value;

  for (let i = 0; i < list.length - 1; i++) {
    const a = list[i];
    const b = list[i + 1];
    if (localTime >= a.time && localTime <= b.time) {
      const span = Math.max(0.0001, b.time - a.time);
      const rawT = (localTime - a.time) / span;
      const easedT = applyEasing(rawT, a.easing, a.bezier);
      return a.value + (b.value - a.value) * easedT;
    }
  }

  return fallbackValue;
}

/**
 * Computes source media timestamp at clip-local time, supporting speed ramping and reverse playback.
 */
export function evaluateClipSourceTime(clip: TimelineClip, localTime: number): number {
  const clampedLocal = Math.max(0, Math.min(clip.duration, localTime));
  const ramp = clip.speedRamp;

  let mediaOffset = 0;
  if (ramp && ramp.length >= 2) {
    const sorted = [...ramp].sort((a, b) => a.progress - b.progress);
    const steps = 24;
    const targetProgress = clip.duration > 0 ? clampedLocal / clip.duration : 0;
    const dt = clampedLocal / steps;
    for (let i = 0; i < steps; i++) {
      const p = ((i + 0.5) / steps) * targetProgress;
      mediaOffset += interpolateSpeedRamp(sorted, p) * dt;
    }
  } else {
    mediaOffset = clampedLocal * (clip.speed || 1);
  }

  if (clip.reversed) {
    const clipSourceSpan = clip.duration * (clip.speed || 1);
    const endPos = Math.min(clip.sourceDuration, clip.trimStart + clipSourceSpan);
    return Math.max(0, endPos - mediaOffset);
  }

  return Math.max(0, Math.min(clip.sourceDuration, clip.trimStart + mediaOffset));
}

function interpolateSpeedRamp(sorted: SpeedRampPoint[], progress: number): number {
  if (progress <= sorted[0].progress) return sorted[0].speed;
  if (progress >= sorted[sorted.length - 1].progress) return sorted[sorted.length - 1].speed;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (progress >= a.progress && progress <= b.progress) {
      const span = Math.max(0.0001, b.progress - a.progress);
      const t = (progress - a.progress) / span;
      return a.speed + (b.speed - a.speed) * t;
    }
  }
  return 1;
}

/**
 * Evaluates a piecewise-smooth color curve (0..1 -> 0..1) and generates a 256-entry LUT.
 */
export function buildCurveLut(points: CurvePoint[]): Uint8Array {
  const lut = new Uint8Array(256);
  const sorted = [...points].sort((a, b) => a.x - b.x);
  if (sorted.length < 2) {
    for (let i = 0; i < 256; i++) lut[i] = i;
    return lut;
  }

  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let y = x;
    if (x <= sorted[0].x) {
      y = sorted[0].y;
    } else if (x >= sorted[sorted.length - 1].x) {
      y = sorted[sorted.length - 1].y;
    } else {
      for (let j = 0; j < sorted.length - 1; j++) {
        const p0 = sorted[j];
        const p1 = sorted[j + 1];
        if (x >= p0.x && x <= p1.x) {
          const span = Math.max(0.0001, p1.x - p0.x);
          const t = (x - p0.x) / span;
          // Smoothstep interpolation between curve control points
          const st = t * t * (3 - 2 * t);
          y = p0.y + (p1.y - p0.y) * st;
          break;
        }
      }
    }
    lut[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
  }

  return lut;
}

/**
 * Parses standard .cube 3D LUT text files into flattened RGB float triplets (0..1).
 */
export function parseCubeLut(raw: string): { title: string; size: number; data: number[] } {
  const lines = raw.split(/\r?\n/);
  let title = 'Custom LUT';
  let size = 0;
  const data: number[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('TITLE')) {
      title = trimmed.replace(/^TITLE\s+/, '').replace(/"/g, '').trim() || title;
      continue;
    }
    if (trimmed.startsWith('LUT_3D_SIZE')) {
      size = parseInt(trimmed.split(/\s+/)[1] || '0', 10);
      continue;
    }
    if (trimmed.startsWith('DOMAIN_MIN') || trimmed.startsWith('DOMAIN_MAX') || trimmed.startsWith('LUT_1D_SIZE')) {
      continue;
    }
    const parts = trimmed.split(/\s+/).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      data.push(parts[0], parts[1], parts[2]);
    }
  }

  if (size <= 1 || data.length !== size * size * size * 3) {
    throw new Error('Invalid .cube 3D LUT file (size mismatch or unsupported 1D LUT).');
  }

  return { title, size, data };
}
