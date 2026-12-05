import type { LutPresetId } from '../../types/editor';

export interface LutPresetMeta {
  id: LutPresetId;
  name: string;
  description: string;
  accentHex: string;
}

export const BUILTIN_LUT_PRESETS: LutPresetMeta[] = [
  { id: 'none', name: 'Natural (None)', description: 'Bypass color look-up table', accentHex: '#64748B' },
  { id: 'cinematic-teal-orange', name: 'Teal & Orange', description: 'Crisp teal shadows with warm skin highlights', accentHex: '#0EA5E9' },
  { id: 'kodak-warm', name: 'Kodak 2383 Warm', description: 'Golden film emulation with rich contrast', accentHex: '#F59E0B' },
  { id: 'noir-bw', name: 'Silver Noir B&W', description: 'High-contrast monochrome film look', accentHex: '#CBD5E1' },
  { id: 'bleach-bypass', name: 'Bleach Bypass', description: 'Desaturated gritty silver-halide contrast', accentHex: '#6366F1' },
  { id: 'vibrant-pop', name: 'Vibrant Social', description: 'Punchy saturation and clean midtones', accentHex: '#EC4899' },
];

/**
 * Applies a built-in LUT transform to normalized RGB (0..1) in place.
 */
export function applyBuiltinLutRgb(
  r: number,
  g: number,
  b: number,
  preset: LutPresetId
): [number, number, number] {
  if (preset === 'none' || preset === 'custom') return [r, g, b];

  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

  if (preset === 'noir-bw') {
    // High-contrast S-curve monochrome
    const c = Math.max(0, Math.min(1, (lum - 0.5) * 1.24 + 0.5));
    return [c, c, c];
  }

  if (preset === 'cinematic-teal-orange') {
    const shadowW = Math.max(0, 1 - lum * 1.6);
    const highW = Math.max(0, (lum - 0.35) * 1.4);
    const nr = r + highW * 0.14 - shadowW * 0.08;
    const ng = g + shadowW * 0.04 + highW * 0.02;
    const nb = b + shadowW * 0.14 - highW * 0.11;
    return [clamp01(nr), clamp01(ng), clamp01(nb)];
  }

  if (preset === 'kodak-warm') {
    const nr = (r - 0.5) * 1.1 + 0.5 + 0.05;
    const ng = (g - 0.5) * 1.07 + 0.5 + 0.02;
    const nb = (b - 0.5) * 1.04 + 0.5 - 0.05;
    return [clamp01(nr), clamp01(ng), clamp01(nb)];
  }

  if (preset === 'bleach-bypass') {
    const desatR = r * 0.55 + lum * 0.45;
    const desatG = g * 0.55 + lum * 0.45;
    const desatB = b * 0.55 + lum * 0.45;
    return [
      clamp01((desatR - 0.5) * 1.32 + 0.5),
      clamp01((desatG - 0.5) * 1.32 + 0.5),
      clamp01((desatB - 0.5) * 1.32 + 0.5),
    ];
  }

  if (preset === 'vibrant-pop') {
    const nr = lum + (r - lum) * 1.32;
    const ng = lum + (g - lum) * 1.32;
    const nb = lum + (b - lum) * 1.32;
    return [
      clamp01((nr - 0.5) * 1.08 + 0.5),
      clamp01((ng - 0.5) * 1.08 + 0.5),
      clamp01((nb - 0.5) * 1.08 + 0.5),
    ];
  }

  return [r, g, b];
}

/**
 * Samples a flattened 3D .cube LUT using trilinear interpolation.
 */
export function sampleCubeLut3D(
  r: number,
  g: number,
  b: number,
  size: number,
  data: number[]
): [number, number, number] {
  if (size <= 1 || data.length < size * size * size * 3) return [r, g, b];
  const maxIdx = size - 1;
  const rx = clamp01(r) * maxIdx;
  const gx = clamp01(g) * maxIdx;
  const bx = clamp01(b) * maxIdx;

  const r0 = Math.floor(rx);
  const g0 = Math.floor(gx);
  const b0 = Math.floor(bx);
  const r1 = Math.min(maxIdx, r0 + 1);
  const g1 = Math.min(maxIdx, g0 + 1);
  const b1 = Math.min(maxIdx, b0 + 1);

  const fr = rx - r0;
  const fg = gx - g0;
  const fb = bx - b0;

  const at = (ri: number, gi: number, bi: number, ch: number) => {
    const idx = ((bi * size + gi) * size + ri) * 3 + ch;
    return data[idx] ?? 0;
  };

  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c000 = at(r0, g0, b0, c);
    const c100 = at(r1, g0, b0, c);
    const c010 = at(r0, g1, b0, c);
    const c110 = at(r1, g1, b0, c);
    const c001 = at(r0, g0, b1, c);
    const c101 = at(r1, g0, b1, c);
    const c011 = at(r0, g1, b1, c);
    const c111 = at(r1, g1, b1, c);

    const c00 = c000 * (1 - fr) + c100 * fr;
    const c10 = c010 * (1 - fr) + c110 * fr;
    const c01 = c001 * (1 - fr) + c101 * fr;
    const c11 = c011 * (1 - fr) + c111 * fr;

    const c0 = c00 * (1 - fg) + c10 * fg;
    const c1 = c01 * (1 - fg) + c11 * fg;

    out[c] = clamp01(c0 * (1 - fb) + c1 * fb);
  }
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
