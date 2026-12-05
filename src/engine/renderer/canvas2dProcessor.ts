import { buildCurveLut } from '../../utils/keyframes';
import { applyBuiltinLutRgb, sampleCubeLut3D } from './lutPresets';
import type { ClipRenderProcessParams, GpuFrameProcessor } from './types';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  return [
    (parseInt(full.slice(0, 2), 16) || 0) / 255,
    (parseInt(full.slice(2, 4), 16) || 0) / 255,
    (parseInt(full.slice(4, 6), 16) || 0) / 255,
  ];
}

export function needsPixelGrading(params: ClipRenderProcessParams): boolean {
  const g = params.colorGrading;
  const m = params.mask;
  const hasWheels =
    g.wheels.lift.r !== 0 || g.wheels.lift.g !== 0 || g.wheels.lift.b !== 0 || g.wheels.lift.master !== 0 ||
    g.wheels.gamma.r !== 0 || g.wheels.gamma.g !== 0 || g.wheels.gamma.b !== 0 || g.wheels.gamma.master !== 0 ||
    g.wheels.gain.r !== 0 || g.wheels.gain.g !== 0 || g.wheels.gain.b !== 0 || g.wheels.gain.master !== 0;

  const hasCurves =
    g.curves.master.length > 2 || g.curves.master[0]?.y !== 0 || g.curves.master[1]?.y !== 1 ||
    g.curves.red.length > 2 || g.curves.red[0]?.y !== 0 || g.curves.red[1]?.y !== 1 ||
    g.curves.green.length > 2 || g.curves.green[0]?.y !== 0 || g.curves.green[1]?.y !== 1 ||
    g.curves.blue.length > 2 || g.curves.blue[0]?.y !== 0 || g.curves.blue[1]?.y !== 1;

  return (
    g.exposure !== 0 ||
    g.highlights !== 0 ||
    g.shadows !== 0 ||
    g.temperature !== 0 ||
    g.tint !== 0 ||
    hasWheels ||
    hasCurves ||
    g.lutPreset !== 'none' ||
    g.blur > 0 ||
    g.sharpen > 0 ||
    g.vignette > 0 ||
    g.glow > 0 ||
    g.filmGrain > 0 ||
    g.chromaticAberration > 0 ||
    g.chromaKey.enabled ||
    m.shape !== 'none'
  );
}

export class Canvas2DFrameProcessor implements GpuFrameProcessor {
  readonly backend = 'canvas2d' as const;
  private workCanvas: HTMLCanvasElement;
  private workCtx: CanvasRenderingContext2D;
  private glowCanvas: HTMLCanvasElement;
  private glowCtx: CanvasRenderingContext2D;

  constructor() {
    this.workCanvas = document.createElement('canvas');
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true })!;
    this.glowCanvas = document.createElement('canvas');
    this.glowCtx = this.glowCanvas.getContext('2d')!;
  }

  isReady(): boolean {
    return Boolean(this.workCtx);
  }

  processClip(params: ClipRenderProcessParams): HTMLCanvasElement | null {
    const w = Math.max(2, Math.min(1920, Math.round(params.targetWidth)));
    const h = Math.max(2, Math.min(1920, Math.round(params.targetHeight)));
    if (this.workCanvas.width !== w || this.workCanvas.height !== h) {
      this.workCanvas.width = w;
      this.workCanvas.height = h;
    }

    const ctx = this.workCtx;
    ctx.clearRect(0, 0, w, h);

    const { brightness, contrast, saturation } = params.adjustments;
    const g = params.colorGrading;
    const filters: string[] = [];
    if (brightness !== 100) filters.push(`brightness(${brightness}%)`);
    if (contrast !== 100) filters.push(`contrast(${contrast}%)`);
    if (saturation !== 100) filters.push(`saturate(${saturation}%)`);
    if (g.blur > 0) filters.push(`blur(${g.blur.toFixed(1)}px)`);

    ctx.save();
    ctx.filter = filters.length > 0 ? filters.join(' ') : 'none';
    ctx.drawImage(params.source, params.sx, params.sy, params.sw, params.sh, 0, 0, w, h);
    ctx.restore();

    if (needsPixelGrading(params)) {
      const imgData = ctx.getImageData(0, 0, w, h);
      const data = imgData.data;
      const maskApply = params.mask.applyTo ?? 'clip';
      const needsOriginalRef =
        params.mask.shape !== 'none' && (maskApply === 'grade-only' || maskApply === 'blur-outside');

      // Capture ungraded pixel copy when mask affects only grading or blurs outside
      let ungradedData: Uint8ClampedArray | null = null;
      if (needsOriginalRef) {
        this.glowCanvas.width = w;
        this.glowCanvas.height = h;
        this.glowCtx.clearRect(0, 0, w, h);
        this.glowCtx.save();
        if (maskApply === 'blur-outside') {
          this.glowCtx.filter = 'blur(8px) brightness(88%)';
        }
        this.glowCtx.drawImage(params.source, params.sx, params.sy, params.sw, params.sh, 0, 0, w, h);
        this.glowCtx.restore();
        ungradedData = this.glowCtx.getImageData(0, 0, w, h).data;
      }

      const exposureMult = Math.pow(2, g.exposure / 50);
      const tempShift = (g.temperature / 100) * 0.22;
      const tintShift = (g.tint / 100) * 0.2;
      const hiAdj = g.highlights / 100;
      const shAdj = g.shadows / 100;

      const masterCurve = buildCurveLut(g.curves.master);
      const rCurve = buildCurveLut(g.curves.red);
      const gCurve = buildCurveLut(g.curves.green);
      const bCurve = buildCurveLut(g.curves.blue);

      const hasCustomLut =
        g.lutPreset === 'custom' &&
        Boolean(g.customLutSize && g.customLutSize > 1 && g.customLutData?.length);

      const keyRgb = g.chromaKey.enabled ? hexToRgb(g.chromaKey.color) : [0, 1, 0];
      const keySim = Math.max(0.02, g.chromaKey.similarity / 100);
      const keySmooth = Math.max(0.01, g.chromaKey.smoothness / 100);

      const caOffsetPx = Math.round((g.chromaticAberration / 100) * 6);
      const origCopy = caOffsetPx > 0 || g.sharpen > 0 ? new Uint8ClampedArray(data) : null;

      const lift = g.wheels.lift;
      const gamma = g.wheels.gamma;
      const gain = g.wheels.gain;

      const grainAmt = (g.filmGrain / 100) * 0.16;
      const vigAmt = g.vignette / 100;
      const sharpAmt = (g.sharpen / 100) * 0.85;
      const seedBase = Math.floor(params.timeSeed * 97) + 13;

      for (let y = 0; y < h; y++) {
        const ny = (y / h) * 2 - 1;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const nx = (x / w) * 2 - 1;

          let r = data[i] / 255;
          let gr = data[i + 1] / 255;
          let b = data[i + 2] / 255;
          let a = data[i + 3] / 255;

          if (origCopy && caOffsetPx > 0) {
            const rx = Math.max(0, Math.min(w - 1, x + caOffsetPx));
            const bx = Math.max(0, Math.min(w - 1, x - caOffsetPx));
            r = origCopy[(y * w + rx) * 4] / 255;
            b = origCopy[(y * w + bx) * 4 + 2] / 255;
          }

          if (origCopy && sharpAmt > 0 && x > 0 && x < w - 1 && y > 0 && y < h - 1) {
            const up = (y - 1) * w + x;
            const dn = (y + 1) * w + x;
            const lf = y * w + (x - 1);
            const rt = y * w + (x + 1);
            const avgR = (origCopy[up * 4] + origCopy[dn * 4] + origCopy[lf * 4] + origCopy[rt * 4]) / (4 * 255);
            const avgG = (origCopy[up * 4 + 1] + origCopy[dn * 4 + 1] + origCopy[lf * 4 + 1] + origCopy[rt * 4 + 1]) / (4 * 255);
            const avgB = (origCopy[up * 4 + 2] + origCopy[dn * 4 + 2] + origCopy[lf * 4 + 2] + origCopy[rt * 4 + 2]) / (4 * 255);
            r += (r - avgR) * sharpAmt;
            gr += (gr - avgG) * sharpAmt;
            b += (b - avgB) * sharpAmt;
          }

          // Exposure + Temp + Tint
          r = r * exposureMult + tempShift - tintShift * 0.35;
          gr = gr * exposureMult + tintShift * 0.7;
          b = b * exposureMult - tempShift - tintShift * 0.35;

          // Shadows / Highlights recovery
          const lum = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
          const shW = Math.max(0, 1 - lum * 2);
          const hiW = Math.max(0, (lum - 0.5) * 2);
          const toneDelta = shAdj * 0.28 * shW + hiAdj * 0.28 * hiW;
          r += toneDelta;
          gr += toneDelta;
          b += toneDelta;

          // Lift / Gamma / Gain wheels
          r = (r + (lift.r + lift.master) * 0.22) * (1 + (gain.r + gain.master) * 0.45);
          gr = (gr + (lift.g + lift.master) * 0.22) * (1 + (gain.g + gain.master) * 0.45);
          b = (b + (lift.b + lift.master) * 0.22) * (1 + (gain.b + gain.master) * 0.45);

          const gammaPowR = Math.pow(2, -(gamma.r + gamma.master) * 0.55);
          const gammaPowG = Math.pow(2, -(gamma.g + gamma.master) * 0.55);
          const gammaPowB = Math.pow(2, -(gamma.b + gamma.master) * 0.55);
          r = Math.pow(clamp01(r), gammaPowR);
          gr = Math.pow(clamp01(gr), gammaPowG);
          b = Math.pow(clamp01(b), gammaPowB);

          // Curves
          r = masterCurve[rCurve[Math.round(r * 255)]] / 255;
          gr = masterCurve[gCurve[Math.round(gr * 255)]] / 255;
          b = masterCurve[bCurve[Math.round(b * 255)]] / 255;

          // LUT
          if (hasCustomLut && g.customLutData && g.customLutSize) {
            [r, gr, b] = sampleCubeLut3D(r, gr, b, g.customLutSize, g.customLutData);
          } else if (g.lutPreset !== 'none') {
            [r, gr, b] = applyBuiltinLutRgb(r, gr, b, g.lutPreset);
          }

          // Chroma Key
          if (g.chromaKey.enabled) {
            const dr = r - keyRgb[0];
            const dg = gr - keyRgb[1];
            const db = b - keyRgb[2];
            const dist = Math.sqrt(dr * dr + dg * dg + db * db);
            const alphaFactor = clamp01((dist - keySim) / keySmooth);
            a *= alphaFactor;
          }

          // Vignette
          if (vigAmt > 0) {
            const distSq = nx * nx + ny * ny;
            const vig = Math.max(0.08, 1 - distSq * 0.48 * vigAmt);
            r *= vig;
            gr *= vig;
            b *= vig;
          }

          // Film Grain (deterministic hash per pixel + frame seed)
          if (grainAmt > 0) {
            const hVal = Math.sin(x * 12.9898 + y * 78.233 + seedBase) * 43758.5453;
            const noise = (hVal - Math.floor(hVal) - 0.5) * grainAmt;
            r += noise;
            gr += noise;
            b += noise;
          }

          // Masking
          if (params.mask.shape !== 'none') {
            const mx = params.mask.x / 50;
            const my = params.mask.y / 50;
            const mw = Math.max(0.05, params.mask.width / 100);
            const mh = Math.max(0.05, params.mask.height / 100);
            const featherNorm = Math.max(0.005, (params.mask.feather / 100) * 0.45);
            const dx = Math.abs(nx - mx) / mw;
            const dy = Math.abs(ny - my) / mh;
            const d = params.mask.shape === 'ellipse' ? Math.sqrt(dx * dx + dy * dy) : Math.max(dx, dy);
            let maskAlpha = 1 - clamp01((d - (1 - featherNorm)) / featherNorm);
            if (params.mask.inverted) maskAlpha = 1 - maskAlpha;

            if (ungradedData && (maskApply === 'grade-only' || maskApply === 'blur-outside')) {
              const ur = ungradedData[i] / 255;
              const ug = ungradedData[i + 1] / 255;
              const ub = ungradedData[i + 2] / 255;
              r = ur + (r - ur) * maskAlpha;
              gr = ug + (gr - ug) * maskAlpha;
              b = ub + (b - ub) * maskAlpha;
            } else {
              a *= maskAlpha;
            }
          }

          data[i] = Math.round(clamp01(r) * 255);
          data[i + 1] = Math.round(clamp01(gr) * 255);
          data[i + 2] = Math.round(clamp01(b) * 255);
          data[i + 3] = Math.round(clamp01(a) * 255);
        }
      }

      ctx.putImageData(imgData, 0, 0);
    }

    // Soft bloom/glow overlay pass
    if (g.glow > 0) {
      if (this.glowCanvas.width !== w || this.glowCanvas.height !== h) {
        this.glowCanvas.width = w;
        this.glowCanvas.height = h;
      }
      this.glowCtx.clearRect(0, 0, w, h);
      this.glowCtx.save();
      this.glowCtx.filter = `blur(${Math.max(4, Math.round((g.glow / 100) * 20))}px) brightness(145%)`;
      this.glowCtx.drawImage(this.workCanvas, 0, 0);
      this.glowCtx.restore();

      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = Math.min(0.85, g.glow / 110);
      ctx.drawImage(this.glowCanvas, 0, 0);
      ctx.restore();
    }

    return this.workCanvas;
  }

  dispose(): void {
    this.workCanvas.width = 1;
    this.workCanvas.height = 1;
    this.glowCanvas.width = 1;
    this.glowCanvas.height = 1;
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
