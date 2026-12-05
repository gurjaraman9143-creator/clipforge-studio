import type {
  BlendMode,
  ClipAdjustments,
  ClipMask,
  ColorGradingConfig,
  MaskApplyMode,
  RendererBackendPreference,
} from '../../types/editor';

export type ActiveRendererBackend = 'webgpu' | 'webgl2' | 'canvas2d';

export interface GpuCapabilities {
  webgpu: boolean;
  webgl2: boolean;
  canvas2d: boolean;
  preferred: ActiveRendererBackend;
  adapterInfo?: string;
}

export interface ClipRenderProcessParams {
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  targetWidth: number;
  targetHeight: number;
  adjustments: ClipAdjustments;
  colorGrading: ColorGradingConfig;
  mask: ClipMask;
  timeSeed: number;
}

export interface GpuCompositeLayer {
  cacheKey?: string;
  isDynamicSource?: boolean;
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Center position in target output pixels */
  cx: number;
  /** Center position in target output pixels */
  cy: number;
  /** Unscaled logical width in output pixels (before scaleX) */
  width: number;
  /** Unscaled logical height in output pixels (before scaleY) */
  height: number;
  rotationDeg: number;
  scaleX: number;
  scaleY: number;
  alpha: number;
  blendMode: BlendMode;
  wipeLeft: number;
  wipeUp: number;
  flashWhite?: number;
  adjustments: ClipAdjustments;
  colorGrading: ColorGradingConfig;
  mask: ClipMask;
  maskApplyTo?: MaskApplyMode;
  timeSeed: number;
}

export interface GpuMemoryStats {
  cachedTextures: number;
  pooledTargets: number;
}

export interface GpuFrameProcessor {
  readonly backend: ActiveRendererBackend;
  isReady(): boolean;
  processClip(params: ClipRenderProcessParams): HTMLCanvasElement | null;
  compositeFrame?(
    layers: GpuCompositeLayer[],
    targetWidth: number,
    targetHeight: number,
    backgroundColor: string
  ): HTMLCanvasElement | null;
  getMemoryStats?(): GpuMemoryStats;
  dispose(): void;
}

export function resolveBackend(
  preference: RendererBackendPreference,
  caps: GpuCapabilities
): ActiveRendererBackend {
  if (preference === 'canvas2d') return 'canvas2d';
  if (preference === 'webgl2') return caps.webgl2 ? 'webgl2' : 'canvas2d';
  if (preference === 'webgpu') {
    if (caps.webgpu) return 'webgpu';
    if (caps.webgl2) return 'webgl2';
    return 'canvas2d';
  }
  return caps.preferred;
}

export function blendModeToInt(mode?: BlendMode): number {
  switch (mode) {
    case 'multiply': return 1;
    case 'screen': return 2;
    case 'overlay': return 3;
    case 'darken': return 4;
    case 'lighten': return 5;
    case 'color-dodge': return 6;
    default: return 0;
  }
}

export function maskApplyModeToInt(mode?: MaskApplyMode): number {
  switch (mode) {
    case 'grade-only': return 1;
    case 'blur-outside': return 2;
    default: return 0;
  }
}

export function parseCssHexColor(hex: string): [number, number, number] {
  const clean = (hex || '#000000').replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0');
  return [
    (parseInt(full.slice(0, 2), 16) || 0) / 255,
    (parseInt(full.slice(2, 4), 16) || 0) / 255,
    (parseInt(full.slice(4, 6), 16) || 0) / 255,
  ];
}
