import type {
  BlendMode,
  ClipTransform,
  NestedSequence,
  ProjectData,
  RendererBackendPreference,
  ShapeKind,
  TextAnimationPreset,
  TimelineClip,
} from '../../types/editor';
import { evaluateKeyframeProperty } from '../../utils/keyframes';
import {
  createDefaultColorGrading,
  createDefaultMask,
} from '../../utils/migrations';
import { Canvas2DFrameProcessor, needsPixelGrading } from './canvas2dProcessor';
import {
  resolveBackend,
  type ActiveRendererBackend,
  type GpuCapabilities,
  type GpuCompositeLayer,
  type GpuMemoryStats,
} from './types';
import { WebGL2FrameProcessor } from './webgl2Processor';
import { WebGPUFrameProcessor } from './webgpuProcessor';

export type MediaSourceMap = Map<string, HTMLVideoElement | HTMLImageElement>;

export async function detectGpuCapabilities(): Promise<GpuCapabilities> {
  let webgpu = false;
  let adapterInfo: string | undefined;

  if (typeof navigator !== 'undefined') {
    const navGpu = (navigator as unknown as {
      gpu?: { requestAdapter(): Promise<{ info?: { architecture?: string; vendor?: string } } | null> };
    }).gpu;
    if (navGpu) {
      try {
        const adapter = await navGpu.requestAdapter();
        if (adapter) {
          webgpu = true;
          const info = adapter.info;
          if (info?.vendor || info?.architecture) {
            adapterInfo = [info.vendor, info.architecture].filter(Boolean).join(' · ');
          }
        }
      } catch {
        webgpu = false;
      }
    }
  }

  let webgl2 = false;
  if (typeof document !== 'undefined') {
    try {
      const testCanvas = document.createElement('canvas');
      const gl = testCanvas.getContext('webgl2');
      if (gl) {
        webgl2 = true;
        if (!adapterInfo) {
          const dbg = gl.getExtension('WEBGL_debug_renderer_info');
          if (dbg) {
            const rendererStr = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
            if (typeof rendererStr === 'string') adapterInfo = rendererStr;
          }
        }
      }
      testCanvas.width = 1;
      testCanvas.height = 1;
    } catch {
      webgl2 = false;
    }
  }

  const preferred: ActiveRendererBackend = webgpu ? 'webgpu' : webgl2 ? 'webgl2' : 'canvas2d';
  return {
    webgpu,
    webgl2,
    canvas2d: true,
    preferred,
    adapterInfo,
  };
}

function hexToRgba(hex: string, opacityPercent: number): string {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, opacityPercent / 100))})`;
}

function mapBlendMode(mode?: BlendMode): GlobalCompositeOperation {
  switch (mode) {
    case 'multiply': return 'multiply';
    case 'screen': return 'screen';
    case 'overlay': return 'overlay';
    case 'darken': return 'darken';
    case 'lighten': return 'lighten';
    case 'color-dodge': return 'color-dodge';
    default: return 'source-over';
  }
}

export function evaluateClipTransformAtTime(clip: TimelineClip, localTime: number): ClipTransform {
  return {
    ...clip.transform,
    x: evaluateKeyframeProperty(clip.keyframes, 'x', localTime, clip.transform.x),
    y: evaluateKeyframeProperty(clip.keyframes, 'y', localTime, clip.transform.y),
    scale: Math.max(0.05, evaluateKeyframeProperty(clip.keyframes, 'scale', localTime, clip.transform.scale)),
    rotation: evaluateKeyframeProperty(clip.keyframes, 'rotation', localTime, clip.transform.rotation),
  };
}

export function getClipVisibilityOrderFromLists(
  tracks: ProjectData['tracks'],
  clips: TimelineClip[]
): TimelineClip[] {
  const trackOrder = new Map<string, number>();
  const len = tracks.length;
  tracks.forEach((t, idx) => {
    trackOrder.set(t.id, len - 1 - idx);
  });

  return [...clips]
    .filter((c) => c.type !== 'audio')
    .sort((a, b) => {
      const ta = trackOrder.get(a.trackId) ?? 0;
      const tb = trackOrder.get(b.trackId) ?? 0;
      return ta - tb;
    });
}

/**
 * Resolves whether a clip belonging to a MultiCamGroup is active at timeline `time`.
 * Clips not in any multi-cam group always return true.
 */
export function isClipActiveInMulticam(project: ProjectData, clipId: string, time: number): boolean {
  const groups = project.multiCamGroups;
  if (!groups || groups.length === 0) return true;

  for (const group of groups) {
    const idx = group.angleClipIds.indexOf(clipId);
    if (idx === -1) continue;
    let activeIdx = group.activeAngleIndex ?? 0;
    if (group.cuts && group.cuts.length > 0) {
      const sorted = [...group.cuts].sort((a, b) => a.time - b.time);
      for (const cut of sorted) {
        if (time >= cut.time) activeIdx = cut.angleIndex;
      }
    }
    return idx === Math.max(0, Math.min(group.angleClipIds.length - 1, activeIdx));
  }
  return true;
}

export function computeClipEffects(
  clip: TimelineClip,
  localTime: number,
  canvasWidth: number,
  canvasHeight: number
) {
  const baseOpacity = evaluateKeyframeProperty(
    clip.keyframes,
    'opacity',
    localTime,
    clip.adjustments.opacity ?? 100
  );
  let alpha = baseOpacity / 100;
  let offsetX = 0;
  let offsetY = 0;
  let transitionScale = 1;
  let transitionRotation = 0;
  let wipeLeft = 0;
  let wipeUp = 0;
  let dissolveBlurPx = 0;
  let flashWhite = 0;

  if (clip.fadeIn > 0 && localTime < clip.fadeIn) {
    alpha *= Math.max(0, localTime / clip.fadeIn);
  }
  const timeToEnd = clip.duration - localTime;
  if (clip.fadeOut > 0 && timeToEnd < clip.fadeOut) {
    alpha *= Math.max(0, timeToEnd / clip.fadeOut);
  }

  const { inType, inDuration, outType, outDuration } = clip.transition;
  if (inType !== 'none' && inDuration > 0 && localTime < inDuration) {
    const p = Math.max(0, Math.min(1, localTime / inDuration));
    const ease = 1 - Math.pow(1 - p, 3);
    if (inType === 'fade' || inType === 'cross-dissolve') alpha *= ease;
    if (inType === 'slide-left') offsetX += (1 - ease) * canvasWidth * 0.45;
    if (inType === 'slide-up') offsetY += (1 - ease) * canvasHeight * 0.35;
    if (inType === 'whip-pan') {
      const fastEase = 1 - Math.pow(1 - p, 4);
      offsetX += (1 - fastEase) * canvasWidth * 0.85;
      dissolveBlurPx = Math.max(dissolveBlurPx, (1 - fastEase) * 16);
    }
    if (inType === 'flash-cut') {
      flashWhite = Math.max(flashWhite, Math.pow(1 - p, 2) * 0.95);
    }
    if (inType === 'spin-in') {
      alpha *= ease;
      transitionScale *= 0.55 + 0.45 * ease;
      transitionRotation -= (1 - ease) * 90;
    }
    if (inType === 'zoom') {
      alpha *= ease;
      transitionScale *= 0.8 + 0.2 * ease;
    }
    if (inType === 'wipe-left') wipeLeft = Math.max(wipeLeft, 1 - ease);
    if (inType === 'wipe-up') wipeUp = Math.max(wipeUp, 1 - ease);
    if (inType === 'dissolve-blur') {
      alpha *= ease;
      dissolveBlurPx = Math.max(dissolveBlurPx, (1 - ease) * 14);
    }
  }

  if (outType !== 'none' && outDuration > 0 && timeToEnd < outDuration) {
    const p = Math.max(0, Math.min(1, timeToEnd / outDuration));
    const ease = 1 - Math.pow(1 - p, 3);
    if (outType === 'fade' || outType === 'cross-dissolve') alpha *= ease;
    if (outType === 'slide-left') offsetX -= (1 - ease) * canvasWidth * 0.45;
    if (outType === 'slide-up') offsetY -= (1 - ease) * canvasHeight * 0.35;
    if (outType === 'whip-pan') {
      const fastEase = 1 - Math.pow(1 - p, 4);
      offsetX -= (1 - fastEase) * canvasWidth * 0.85;
      dissolveBlurPx = Math.max(dissolveBlurPx, (1 - fastEase) * 16);
    }
    if (outType === 'flash-cut') {
      flashWhite = Math.max(flashWhite, Math.pow(1 - p, 2) * 0.95);
    }
    if (outType === 'spin-in') {
      alpha *= ease;
      transitionScale *= 0.65 + 0.35 * ease;
      transitionRotation += (1 - ease) * 90;
    }
    if (outType === 'zoom') {
      alpha *= ease;
      transitionScale *= 0.85 + 0.15 * ease;
    }
    if (outType === 'wipe-left') wipeLeft = Math.max(wipeLeft, 1 - ease);
    if (outType === 'wipe-up') wipeUp = Math.max(wipeUp, 1 - ease);
    if (outType === 'dissolve-blur') {
      alpha *= ease;
      dissolveBlurPx = Math.max(dissolveBlurPx, (1 - ease) * 14);
    }
  }

  return {
    alpha: Math.max(0, Math.min(1, alpha)),
    offsetX,
    offsetY,
    transitionScale,
    transitionRotation,
    wipeLeft,
    wipeUp,
    dissolveBlurPx,
    flashWhite,
  };
}

export function computeMotionGraphicAnimation(
  preset: TextAnimationPreset | undefined,
  localTime: number,
  duration = 0.65
) {
  if (!preset || preset === 'none') {
    return {
      charProgress: 1,
      scaleMult: 1,
      rotDeltaDeg: 0,
      offsetX: 0,
      offsetY: 0,
      alphaMult: 1,
      glitchJitterX: 0,
    };
  }
  const dur = Math.max(0.12, duration);
  const t = Math.max(0, Math.min(1, localTime / dur));
  const easeOut = 1 - Math.pow(1 - t, 3);
  const overshoot =
    t < 1
      ? 1 + 2.2 * Math.pow(t - 1, 3) + 1.2 * Math.pow(t - 1, 2)
      : 1;

  switch (preset) {
    case 'typewriter':
      return {
        charProgress: t,
        scaleMult: 1,
        rotDeltaDeg: 0,
        offsetX: 0,
        offsetY: 0,
        alphaMult: 1,
        glitchJitterX: 0,
      };
    case 'slide-reveal':
      return {
        charProgress: 1,
        scaleMult: 1,
        rotDeltaDeg: 0,
        offsetX: 0,
        offsetY: (1 - easeOut) * 42,
        alphaMult: easeOut,
        glitchJitterX: 0,
      };
    case 'kinetic-pop':
      return {
        charProgress: 1,
        scaleMult: Math.max(0.05, overshoot),
        rotDeltaDeg: 0,
        offsetX: 0,
        offsetY: 0,
        alphaMult: Math.min(1, t * 2.5),
        glitchJitterX: 0,
      };
    case 'glitch-in': {
      const jitter = t < 0.95 ? Math.sin(localTime * 90) * (1 - t) * 16 : 0;
      const flicker = t < 0.8 && Math.sin(localTime * 115) > 0.6 ? 0.5 : 1;
      return {
        charProgress: 1,
        scaleMult: 1,
        rotDeltaDeg: (1 - t) * Math.cos(localTime * 60) * 3,
        offsetX: jitter,
        offsetY: 0,
        alphaMult: Math.min(1, t * 2) * flicker,
        glitchJitterX: jitter,
      };
    }
    case 'logo-spin':
      return {
        charProgress: 1,
        scaleMult: 0.3 + 0.7 * overshoot,
        rotDeltaDeg: (1 - easeOut) * -360,
        offsetX: 0,
        offsetY: 0,
        alphaMult: Math.min(1, t * 2),
        glitchJitterX: 0,
      };
  }
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  kind: ShapeKind,
  w: number,
  h: number,
  fill: string,
  stroke: string,
  strokeWidth: number
) {
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = strokeWidth;

  const hw = w / 2;
  const hh = h / 2;

  ctx.beginPath();
  if (kind === 'rectangle') {
    ctx.rect(-hw, -hh, w, h);
  } else if (kind === 'rounded-rect' || kind === 'badge-play' || kind === 'badge-pin' || kind === 'badge-check') {
    const r = Math.min(24, w * 0.18, h * 0.18);
    ctx.roundRect(-hw, -hh, w, h, r);
  } else if (kind === 'circle') {
    ctx.ellipse(0, 0, hw, hh, 0, 0, Math.PI * 2);
  } else if (kind === 'triangle') {
    ctx.moveTo(0, -hh);
    ctx.lineTo(hw, hh);
    ctx.lineTo(-hw, hh);
    ctx.closePath();
  } else if (kind === 'star') {
    const spikes = 5;
    const outerR = Math.min(hw, hh);
    const innerR = outerR * 0.44;
    for (let i = 0; i < spikes * 2; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const angle = (i * Math.PI) / spikes - Math.PI / 2;
      const px = Math.cos(angle) * r;
      const py = Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else if (kind === 'arrow') {
    ctx.moveTo(-hw, -hh * 0.35);
    ctx.lineTo(hw * 0.2, -hh * 0.35);
    ctx.lineTo(hw * 0.2, -hh * 0.8);
    ctx.lineTo(hw, 0);
    ctx.lineTo(hw * 0.2, hh * 0.8);
    ctx.lineTo(hw * 0.2, hh * 0.35);
    ctx.lineTo(-hw, hh * 0.35);
    ctx.closePath();
  }

  ctx.fill();
  if (strokeWidth > 0) ctx.stroke();

  if (kind === 'badge-play') {
    ctx.fillStyle = '#FFFFFF';
    const r = Math.min(hw, hh) * 0.42;
    ctx.beginPath();
    ctx.moveTo(-r * 0.4, -r * 0.65);
    ctx.lineTo(r * 0.75, 0);
    ctx.lineTo(-r * 0.4, r * 0.65);
    ctx.closePath();
    ctx.fill();
  } else if (kind === 'badge-check') {
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = Math.max(4, Math.min(w, h) * 0.09);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-hw * 0.32, 0);
    ctx.lineTo(-hw * 0.08, hh * 0.26);
    ctx.lineTo(hw * 0.36, -hh * 0.24);
    ctx.stroke();
  } else if (kind === 'badge-pin') {
    ctx.fillStyle = '#FFFFFF';
    const r = Math.min(hw, hh) * 0.34;
    ctx.beginPath();
    ctx.arc(0, -r * 0.2, r * 0.65, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-r * 0.55, 0);
    ctx.lineTo(0, r * 1.1);
    ctx.lineTo(r * 0.55, 0);
    ctx.closePath();
    ctx.fill();
  }
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const paragraphs = text.split('\n');
  const lines: string[] = [];
  for (const para of paragraphs) {
    const words = para.split(' ');
    let current = '';
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (ctx.measureText(test).width <= maxWidth || !current) {
        current = test;
      } else {
        lines.push(current);
        current = word;
      }
    }
    lines.push(current);
  }
  return lines;
}

export class HybridCompositor {
  private caps: GpuCapabilities = { webgpu: false, webgl2: false, canvas2d: true, preferred: 'canvas2d' };
  private webgpuProc: WebGPUFrameProcessor | null = null;
  private webgl2Proc: WebGL2FrameProcessor | null = null;
  private canvas2dProc: Canvas2DFrameProcessor | null = null;
  private nestedCanvases = new Map<string, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }>();
  private overlayCanvases = new Map<string, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; sig: string }>();
  private lastBackendUsed: ActiveRendererBackend = 'canvas2d';

  async initCapabilities(): Promise<GpuCapabilities> {
    this.caps = await detectGpuCapabilities();
    if (this.caps.webgpu && !this.webgpuProc) {
      this.webgpuProc = new WebGPUFrameProcessor();
      await this.webgpuProc.initAsync();
    }
    if (this.caps.webgl2 && !this.webgl2Proc) {
      this.webgl2Proc = new WebGL2FrameProcessor();
    }
    if (!this.canvas2dProc) {
      this.canvas2dProc = new Canvas2DFrameProcessor();
    }
    return this.caps;
  }

  getCapabilities(): GpuCapabilities {
    return this.caps;
  }

  getLastBackendUsed(): ActiveRendererBackend {
    return this.lastBackendUsed;
  }

  getMemoryStats(): GpuMemoryStats {
    if (this.lastBackendUsed === 'webgpu' && this.webgpuProc?.getMemoryStats) {
      return this.webgpuProc.getMemoryStats();
    }
    if (this.lastBackendUsed === 'webgl2' && this.webgl2Proc?.getMemoryStats) {
      return this.webgl2Proc.getMemoryStats();
    }
    return { cachedTextures: this.overlayCanvases.size, pooledTargets: this.nestedCanvases.size };
  }

  private getOverlayCanvas(clipId: string, w: number, h: number) {
    let entry = this.overlayCanvases.get(clipId);
    if (!entry) {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      entry = { canvas, ctx, sig: '' };
      this.overlayCanvases.set(clipId, entry);
    }
    if (entry.canvas.width !== w || entry.canvas.height !== h) {
      entry.canvas.width = w;
      entry.canvas.height = h;
      entry.sig = '';
    }
    return entry;
  }

  private rasterizeShapeLayer(clip: TimelineClip, width: number, height: number): { canvas: HTMLCanvasElement; sig: string } {
    const ss = clip.shapeStyle!;
    const pad = Math.max(4, Math.ceil(ss.strokeWidth));
    const cw = Math.max(4, Math.ceil(width + pad * 2));
    const ch = Math.max(4, Math.ceil(height + pad * 2));
    const sig = `shape:${ss.kind}:${cw}x${ch}:${ss.fillColor}:${ss.strokeColor}:${ss.strokeWidth}`;
    const entry = this.getOverlayCanvas(clip.id, cw, ch);
    if (entry.sig !== sig) {
      entry.ctx.clearRect(0, 0, cw, ch);
      entry.ctx.save();
      entry.ctx.translate(cw / 2, ch / 2);
      drawShape(entry.ctx, ss.kind, width, height, ss.fillColor, ss.strokeColor, ss.strokeWidth);
      entry.ctx.restore();
      entry.sig = sig;
    }
    return { canvas: entry.canvas, sig };
  }

  private rasterizeTextLayer(
    clip: TimelineClip,
    boxMaxW: number,
    charProgress: number,
    glitchJitterX: number
  ): { canvas: HTMLCanvasElement; sig: string; isDynamic: boolean } {
    const ts = clip.textStyle!;
    const rawText = ts.content || 'Sample Text';
    const visibleLen =
      charProgress < 0.999 ? Math.max(1, Math.floor(rawText.length * charProgress)) : rawText.length;
    const text = rawText.slice(0, visibleLen);
    const isDynamic = charProgress < 0.999 || Math.abs(glitchJitterX) > 0.1;

    const entry = this.getOverlayCanvas(clip.id, Math.max(64, Math.ceil(boxMaxW + 40)), 256);
    const mCtx = entry.ctx;
    mCtx.font = `${ts.fontWeight} ${ts.fontSize}px ${ts.fontFamily}, sans-serif`;
    const maxInnerW = Math.max(160, boxMaxW - ts.padding * 2);
    const lines = wrapLines(mCtx, text, maxInnerW);
    const lineHeight = ts.fontSize * 1.25;
    const totalH = lines.length * lineHeight + ts.padding * 2;
    let measuredMaxW = 0;
    for (const l of lines) {
      const m = mCtx.measureText(l).width;
      if (m > measuredMaxW) measuredMaxW = m;
    }
    const boxW = Math.min(boxMaxW, Math.max(measuredMaxW + ts.padding * 2, 80));
    const pad = 20;
    const cw = Math.max(16, Math.ceil(boxW + pad * 2));
    const ch = Math.max(16, Math.ceil(totalH + pad * 2));

    const sig = `text:${text}:${ts.fontFamily}:${ts.fontSize}:${ts.fontWeight}:${ts.color}:${ts.backgroundColor}:${ts.backgroundOpacity}:${ts.align}:${ts.borderRadius}:${ts.padding}:${ts.shadow}:${cw}x${ch}:${glitchJitterX.toFixed(1)}`;
    const sized = this.getOverlayCanvas(clip.id, cw, ch);
    if (sized.sig !== sig) {
      const ctx = sized.ctx;
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.translate(cw / 2, ch / 2);
      ctx.font = `${ts.fontWeight} ${ts.fontSize}px ${ts.fontFamily}, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = ts.align;

      if (ts.backgroundOpacity > 0) {
        ctx.fillStyle = hexToRgba(ts.backgroundColor, ts.backgroundOpacity);
        ctx.beginPath();
        ctx.roundRect(-boxW / 2, -totalH / 2, boxW, totalH, ts.borderRadius);
        ctx.fill();
      }

      if (ts.shadow) {
        ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
        ctx.shadowBlur = 10;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 3;
      }

      const startY = -((lines.length - 1) * lineHeight) / 2;
      const textX = ts.align === 'left' ? -boxW / 2 + ts.padding : ts.align === 'right' ? boxW / 2 - ts.padding : 0;

      if (Math.abs(glitchJitterX) > 0.5) {
        ctx.fillStyle = 'rgba(34, 211, 238, 0.75)';
        lines.forEach((line, i) => ctx.fillText(line, textX - glitchJitterX * 0.5, startY + i * lineHeight));
        ctx.fillStyle = 'rgba(244, 63, 94, 0.75)';
        lines.forEach((line, i) => ctx.fillText(line, textX + glitchJitterX * 0.5, startY + i * lineHeight));
      }

      ctx.fillStyle = ts.color;
      lines.forEach((line, i) => {
        ctx.fillText(line, textX, startY + i * lineHeight);
      });
      ctx.restore();
      sized.sig = sig;
    }

    return { canvas: sized.canvas, sig, isDynamic };
  }

  private getNestedCanvas(seqId: string, nw: number, nh: number) {
    let entry = this.nestedCanvases.get(seqId);
    if (!entry) {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      entry = { canvas, ctx };
      this.nestedCanvases.set(seqId, entry);
    }
    if (entry.canvas.width !== nw || entry.canvas.height !== nh) {
      entry.canvas.width = nw;
      entry.canvas.height = nh;
    }
    return entry;
  }

  private processVisualSourceFallback(
    preference: RendererBackendPreference,
    source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    targetW: number,
    targetHeight: number,
    clip: TimelineClip,
    timeSeed: number
  ): HTMLCanvasElement | null {
    const colorGrading = clip.colorGrading ?? createDefaultColorGrading();
    const mask = clip.mask ?? createDefaultMask();
    const params = {
      source,
      sx,
      sy,
      sw,
      sh,
      targetWidth: targetW,
      targetHeight,
      adjustments: clip.adjustments,
      colorGrading,
      mask,
      timeSeed,
    };

    const desired = resolveBackend(preference, this.caps);
    if (desired === 'webgpu' && this.webgpuProc?.isReady()) {
      const out = this.webgpuProc.processClip(params);
      if (out) {
        this.lastBackendUsed = 'webgpu';
        return out;
      }
    }
    if ((desired === 'webgpu' || desired === 'webgl2') && this.webgl2Proc?.isReady()) {
      const out = this.webgl2Proc.processClip(params);
      if (out) {
        this.lastBackendUsed = 'webgl2';
        return out;
      }
    }
    if (!this.canvas2dProc) {
      this.canvas2dProc = new Canvas2DFrameProcessor();
    }
    this.lastBackendUsed = 'canvas2d';
    return this.canvas2dProc.processClip(params);
  }

  computeRenderLayers(
    project: ProjectData,
    time: number,
    mediaMap: MediaSourceMap,
    cw: number,
    ch: number,
    preference: RendererBackendPreference,
    overrideSequenceId?: string | null
  ): GpuCompositeLayer[] {
    return this.buildGpuLayers(project, time, mediaMap, cw, ch, preference, overrideSequenceId);
  }

  private buildGpuLayers(
    project: ProjectData,
    time: number,
    mediaMap: MediaSourceMap,
    cw: number,
    ch: number,
    preference: RendererBackendPreference,
    overrideSequenceId?: string | null
  ): GpuCompositeLayer[] {
    const activeSeq: NestedSequence | undefined = overrideSequenceId
      ? (project.sequences ?? []).find((s) => s.id === overrideSequenceId)
      : undefined;

    const tracks = activeSeq ? activeSeq.tracks : project.tracks;
    const clips = activeSeq ? activeSeq.clips : project.clips;
    const scaleFactorX = cw / project.canvas.width;
    const scaleFactorY = ch / project.canvas.height;

    const hiddenTracks = new Set(tracks.filter((t) => t.hidden).map((t) => t.id));
    const orderedClips = getClipVisibilityOrderFromLists(tracks, clips);
    const gpuLayers: GpuCompositeLayer[] = [];

    for (const clip of orderedClips) {
      if (hiddenTracks.has(clip.trackId)) continue;
      if (time < clip.startTime || time > clip.startTime + clip.duration) continue;
      if (!overrideSequenceId && !isClipActiveInMulticam(project, clip.id, time)) continue;

      const localTime = time - clip.startTime;
      const fx = computeClipEffects(clip, localTime, project.canvas.width, project.canvas.height);
      if (fx.alpha <= 0.005) continue;

      const kfTransform = evaluateClipTransformAtTime(clip, localTime);
      const baseGrading = clip.colorGrading ?? createDefaultColorGrading();
      const kfBlur = evaluateKeyframeProperty(clip.keyframes, 'blur', localTime, baseGrading.blur);
      const kfVignette = evaluateKeyframeProperty(clip.keyframes, 'vignette', localTime, baseGrading.vignette);
      const effectiveGrading = {
        ...baseGrading,
        blur: Math.min(20, Math.max(0, kfBlur + fx.dissolveBlurPx)),
        vignette: Math.min(100, Math.max(0, kfVignette)),
      };
      const mask = clip.mask ?? createDefaultMask();

      let animScale = 1;
      let animRot = 0;
      let animX = 0;
      let animY = 0;
      let animAlpha = 1;
      let charProgress = 1;
      let glitchJitterX = 0;

      if (clip.type === 'text' && clip.textStyle?.animation) {
        const anim = computeMotionGraphicAnimation(clip.textStyle.animation, localTime, clip.textStyle.animationDuration);
        animScale = anim.scaleMult;
        animRot = anim.rotDeltaDeg;
        animX = anim.offsetX;
        animY = anim.offsetY;
        animAlpha = anim.alphaMult;
        charProgress = anim.charProgress;
        glitchJitterX = anim.glitchJitterX;
      } else if (clip.type === 'shape' && clip.shapeStyle?.animation) {
        const anim = computeMotionGraphicAnimation(clip.shapeStyle.animation, localTime, clip.shapeStyle.animationDuration);
        animScale = anim.scaleMult;
        animRot = anim.rotDeltaDeg;
        animX = anim.offsetX;
        animY = anim.offsetY;
        animAlpha = anim.alphaMult;
      }

      const finalAlpha = Math.max(0, Math.min(1, fx.alpha * animAlpha));
      if (finalAlpha <= 0.004) continue;

      const cx = (project.canvas.width / 2 + kfTransform.x + fx.offsetX + animX) * scaleFactorX;
      const cy = (project.canvas.height / 2 + kfTransform.y + fx.offsetY + animY) * scaleFactorY;
      const scaleX = (kfTransform.flipH ? -1 : 1) * kfTransform.scale * fx.transitionScale * animScale * scaleFactorX;
      const scaleY = (kfTransform.flipV ? -1 : 1) * kfTransform.scale * fx.transitionScale * animScale * scaleFactorY;
      const rotationDeg = kfTransform.rotation + fx.transitionRotation + animRot;

      if (clip.type === 'video' || clip.type === 'image') {
        const sourceEl = mediaMap.get(clip.id) ?? (clip.assetId ? mediaMap.get(clip.assetId) : undefined);
        if (!sourceEl) continue;
        const natW = sourceEl instanceof HTMLVideoElement ? sourceEl.videoWidth : sourceEl.naturalWidth;
        const natH = sourceEl instanceof HTMLVideoElement ? sourceEl.videoHeight : sourceEl.naturalHeight;
        if (natW <= 0 || natH <= 0) continue;

        const crop = kfTransform.crop;
        const sx = (crop.left / 100) * natW;
        const sy = (crop.top / 100) * natH;
        const sw = Math.max(1, natW * (1 - (crop.left + crop.right) / 100));
        const sh = Math.max(1, natH * (1 - (crop.top + crop.bottom) / 100));
        const dw = kfTransform.width * (1 - (crop.left + crop.right) / 100);
        const dh = kfTransform.height * (1 - (crop.top + crop.bottom) / 100);

        const isVideo = sourceEl instanceof HTMLVideoElement;
        gpuLayers.push({
          cacheKey: !isVideo ? `img:${clip.assetId || clip.id}:${natW}x${natH}` : undefined,
          isDynamicSource: isVideo,
          source: sourceEl,
          sx,
          sy,
          sw,
          sh,
          cx,
          cy,
          width: dw,
          height: dh,
          rotationDeg,
          scaleX,
          scaleY,
          alpha: finalAlpha,
          blendMode: clip.blendMode ?? 'normal',
          wipeLeft: fx.wipeLeft,
          wipeUp: fx.wipeUp,
          flashWhite: fx.flashWhite,
          adjustments: clip.adjustments,
          colorGrading: effectiveGrading,
          mask,
          maskApplyTo: mask.applyTo ?? 'clip',
          timeSeed: time,
        });
      } else if (clip.type === 'compound' && clip.sequenceId) {
        const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
        if (!seq) continue;
        const nw = Math.min(1280, project.canvas.width);
        const nh = Math.min(720, project.canvas.height);
        const nested = this.getNestedCanvas(seq.id, nw, nh);
        this.renderFrame(
          nested.ctx,
          project,
          localTime * (clip.speed || 1),
          mediaMap,
          nw,
          nh,
          preference,
          seq.id
        );
        gpuLayers.push({
          isDynamicSource: true,
          source: nested.canvas,
          sx: 0,
          sy: 0,
          sw: nw,
          sh: nh,
          cx,
          cy,
          width: kfTransform.width,
          height: kfTransform.height,
          rotationDeg,
          scaleX,
          scaleY,
          alpha: finalAlpha,
          blendMode: clip.blendMode ?? 'normal',
          wipeLeft: fx.wipeLeft,
          wipeUp: fx.wipeUp,
          flashWhite: fx.flashWhite,
          adjustments: clip.adjustments,
          colorGrading: effectiveGrading,
          mask,
          maskApplyTo: mask.applyTo ?? 'clip',
          timeSeed: time,
        });
      } else if (clip.type === 'shape' && clip.shapeStyle) {
        const { canvas, sig } = this.rasterizeShapeLayer(clip, kfTransform.width, kfTransform.height);
        gpuLayers.push({
          cacheKey: sig,
          isDynamicSource: false,
          source: canvas,
          sx: 0,
          sy: 0,
          sw: canvas.width,
          sh: canvas.height,
          cx,
          cy,
          width: canvas.width,
          height: canvas.height,
          rotationDeg,
          scaleX,
          scaleY,
          alpha: finalAlpha,
          blendMode: clip.blendMode ?? 'normal',
          wipeLeft: fx.wipeLeft,
          wipeUp: fx.wipeUp,
          flashWhite: fx.flashWhite,
          adjustments: clip.adjustments,
          colorGrading: effectiveGrading,
          mask,
          maskApplyTo: mask.applyTo ?? 'clip',
          timeSeed: time,
        });
      } else if (clip.type === 'text' && clip.textStyle) {
        const { canvas, sig, isDynamic } = this.rasterizeTextLayer(
          clip,
          kfTransform.width,
          charProgress,
          glitchJitterX
        );
        gpuLayers.push({
          cacheKey: isDynamic ? undefined : sig,
          isDynamicSource: isDynamic,
          source: canvas,
          sx: 0,
          sy: 0,
          sw: canvas.width,
          sh: canvas.height,
          cx,
          cy,
          width: canvas.width,
          height: canvas.height,
          rotationDeg,
          scaleX,
          scaleY,
          alpha: finalAlpha,
          blendMode: clip.blendMode ?? 'normal',
          wipeLeft: fx.wipeLeft,
          wipeUp: fx.wipeUp,
          flashWhite: fx.flashWhite,
          adjustments: clip.adjustments,
          colorGrading: effectiveGrading,
          mask,
          maskApplyTo: mask.applyTo ?? 'clip',
          timeSeed: time,
        });
      }
    }

    return gpuLayers;
  }

  renderFrame(
    ctx: CanvasRenderingContext2D,
    project: ProjectData,
    time: number,
    mediaMap: MediaSourceMap,
    targetWidth?: number,
    targetHeight?: number,
    preference: RendererBackendPreference = 'auto',
    overrideSequenceId?: string | null
  ): void {
    const cw = targetWidth ?? project.canvas.width;
    const ch = targetHeight ?? project.canvas.height;
    const bgColor = project.canvas.backgroundColor || '#000000';
    const desired = resolveBackend(preference, this.caps);

    // Try full multi-layer GPU compositing first when WebGPU or WebGL2 is selected/available
    if (desired === 'webgpu' || desired === 'webgl2') {
      const gpuLayers = this.buildGpuLayers(
        project,
        time,
        mediaMap,
        cw,
        ch,
        preference,
        overrideSequenceId
      );

      if (desired === 'webgpu') {
        if (!this.webgpuProc && this.caps.webgpu) {
          this.webgpuProc = new WebGPUFrameProcessor();
        }
        if (this.webgpuProc?.isReady() && this.webgpuProc.compositeFrame) {
          const gpuCanvas = this.webgpuProc.compositeFrame(gpuLayers, cw, ch, bgColor);
          if (gpuCanvas) {
            this.lastBackendUsed = 'webgpu';
            ctx.save();
            ctx.clearRect(0, 0, cw, ch);
            ctx.drawImage(gpuCanvas, 0, 0, cw, ch);
            ctx.restore();
            return;
          }
        }
      }

      if (!this.webgl2Proc && this.caps.webgl2) {
        this.webgl2Proc = new WebGL2FrameProcessor();
      }
      if (this.webgl2Proc?.isReady() && this.webgl2Proc.compositeFrame) {
        const glCanvas = this.webgl2Proc.compositeFrame(gpuLayers, cw, ch, bgColor);
        if (glCanvas) {
          this.lastBackendUsed = 'webgl2';
          ctx.save();
          ctx.clearRect(0, 0, cw, ch);
          ctx.drawImage(glCanvas, 0, 0, cw, ch);
          ctx.restore();
          return;
        }
      }
    }

    // Canvas2D fallback compositor path
    this.lastBackendUsed = 'canvas2d';
    const activeSeq: NestedSequence | undefined = overrideSequenceId
      ? (project.sequences ?? []).find((s) => s.id === overrideSequenceId)
      : undefined;

    const tracks = activeSeq ? activeSeq.tracks : project.tracks;
    const clips = activeSeq ? activeSeq.clips : project.clips;
    const scaleFactorX = cw / project.canvas.width;
    const scaleFactorY = ch / project.canvas.height;

    ctx.save();
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, cw, ch);

    const hiddenTracks = new Set(tracks.filter((t) => t.hidden).map((t) => t.id));
    const orderedClips = getClipVisibilityOrderFromLists(tracks, clips);

    for (const clip of orderedClips) {
      if (hiddenTracks.has(clip.trackId)) continue;
      if (time < clip.startTime || time > clip.startTime + clip.duration) continue;
      if (!overrideSequenceId && !isClipActiveInMulticam(project, clip.id, time)) continue;

      const localTime = time - clip.startTime;
      const fx = computeClipEffects(clip, localTime, project.canvas.width, project.canvas.height);
      if (fx.alpha <= 0.005) continue;

      const kfTransform = evaluateClipTransformAtTime(clip, localTime);
      const baseGrading = clip.colorGrading ?? createDefaultColorGrading();
      const kfBlur = evaluateKeyframeProperty(clip.keyframes, 'blur', localTime, baseGrading.blur);
      const kfVignette = evaluateKeyframeProperty(clip.keyframes, 'vignette', localTime, baseGrading.vignette);
      const effectiveGrading = {
        ...baseGrading,
        blur: Math.min(20, Math.max(0, kfBlur + fx.dissolveBlurPx)),
        vignette: Math.min(100, Math.max(0, kfVignette)),
      };
      const mask = clip.mask ?? createDefaultMask();

      let animScale = 1;
      let animRot = 0;
      let animX = 0;
      let animY = 0;
      let animAlpha = 1;
      let charProgress = 1;
      let glitchJitterX = 0;

      if (clip.type === 'text' && clip.textStyle?.animation) {
        const anim = computeMotionGraphicAnimation(clip.textStyle.animation, localTime, clip.textStyle.animationDuration);
        animScale = anim.scaleMult;
        animRot = anim.rotDeltaDeg;
        animX = anim.offsetX;
        animY = anim.offsetY;
        animAlpha = anim.alphaMult;
        charProgress = anim.charProgress;
        glitchJitterX = anim.glitchJitterX;
      } else if (clip.type === 'shape' && clip.shapeStyle?.animation) {
        const anim = computeMotionGraphicAnimation(clip.shapeStyle.animation, localTime, clip.shapeStyle.animationDuration);
        animScale = anim.scaleMult;
        animRot = anim.rotDeltaDeg;
        animX = anim.offsetX;
        animY = anim.offsetY;
        animAlpha = anim.alphaMult;
      }

      const finalAlpha = Math.max(0, Math.min(1, fx.alpha * animAlpha));
      if (finalAlpha <= 0.005) continue;

      ctx.save();
      ctx.globalAlpha = finalAlpha;
      ctx.globalCompositeOperation = mapBlendMode(clip.blendMode);

      const cx = (project.canvas.width / 2 + kfTransform.x + fx.offsetX + animX) * scaleFactorX;
      const cy = (project.canvas.height / 2 + kfTransform.y + fx.offsetY + animY) * scaleFactorY;
      ctx.translate(cx, cy);
      ctx.rotate(((kfTransform.rotation + fx.transitionRotation + animRot) * Math.PI) / 180);
      ctx.scale(
        (kfTransform.flipH ? -1 : 1) * kfTransform.scale * fx.transitionScale * animScale * scaleFactorX,
        (kfTransform.flipV ? -1 : 1) * kfTransform.scale * fx.transitionScale * animScale * scaleFactorY
      );

      if (fx.wipeLeft > 0 || fx.wipeUp > 0) {
        const w = kfTransform.width;
        const h = kfTransform.height;
        ctx.beginPath();
        ctx.rect(
          -w / 2 + w * fx.wipeLeft,
          -h / 2 + h * fx.wipeUp,
          Math.max(1, w * (1 - fx.wipeLeft)),
          Math.max(1, h * (1 - fx.wipeUp))
        );
        ctx.clip();
      }

      const drawWithFlash = (
        srcCanvasOrEl: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
        sx: number,
        sy: number,
        sw: number,
        sh: number,
        dx: number,
        dy: number,
        dw: number,
        dh: number,
        cssFilter: string
      ) => {
        if (fx.flashWhite > 0.001) {
          const fw = Math.max(2, Math.min(1920, Math.round(Math.abs(dw * scaleFactorX))));
          const fh = Math.max(2, Math.min(1920, Math.round(Math.abs(dh * scaleFactorY))));
          const flashEntry = this.getOverlayCanvas(`flash:${clip.id}`, fw, fh);
          const fctx = flashEntry.ctx;
          fctx.save();
          fctx.clearRect(0, 0, fw, fh);
          fctx.filter = cssFilter || 'none';
          fctx.drawImage(srcCanvasOrEl, sx, sy, sw, sh, 0, 0, fw, fh);
          fctx.filter = 'none';
          fctx.globalCompositeOperation = 'source-atop';
          fctx.fillStyle = `rgba(255, 255, 255, ${Math.max(0, Math.min(1, fx.flashWhite))})`;
          fctx.fillRect(0, 0, fw, fh);
          fctx.restore();
          ctx.drawImage(flashEntry.canvas, dx, dy, dw, dh);
        } else {
          if (cssFilter) ctx.filter = cssFilter;
          ctx.drawImage(srcCanvasOrEl, sx, sy, sw, sh, dx, dy, dw, dh);
        }
      };

      const { brightness, contrast, saturation } = clip.adjustments;
      const basicFilter =
        brightness !== 100 || contrast !== 100 || saturation !== 100
          ? `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturation}%)`
          : '';

      if (clip.type === 'video' || clip.type === 'image') {
        const sourceEl = mediaMap.get(clip.id) ?? (clip.assetId ? mediaMap.get(clip.assetId) : undefined);
        if (sourceEl) {
          const natW = sourceEl instanceof HTMLVideoElement ? sourceEl.videoWidth : sourceEl.naturalWidth;
          const natH = sourceEl instanceof HTMLVideoElement ? sourceEl.videoHeight : sourceEl.naturalHeight;

          if (natW > 0 && natH > 0) {
            const crop = kfTransform.crop;
            const sx = (crop.left / 100) * natW;
            const sy = (crop.top / 100) * natH;
            const sw = Math.max(1, natW * (1 - (crop.left + crop.right) / 100));
            const sh = Math.max(1, natH * (1 - (crop.top + crop.bottom) / 100));
            const dw = kfTransform.width * (1 - (crop.left + crop.right) / 100);
            const dh = kfTransform.height * (1 - (crop.top + crop.bottom) / 100);

            const needsPipeline =
              needsPixelGrading({
                source: sourceEl,
                sx,
                sy,
                sw,
                sh,
                targetWidth: dw,
                targetHeight: dh,
                adjustments: clip.adjustments,
                colorGrading: effectiveGrading,
                mask,
                timeSeed: time,
              }) || fx.dissolveBlurPx > 0;

            if (needsPipeline) {
              const processed = this.processVisualSourceFallback(
                'canvas2d',
                sourceEl,
                sx,
                sy,
                sw,
                sh,
                Math.min(1920, Math.max(64, dw * scaleFactorX)),
                Math.min(1920, Math.max(64, dh * scaleFactorY)),
                { ...clip, colorGrading: effectiveGrading },
                time
              );
              if (processed) {
                drawWithFlash(processed, 0, 0, processed.width, processed.height, -dw / 2, -dh / 2, dw, dh, '');
              } else {
                drawWithFlash(sourceEl, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh, basicFilter);
              }
            } else {
              drawWithFlash(sourceEl, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh, basicFilter);
            }
          }
        }
      } else if (clip.type === 'compound' && clip.sequenceId) {
        const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
        if (seq) {
          const nw = Math.min(1280, project.canvas.width);
          const nh = Math.min(720, project.canvas.height);
          const nested = this.getNestedCanvas(seq.id, nw, nh);
          this.renderFrame(
            nested.ctx,
            project,
            localTime * (clip.speed || 1),
            mediaMap,
            nw,
            nh,
            preference,
            seq.id
          );
          const dw = kfTransform.width;
          const dh = kfTransform.height;
          const needsPipeline =
            needsPixelGrading({
              source: nested.canvas,
              sx: 0,
              sy: 0,
              sw: nw,
              sh: nh,
              targetWidth: dw,
              targetHeight: dh,
              adjustments: clip.adjustments,
              colorGrading: effectiveGrading,
              mask,
              timeSeed: time,
            }) || fx.dissolveBlurPx > 0;
          if (needsPipeline) {
            const processed = this.processVisualSourceFallback(
              'canvas2d',
              nested.canvas,
              0,
              0,
              nw,
              nh,
              Math.min(1920, Math.max(64, dw * scaleFactorX)),
              Math.min(1920, Math.max(64, dh * scaleFactorY)),
              { ...clip, colorGrading: effectiveGrading },
              time
            );
            const finalSrc = processed ?? nested.canvas;
            drawWithFlash(finalSrc, 0, 0, finalSrc.width, finalSrc.height, -dw / 2, -dh / 2, dw, dh, '');
          } else {
            drawWithFlash(nested.canvas, 0, 0, nw, nh, -dw / 2, -dh / 2, dw, dh, basicFilter);
          }
        }
      } else if (clip.type === 'shape' && clip.shapeStyle) {
        const { canvas } = this.rasterizeShapeLayer(clip, kfTransform.width, kfTransform.height);
        const needsPipeline =
          needsPixelGrading({
            source: canvas,
            sx: 0,
            sy: 0,
            sw: canvas.width,
            sh: canvas.height,
            targetWidth: canvas.width,
            targetHeight: canvas.height,
            adjustments: clip.adjustments,
            colorGrading: effectiveGrading,
            mask,
            timeSeed: time,
          }) || fx.dissolveBlurPx > 0;
        if (needsPipeline) {
          const processed = this.processVisualSourceFallback(
            'canvas2d',
            canvas,
            0,
            0,
            canvas.width,
            canvas.height,
            Math.min(1920, Math.max(16, canvas.width * scaleFactorX)),
            Math.min(1920, Math.max(16, canvas.height * scaleFactorY)),
            { ...clip, colorGrading: effectiveGrading },
            time
          );
          const finalSrc = processed ?? canvas;
          drawWithFlash(
            finalSrc,
            0,
            0,
            finalSrc.width,
            finalSrc.height,
            -canvas.width / 2,
            -canvas.height / 2,
            canvas.width,
            canvas.height,
            ''
          );
        } else {
          drawWithFlash(
            canvas,
            0,
            0,
            canvas.width,
            canvas.height,
            -canvas.width / 2,
            -canvas.height / 2,
            canvas.width,
            canvas.height,
            basicFilter
          );
        }
      } else if (clip.type === 'text' && clip.textStyle) {
        const { canvas } = this.rasterizeTextLayer(clip, kfTransform.width, charProgress, glitchJitterX);
        const needsPipeline =
          needsPixelGrading({
            source: canvas,
            sx: 0,
            sy: 0,
            sw: canvas.width,
            sh: canvas.height,
            targetWidth: canvas.width,
            targetHeight: canvas.height,
            adjustments: clip.adjustments,
            colorGrading: effectiveGrading,
            mask,
            timeSeed: time,
          }) || fx.dissolveBlurPx > 0;
        if (needsPipeline) {
          const processed = this.processVisualSourceFallback(
            'canvas2d',
            canvas,
            0,
            0,
            canvas.width,
            canvas.height,
            Math.min(1920, Math.max(16, canvas.width * scaleFactorX)),
            Math.min(1920, Math.max(16, canvas.height * scaleFactorY)),
            { ...clip, colorGrading: effectiveGrading },
            time
          );
          const finalSrc = processed ?? canvas;
          drawWithFlash(
            finalSrc,
            0,
            0,
            finalSrc.width,
            finalSrc.height,
            -canvas.width / 2,
            -canvas.height / 2,
            canvas.width,
            canvas.height,
            ''
          );
        } else {
          drawWithFlash(
            canvas,
            0,
            0,
            canvas.width,
            canvas.height,
            -canvas.width / 2,
            -canvas.height / 2,
            canvas.width,
            canvas.height,
            basicFilter
          );
        }
      }

      ctx.restore();
    }

    ctx.restore();
  }

  dispose(): void {
    this.webgpuProc?.dispose();
    this.webgl2Proc?.dispose();
    this.canvas2dProc?.dispose();
    for (const entry of this.nestedCanvases.values()) {
      entry.canvas.width = 1;
      entry.canvas.height = 1;
    }
    this.nestedCanvases.clear();
    for (const entry of this.overlayCanvases.values()) {
      entry.canvas.width = 1;
      entry.canvas.height = 1;
    }
    this.overlayCanvases.clear();
  }
}

export const sharedHybridCompositor = new HybridCompositor();
