import { buildCurveLut } from '../../utils/keyframes';
import type { LutPresetId } from '../../types/editor';
import {
  blendModeToInt,
  maskApplyModeToInt,
  parseCssHexColor,
  type ClipRenderProcessParams,
  type GpuCompositeLayer,
  type GpuFrameProcessor,
  type GpuMemoryStats,
} from './types';

const LAYER_WGSL = /* wgsl */ `
struct LayerUniforms {
  srcRect: vec4<f32>,      // sx, sy, sw, sh normalized
  texelLut: vec4<f32>,     // texelX, texelY, lutPreset, useLut3d
  canvasLayer: vec4<f32>,  // canvasW, canvasH, layerCenterX, layerCenterY
  sizeScale: vec4<f32>,    // layerW, layerH, scaleX, scaleY
  rotWipe: vec4<f32>,      // cosTheta, sinTheta, wipeLeft, wipeUp
  flags: vec4<f32>,        // flashWhite, singlePass, 0, 0
  adj: vec4<f32>,          // brightness, contrast, saturation, 1
  gradeA: vec4<f32>,       // exposure, highlights, shadows, temperature
  gradeB: vec4<f32>,       // tint, blur, sharpen, vignette
  fx: vec4<f32>,           // glow, filmGrain, chromaticAberration, timeSeed
  lift: vec4<f32>,
  gamma: vec4<f32>,
  gain: vec4<f32>,
  keyA: vec4<f32>,
  keyB: vec4<f32>,
  maskA: vec4<f32>,
  maskB: vec4<f32>,        // mw, mh, featherNorm, applyMode
};

@group(0) @binding(0) var uSampler: sampler;
@group(0) @binding(1) var uTex: texture_2d<f32>;
@group(0) @binding(2) var uCurveTex: texture_2d<f32>;
@group(0) @binding(3) var uLut3d: texture_3d<f32>;
@group(0) @binding(4) var<uniform> u: LayerUniforms;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> VSOut {
  var positions = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, 1.0)
  );
  var out: VSOut;
  let p = positions[idx];
  out.pos = vec4<f32>(p, 0.0, 1.0);
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, 1.0 - (p.y * 0.5 + 0.5));
  return out;
}

fn sampleSrc(uv: vec2<f32>) -> vec4<f32> {
  let suv = clamp(u.srcRect.xy + uv * u.srcRect.zw, vec2<f32>(0.0), vec2<f32>(1.0));
  return textureSampleLevel(uTex, uSampler, suv, 0.0);
}

fn applyBuiltinLut(c: vec3<f32>, preset: i32) -> vec3<f32> {
  if (preset == 0) { return c; }
  let lum = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (preset == 3) {
    let m = clamp((lum - 0.5) * 1.24 + 0.5, 0.0, 1.0);
    return vec3<f32>(m, m, m);
  }
  if (preset == 1) {
    let sh = max(0.0, 1.0 - lum * 1.6);
    let hi = max(0.0, (lum - 0.35) * 1.4);
    return clamp(vec3<f32>(
      c.r + hi * 0.14 - sh * 0.08,
      c.g + sh * 0.04 + hi * 0.02,
      c.b + sh * 0.14 - hi * 0.11
    ), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (preset == 2) {
    return clamp(vec3<f32>(
      (c.r - 0.5) * 1.10 + 0.55,
      (c.g - 0.5) * 1.07 + 0.52,
      (c.b - 0.5) * 1.04 + 0.45
    ), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (preset == 4) {
    let desat = mix(c, vec3<f32>(lum), 0.45);
    return clamp((desat - 0.5) * 1.32 + 0.5, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (preset == 5) {
    let sat = mix(vec3<f32>(lum), c, 1.32);
    return clamp((sat - 0.5) * 1.08 + 0.5, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return c;
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  var localUv = in.uv;
  if (u.flags.y < 0.5) {
    let screenPos = in.uv * u.canvasLayer.xy;
    let delta = screenPos - u.canvasLayer.zw;
    let c = u.rotWipe.x;
    let s = u.rotWipe.y;
    let unrotated = vec2<f32>(delta.x * c + delta.y * s, -delta.x * s + delta.y * c);
    let unscaled = unrotated / u.sizeScale.zw;
    localUv = unscaled / u.sizeScale.xy + 0.5;
  }

  if (localUv.x < u.rotWipe.z || localUv.x > 1.0 || localUv.y < u.rotWipe.w || localUv.y > 1.0) {
    return vec4<f32>(0.0);
  }

  let base = sampleSrc(localUv);
  let origCol = base.rgb;
  var col = origCol;
  var alpha = base.a;
  if (alpha <= 0.001) {
    return vec4<f32>(0.0);
  }

  let blurAmt = u.gradeB.y;
  let sharpAmt = u.gradeB.z;
  let glowAmt = u.fx.x;
  let maskApplyMode = i32(u.maskB.w + 0.5);

  var avgSample = origCol;
  if (blurAmt > 0.01 || glowAmt > 0.01 || sharpAmt > 0.01 || (u.maskA.x > 0.5 && maskApplyMode == 2)) {
    var effectiveBlur = blurAmt;
    if (u.maskA.x > 0.5 && maskApplyMode == 2) {
      effectiveBlur = max(blurAmt, 8.0);
    }
    let rPx = max(1.0, effectiveBlur * 0.55);
    let off = u.texelLut.xy * rPx;
    avgSample = (
      sampleSrc(localUv + vec2<f32>(-off.x, -off.y)).rgb +
      sampleSrc(localUv + vec2<f32>(0.0, -off.y)).rgb +
      sampleSrc(localUv + vec2<f32>(off.x, -off.y)).rgb +
      sampleSrc(localUv + vec2<f32>(-off.x, 0.0)).rgb +
      origCol +
      sampleSrc(localUv + vec2<f32>(off.x, 0.0)).rgb +
      sampleSrc(localUv + vec2<f32>(-off.x, off.y)).rgb +
      sampleSrc(localUv + vec2<f32>(0.0, off.y)).rgb +
      sampleSrc(localUv + vec2<f32>(off.x, off.y)).rgb
    ) / 9.0;

    if (blurAmt > 0.01) {
      col = mix(col, avgSample, clamp(blurAmt / 8.0, 0.0, 1.0));
    }
    if (sharpAmt > 0.01) {
      col = clamp(col + (col - avgSample) * sharpAmt * 1.2, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    if (glowAmt > 0.01) {
      let bright = max(vec3<f32>(0.0), avgSample - 0.35) * 1.4;
      col = 1.0 - (1.0 - col) * (1.0 - clamp(bright * glowAmt * 0.75, vec3<f32>(0.0), vec3<f32>(0.85)));
    }
  }

  if (u.fx.z > 0.001) {
    let shift = u.fx.z * 0.008;
    col.r = sampleSrc(localUv + vec2<f32>(shift, 0.0)).r;
    col.b = sampleSrc(localUv - vec2<f32>(shift, 0.0)).b;
  }

  col *= u.adj.x;
  col = (col - 0.5) * u.adj.y + 0.5;
  let lumAdj = dot(col, vec3<f32>(0.2126, 0.7152, 0.0722));
  col = mix(vec3<f32>(lumAdj), col, u.adj.z);

  let expMult = pow(2.0, u.gradeA.x);
  let temp = u.gradeA.w;
  let tint = u.gradeB.x;
  col = col * expMult + vec3<f32>(temp - tint * 0.35, tint * 0.7, -temp - tint * 0.35);

  let lum = dot(col, vec3<f32>(0.2126, 0.7152, 0.0722));
  let shW = max(0.0, 1.0 - lum * 2.0);
  let hiW = max(0.0, (lum - 0.5) * 2.0);
  col += vec3<f32>(u.gradeA.z * 0.28 * shW + u.gradeA.y * 0.28 * hiW);

  let liftShift = (u.lift.rgb + u.lift.a) * 0.22;
  let gainMult = 1.0 + (u.gain.rgb + u.gain.a) * 0.45;
  let gammaPow = pow(vec3<f32>(2.0), -(u.gamma.rgb + u.gamma.a) * 0.55);
  col = pow(clamp((col + liftShift) * gainMult, vec3<f32>(0.0), vec3<f32>(1.0)), gammaPow);

  // 1D Curve Texture lookup
  let cr = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(col.r, 0.125), 0.0).r;
  let cg = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(col.g, 0.375), 0.0).g;
  let cb = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(col.b, 0.625), 0.0).b;
  col.r = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(cr, 0.875), 0.0).r;
  col.g = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(cg, 0.875), 0.0).r;
  col.b = textureSampleLevel(uCurveTex, uSampler, vec2<f32>(cb, 0.875), 0.0).r;

  if (u.texelLut.w > 0.5) {
    col = textureSampleLevel(uLut3d, uSampler, clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), 0.0).rgb;
  } else {
    col = applyBuiltinLut(col, i32(u.texelLut.z + 0.5));
  }

  if (u.keyA.x > 0.5) {
    let dist = distance(col, u.keyA.yzw);
    alpha *= clamp((dist - u.keyB.x) / max(0.01, u.keyB.y), 0.0, 1.0);
  }

  let centered = localUv * 2.0 - 1.0;
  if (u.gradeB.w > 0.001) {
    let vig = max(0.08, 1.0 - dot(centered, centered) * 0.48 * u.gradeB.w);
    col *= vig;
  }

  if (u.fx.y > 0.001) {
    let n = fract(sin(dot(localUv * 1000.0, vec2<f32>(12.9898, 78.233)) + u.fx.w) * 43758.5453) - 0.5;
    col += n * u.fx.y * 0.16;
  }

  if (u.flags.x > 0.001) {
    col = mix(col, vec3<f32>(1.0), clamp(u.flags.x, 0.0, 1.0));
  }

  if (u.maskA.x > 0.5) {
    let dvec = abs(centered - u.maskA.yz) / max(vec2<f32>(0.05), u.maskB.xy);
    var d = max(dvec.x, dvec.y);
    if (u.maskA.x > 1.5) {
      d = length(dvec);
    }
    let f = max(0.005, u.maskB.z);
    var ma = 1.0 - clamp((d - (1.0 - f)) / f, 0.0, 1.0);
    if (u.maskA.w > 0.5) { ma = 1.0 - ma; }
    if (maskApplyMode == 1) {
      col = mix(origCol, col, ma);
    } else if (maskApplyMode == 2) {
      let blurredOutside = avgSample * 0.88;
      col = mix(blurredOutside, col, ma);
    } else {
      alpha *= ma;
    }
  }

  return vec4<f32>(clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(alpha, 0.0, 1.0));
}
`;

const BLEND_WGSL = /* wgsl */ `
struct BlendUniforms {
  params: vec4<f32>, // alpha, blendMode, 0, 0
};

@group(0) @binding(0) var uSampler: sampler;
@group(0) @binding(1) var uDstTex: texture_2d<f32>;
@group(0) @binding(2) var uSrcTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> b: BlendUniforms;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> VSOut {
  var positions = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, 1.0)
  );
  var out: VSOut;
  let p = positions[idx];
  out.pos = vec4<f32>(p, 0.0, 1.0);
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, 1.0 - (p.y * 0.5 + 0.5));
  return out;
}

fn blendRgb(dst: vec3<f32>, src: vec3<f32>, mode: i32) -> vec3<f32> {
  if (mode == 1) { return dst * src; }
  if (mode == 2) { return 1.0 - (1.0 - dst) * (1.0 - src); }
  if (mode == 3) {
    return mix(
      2.0 * dst * src,
      1.0 - 2.0 * (1.0 - dst) * (1.0 - src),
      step(vec3<f32>(0.5), dst)
    );
  }
  if (mode == 4) { return min(dst, src); }
  if (mode == 5) { return max(dst, src); }
  if (mode == 6) {
    return min(vec3<f32>(1.0), dst / max(vec3<f32>(0.004), 1.0 - src));
  }
  return src;
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  let dst = textureSampleLevel(uDstTex, uSampler, in.uv, 0.0);
  let src = textureSampleLevel(uSrcTex, uSampler, in.uv, 0.0);
  let sa = clamp(src.a * b.params.x, 0.0, 1.0);
  if (sa <= 0.0005) {
    return dst;
  }
  let blended = blendRgb(dst.rgb, src.rgb, i32(b.params.y + 0.5));
  let outRgb = mix(dst.rgb, blended, sa);
  let outA = sa + dst.a * (1.0 - sa);
  return vec4<f32>(clamp(outRgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(outA, 0.0, 1.0));
}
`;

const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var uSampler: sampler;
@group(0) @binding(1) var uTex: texture_2d<f32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> VSOut {
  var positions = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, 1.0)
  );
  var out: VSOut;
  let p = positions[idx];
  out.pos = vec4<f32>(p, 0.0, 1.0);
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, 1.0 - (p.y * 0.5 + 0.5));
  return out;
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(uTex, uSampler, in.uv, 0.0);
}
`;

function presetToInt(preset: LutPresetId): number {
  switch (preset) {
    case 'cinematic-teal-orange': return 1;
    case 'kodak-warm': return 2;
    case 'noir-bw': return 3;
    case 'bleach-bypass': return 4;
    case 'vibrant-pop': return 5;
    default: return 0;
  }
}

interface GPUTextureLike {
  createView(): unknown;
  destroy(): void;
}

interface GPUBufferLike {
  destroy(): void;
}

interface GPUDeviceLike {
  createShaderModule(desc: { code: string }): unknown;
  createRenderPipeline(desc: unknown): unknown;
  createSampler(desc: unknown): unknown;
  createBuffer(desc: unknown): GPUBufferLike;
  createTexture(desc: unknown): GPUTextureLike;
  createBindGroup(desc: unknown): unknown;
  createCommandEncoder(): {
    beginRenderPass(desc: unknown): {
      setPipeline(p: unknown): void;
      setBindGroup(i: number, bg: unknown): void;
      draw(v: number): void;
      end(): void;
    };
    finish(): unknown;
  };
  queue: {
    writeBuffer(buf: unknown, offset: number, data: BufferSource): void;
    writeTexture(dst: unknown, data: BufferSource, dataLayout: unknown, size: [number, number, number]): void;
    copyExternalImageToTexture(src: unknown, dst: unknown, size: [number, number]): void;
    submit(cmds: unknown[]): void;
  };
  lost: Promise<unknown>;
  destroy(): void;
}

interface PooledRenderTarget {
  tex: GPUTextureLike;
  width: number;
  height: number;
}

interface CachedStaticTexture {
  tex: GPUTextureLike;
  width: number;
  height: number;
  lastUsed: number;
}

interface DynamicTextureSlot {
  tex: GPUTextureLike;
  width: number;
  height: number;
}

const MAX_STATIC_TEXTURE_CACHE = 48;

export class WebGPUFrameProcessor implements GpuFrameProcessor {
  readonly backend = 'webgpu' as const;
  private canvas: HTMLCanvasElement;
  private device: GPUDeviceLike | null = null;
  private ctx: { configure(cfg: unknown): void; getCurrentTexture(): { createView(): unknown } } | null = null;
  private layerPipeline: unknown = null;
  private blendPipeline: unknown = null;
  private blitPipeline: unknown = null;
  private sampler: unknown = null;

  private layerUniformPool: GPUBufferLike[] = [];
  private blendUniformPool: GPUBufferLike[] = [];
  private dynamicTexPool: DynamicTextureSlot[] = [];
  private curveTexPool: GPUTextureLike[] = [];
  private staticTexCache = new Map<string, CachedStaticTexture>();
  private useTick = 0;

  private identityLut3dTex: GPUTextureLike | null = null;
  private customLut3dTex: GPUTextureLike | null = null;
  private lastLutKey = '';

  private sceneTargets: [PooledRenderTarget | null, PooledRenderTarget | null] = [null, null];
  private layerTarget: PooledRenderTarget | null = null;

  private format = 'bgra8unorm';
  private ready = false;
  private initPromise: Promise<boolean> | null = null;

  constructor() {
    this.canvas = document.createElement('canvas');
    void this.initAsync();
  }

  async initAsync(): Promise<boolean> {
    if (this.ready) return true;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        const navGpu = (navigator as unknown as {
          gpu?: {
            requestAdapter(): Promise<{ requestDevice(): Promise<GPUDeviceLike> } | null>;
            getPreferredCanvasFormat?(): string;
          };
        }).gpu;
        if (!navGpu) return false;
        const adapter = await navGpu.requestAdapter();
        if (!adapter) return false;
        const device = await adapter.requestDevice();
        const ctx = this.canvas.getContext('webgpu') as unknown as {
          configure(cfg: unknown): void;
          getCurrentTexture(): { createView(): unknown };
        } | null;
        if (!ctx) return false;

        this.format = navGpu.getPreferredCanvasFormat?.() || 'bgra8unorm';
        this.device = device;
        this.ctx = ctx;

        device.lost?.then(() => {
          this.ready = false;
          this.initPromise = null;
        });

        const layerMod = device.createShaderModule({ code: LAYER_WGSL });
        const blendMod = device.createShaderModule({ code: BLEND_WGSL });
        const blitMod = device.createShaderModule({ code: BLIT_WGSL });

      this.layerPipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: layerMod, entryPoint: 'vsMain' },
        fragment: {
          module: layerMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format }],
        },
        primitive: { topology: 'triangle-strip' },
      });

      this.blendPipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: blendMod, entryPoint: 'vsMain' },
        fragment: {
          module: blendMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format }],
        },
        primitive: { topology: 'triangle-strip' },
      });

      this.blitPipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: blitMod, entryPoint: 'vsMain' },
        fragment: {
          module: blitMod,
          entryPoint: 'fsMain',
          targets: [{ format: this.format }],
        },
        primitive: { topology: 'triangle-strip' },
      });

      this.sampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
      });

      // 1x1x1 placeholder 3D LUT texture
      this.identityLut3dTex = device.createTexture({
        size: [1, 1, 1],
        dimension: '3d',
        format: 'rgba8unorm',
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
      device.queue.writeTexture(
        { texture: this.identityLut3dTex },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4, rowsPerImage: 1 },
        [1, 1, 1]
      );

      ctx.configure({
        device,
        format: this.format,
        alphaMode: 'premultiplied',
      });

      this.ready = true;
      return true;
    } catch {
      this.ready = false;
      return false;
    }
    })();
    const result = await this.initPromise;
    if (!result) {
      this.initPromise = null;
    }
    return result;
  }

  isReady(): boolean {
    return this.ready && Boolean(this.device && this.ctx && this.layerPipeline && this.blendPipeline && this.blitPipeline);
  }

  getMemoryStats(): GpuMemoryStats {
    return {
      cachedTextures: this.staticTexCache.size + this.dynamicTexPool.length,
      pooledTargets:
        (this.sceneTargets[0] ? 1 : 0) +
        (this.sceneTargets[1] ? 1 : 0) +
        (this.layerTarget ? 1 : 0),
    };
  }

  private ensureRenderTarget(
    device: GPUDeviceLike,
    existing: PooledRenderTarget | null,
    width: number,
    height: number
  ): PooledRenderTarget {
    if (existing && existing.width === width && existing.height === height) {
      return existing;
    }
    existing?.tex.destroy();
    const tex = device.createTexture({
      size: [width, height, 1],
      format: this.format,
      usage: 0x04 | 0x10, // TEXTURE_BINDING | RENDER_ATTACHMENT
    });
    return { tex, width, height };
  }

  private ensureLayerUniformBuffer(device: GPUDeviceLike, idx: number): GPUBufferLike {
    while (this.layerUniformPool.length <= idx) {
      this.layerUniformPool.push(
        device.createBuffer({
          size: 320, // 17 vec4 = 272 bytes rounded to 320
          usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
        })
      );
    }
    return this.layerUniformPool[idx];
  }

  private ensureBlendUniformBuffer(device: GPUDeviceLike, idx: number): GPUBufferLike {
    while (this.blendUniformPool.length <= idx) {
      this.blendUniformPool.push(
        device.createBuffer({
          size: 16,
          usage: 0x0040 | 0x0008,
        })
      );
    }
    return this.blendUniformPool[idx];
  }

  private ensureCurveTexture(device: GPUDeviceLike, idx: number): GPUTextureLike {
    while (this.curveTexPool.length <= idx) {
      this.curveTexPool.push(
        device.createTexture({
          size: [256, 4, 1],
          format: 'rgba8unorm',
          usage: 0x04 | 0x02,
        })
      );
    }
    return this.curveTexPool[idx];
  }

  private uploadCurveData(device: GPUDeviceLike, tex: GPUTextureLike, g: ClipRenderProcessParams['colorGrading']): void {
    const rC = buildCurveLut(g.curves.red);
    const gC = buildCurveLut(g.curves.green);
    const bC = buildCurveLut(g.curves.blue);
    const mC = buildCurveLut(g.curves.master);
    const curveBuf = new Uint8Array(256 * 4 * 4);
    for (let x = 0; x < 256; x++) {
      curveBuf[(0 * 256 + x) * 4] = rC[x];
      curveBuf[(1 * 256 + x) * 4 + 1] = gC[x];
      curveBuf[(2 * 256 + x) * 4 + 2] = bC[x];
      curveBuf[(3 * 256 + x) * 4] = mC[x];
      curveBuf[(0 * 256 + x) * 4 + 3] = 255;
      curveBuf[(1 * 256 + x) * 4 + 3] = 255;
      curveBuf[(2 * 256 + x) * 4 + 3] = 255;
      curveBuf[(3 * 256 + x) * 4 + 3] = 255;
    }
    device.queue.writeTexture(
      { texture: tex },
      curveBuf,
      { bytesPerRow: 256 * 4, rowsPerImage: 4 },
      [256, 4, 1]
    );
  }

  private obtainSourceTexture(
    device: GPUDeviceLike,
    source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
    srcW: number,
    srcH: number,
    slotIdx: number,
    cacheKey?: string,
    isDynamic?: boolean
  ): GPUTextureLike | null {
    if (!isDynamic && cacheKey) {
      const hit = this.staticTexCache.get(cacheKey);
      if (hit && hit.width === srcW && hit.height === srcH) {
        hit.lastUsed = ++this.useTick;
        return hit.tex;
      }
      if (hit) {
        hit.tex.destroy();
        this.staticTexCache.delete(cacheKey);
      }
      if (this.staticTexCache.size >= MAX_STATIC_TEXTURE_CACHE) {
        let oldestKey: string | null = null;
        let oldestTick = Infinity;
        for (const [k, entry] of this.staticTexCache.entries()) {
          if (entry.lastUsed < oldestTick) {
            oldestTick = entry.lastUsed;
            oldestKey = k;
          }
        }
        if (oldestKey) {
          this.staticTexCache.get(oldestKey)?.tex.destroy();
          this.staticTexCache.delete(oldestKey);
        }
      }
      const tex = device.createTexture({
        size: [srcW, srcH, 1],
        format: 'rgba8unorm',
        usage: 0x04 | 0x02 | 0x10,
      });
      try {
        device.queue.copyExternalImageToTexture({ source }, { texture: tex }, [srcW, srcH]);
        this.staticTexCache.set(cacheKey, { tex, width: srcW, height: srcH, lastUsed: ++this.useTick });
        return tex;
      } catch {
        tex.destroy();
        return null;
      }
    }

    while (this.dynamicTexPool.length <= slotIdx) {
      const tex = device.createTexture({
        size: [srcW, srcH, 1],
        format: 'rgba8unorm',
        usage: 0x04 | 0x02 | 0x10,
      });
      this.dynamicTexPool.push({ tex, width: srcW, height: srcH });
    }
    const slot = this.dynamicTexPool[slotIdx];
    if (slot.width !== srcW || slot.height !== srcH) {
      slot.tex.destroy();
      slot.tex = device.createTexture({
        size: [srcW, srcH, 1],
        format: 'rgba8unorm',
        usage: 0x04 | 0x02 | 0x10,
      });
      slot.width = srcW;
      slot.height = srcH;
    }

    try {
      device.queue.copyExternalImageToTexture({ source }, { texture: slot.tex }, [srcW, srcH]);
      return slot.tex;
    } catch {
      return null;
    }
  }

  private resolveLut3dTexture(
    device: GPUDeviceLike,
    g: ClipRenderProcessParams['colorGrading']
  ): { tex: GPUTextureLike; enabled: number } {
    if (g.lutPreset === 'custom' && g.customLutSize && g.customLutData && g.customLutSize > 1) {
      const sz = g.customLutSize;
      const key = `${g.customLutName || 'custom'}_${sz}_${g.customLutData.length}`;
      if (g.customLutData.length >= sz * sz * sz * 3) {
        if (!this.customLut3dTex || this.lastLutKey !== key) {
          this.customLut3dTex?.destroy();
          this.customLut3dTex = device.createTexture({
            size: [sz, sz, sz],
            dimension: '3d',
            format: 'rgba8unorm',
            usage: 0x04 | 0x02,
          });
          const rgba = new Uint8Array(sz * sz * sz * 4);
          for (let i = 0, j = 0; i < sz * sz * sz; i++, j += 3) {
            rgba[i * 4] = Math.round(Math.max(0, Math.min(1, g.customLutData[j])) * 255);
            rgba[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, g.customLutData[j + 1])) * 255);
            rgba[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, g.customLutData[j + 2])) * 255);
            rgba[i * 4 + 3] = 255;
          }
          device.queue.writeTexture(
            { texture: this.customLut3dTex },
            rgba,
            { bytesPerRow: sz * 4, rowsPerImage: sz },
            [sz, sz, sz]
          );
          this.lastLutKey = key;
        }
        return { tex: this.customLut3dTex, enabled: 1 };
      }
    }
    return { tex: this.identityLut3dTex!, enabled: 0 };
  }

  compositeFrame(
    layers: GpuCompositeLayer[],
    targetWidth: number,
    targetHeight: number,
    backgroundColor: string
  ): HTMLCanvasElement | null {
    if (!this.isReady() || !this.device || !this.ctx || !this.identityLut3dTex) {
      return null;
    }
    const device = this.device;

    const w = Math.max(2, Math.min(4096, Math.round(targetWidth)));
    const h = Math.max(2, Math.min(4096, Math.round(targetHeight)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx.configure({
        device,
        format: this.format,
        alphaMode: 'premultiplied',
      });
    }

    this.sceneTargets[0] = this.ensureRenderTarget(device, this.sceneTargets[0], w, h);
    this.sceneTargets[1] = this.ensureRenderTarget(device, this.sceneTargets[1], w, h);
    this.layerTarget = this.ensureRenderTarget(device, this.layerTarget, w, h);

    const t0 = this.sceneTargets[0]!;
    const t1 = this.sceneTargets[1]!;
    const lt = this.layerTarget!;
    const targets: [PooledRenderTarget, PooledRenderTarget] = [t0, t1];
    let readIdx: 0 | 1 = 0;

    const [bgR, bgG, bgB] = parseCssHexColor(backgroundColor);
    const encoder = device.createCommandEncoder();

    // Clear initial scene target
    {
      const clearPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targets[readIdx].tex.createView(),
            clearValue: { r: bgR, g: bgG, b: bgB, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      clearPass.end();
    }

    const layerLayout = (this.layerPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0);
    const blendLayout = (this.blendPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0);

    let slotIdx = 0;
    for (const layer of layers) {
      const srcW =
        layer.source instanceof HTMLVideoElement
          ? layer.source.videoWidth
          : layer.source instanceof HTMLImageElement
          ? layer.source.naturalWidth
          : layer.source.width;
      const srcH =
        layer.source instanceof HTMLVideoElement
          ? layer.source.videoHeight
          : layer.source instanceof HTMLImageElement
          ? layer.source.naturalHeight
          : layer.source.height;
      if (!srcW || !srcH || layer.width <= 0 || layer.height <= 0 || layer.alpha <= 0.004) {
        continue;
      }

      const sourceTex = this.obtainSourceTexture(
        device,
        layer.source,
        srcW,
        srcH,
        slotIdx,
        layer.cacheKey,
        layer.isDynamicSource
      );
      if (!sourceTex) return null;

      const g = layer.colorGrading;
      const curveTex = this.ensureCurveTexture(device, slotIdx);
      this.uploadCurveData(device, curveTex, g);
      const lut3d = this.resolveLut3dTexture(device, g);

      const rad = (layer.rotationDeg * Math.PI) / 180;
      const [kr, kg, kb] = parseCssHexColor(g.chromaKey.color);
      const m = layer.mask;
      const shapeNum = m.shape === 'rect' ? 1 : m.shape === 'ellipse' ? 2 : 0;
      const sxSafe = Math.abs(layer.scaleX) < 0.001 ? 0.001 : layer.scaleX;
      const sySafe = Math.abs(layer.scaleY) < 0.001 ? 0.001 : layer.scaleY;

      const layerUniformBuf = this.ensureLayerUniformBuffer(device, slotIdx);
      const layerUniforms = new Float32Array([
        layer.sx / srcW, layer.sy / srcH, layer.sw / srcW, layer.sh / srcH,
        1 / Math.max(1, layer.width * Math.abs(sxSafe)),
        1 / Math.max(1, layer.height * Math.abs(sySafe)),
        presetToInt(g.lutPreset),
        lut3d.enabled,
        w, h, layer.cx, layer.cy,
        layer.width, layer.height, sxSafe, sySafe,
        Math.cos(rad), Math.sin(rad), layer.wipeLeft, layer.wipeUp,
        layer.flashWhite ?? 0, 0, 0, 0,
        layer.adjustments.brightness / 100, layer.adjustments.contrast / 100, layer.adjustments.saturation / 100, 1,
        g.exposure / 50, g.highlights / 100, g.shadows / 100, (g.temperature / 100) * 0.22,
        (g.tint / 100) * 0.2, g.blur, g.sharpen / 100, g.vignette / 100,
        g.glow / 100, g.filmGrain / 100, g.chromaticAberration / 100, layer.timeSeed,
        g.wheels.lift.r, g.wheels.lift.g, g.wheels.lift.b, g.wheels.lift.master,
        g.wheels.gamma.r, g.wheels.gamma.g, g.wheels.gamma.b, g.wheels.gamma.master,
        g.wheels.gain.r, g.wheels.gain.g, g.wheels.gain.b, g.wheels.gain.master,
        g.chromaKey.enabled ? 1 : 0, kr, kg, kb,
        Math.max(0.02, g.chromaKey.similarity / 100), Math.max(0.01, g.chromaKey.smoothness / 100), 0, 0,
        shapeNum, m.x / 50, m.y / 50, m.inverted ? 1 : 0,
        m.width / 100, m.height / 100, (m.feather / 100) * 0.45, maskApplyModeToInt(layer.maskApplyTo ?? m.applyTo),
      ]);
      device.queue.writeBuffer(layerUniformBuf, 0, layerUniforms);

      const layerBg = device.createBindGroup({
        layout: layerLayout,
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 1, resource: sourceTex.createView() },
          { binding: 2, resource: curveTex.createView() },
          { binding: 3, resource: lut3d.tex.createView() },
          { binding: 4, resource: { buffer: layerUniformBuf } },
        ],
      });

      // Pass 1: Render layer into layerTarget
      const pass1 = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: lt.tex.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass1.setPipeline(this.layerPipeline);
      pass1.setBindGroup(0, layerBg);
      pass1.draw(4);
      pass1.end();

      // Pass 2: Blend layerTarget over sceneTargets[readIdx] -> sceneTargets[writeIdx]
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0;
      const blendUniformBuf = this.ensureBlendUniformBuffer(device, slotIdx);
      device.queue.writeBuffer(
        blendUniformBuf,
        0,
        new Float32Array([layer.alpha, blendModeToInt(layer.blendMode), 0, 0])
      );
      const blendBg = device.createBindGroup({
        layout: blendLayout,
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 1, resource: targets[readIdx].tex.createView() },
          { binding: 2, resource: lt.tex.createView() },
          { binding: 3, resource: { buffer: blendUniformBuf } },
        ],
      });

      const pass2 = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targets[writeIdx].tex.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass2.setPipeline(this.blendPipeline);
      pass2.setBindGroup(0, blendBg);
      pass2.draw(4);
      pass2.end();

      readIdx = writeIdx;
      slotIdx++;
    }

    // Pass 3: Blit final composited target onto WebGPU canvas texture
    const blitBg = device.createBindGroup({
      layout: (this.blitPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: targets[readIdx].tex.createView() },
      ],
    });
    const blitPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.ctx.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    blitPass.setPipeline(this.blitPipeline);
    blitPass.setBindGroup(0, blitBg);
    blitPass.draw(4);
    blitPass.end();

    device.queue.submit([encoder.finish()]);
    return this.canvas;
  }

  processClip(params: ClipRenderProcessParams): HTMLCanvasElement | null {
    if (!this.isReady() || !this.device || !this.ctx || !this.identityLut3dTex) {
      return null;
    }
    const device = this.device;

    const srcW =
      params.source instanceof HTMLVideoElement
        ? params.source.videoWidth
        : params.source instanceof HTMLImageElement
        ? params.source.naturalWidth
        : params.source.width;
    const srcH =
      params.source instanceof HTMLVideoElement
        ? params.source.videoHeight
        : params.source instanceof HTMLImageElement
        ? params.source.naturalHeight
        : params.source.height;
    if (!srcW || !srcH) return null;

    const w = Math.max(2, Math.min(2048, Math.round(params.targetWidth)));
    const h = Math.max(2, Math.min(2048, Math.round(params.targetHeight)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx.configure({
        device,
        format: this.format,
        alphaMode: 'premultiplied',
      });
    }

    const sourceTex = this.obtainSourceTexture(device, params.source, srcW, srcH, 0, undefined, true);
    if (!sourceTex) return null;

    const g = params.colorGrading;
    const curveTex = this.ensureCurveTexture(device, 0);
    this.uploadCurveData(device, curveTex, g);
    const lut3d = this.resolveLut3dTexture(device, g);

    const [kr, kg, kb] = parseCssHexColor(g.chromaKey.color);
    const m = params.mask;
    const shapeNum = m.shape === 'rect' ? 1 : m.shape === 'ellipse' ? 2 : 0;

    const layerUniformBuf = this.ensureLayerUniformBuffer(device, 0);
    const uniforms = new Float32Array([
      params.sx / srcW, params.sy / srcH, params.sw / srcW, params.sh / srcH,
      1 / w, 1 / h, presetToInt(g.lutPreset), lut3d.enabled,
      w, h, w / 2, h / 2,
      w, h, 1, 1,
      1, 0, 0, 0,
      0, 1, 0, 0,
      params.adjustments.brightness / 100, params.adjustments.contrast / 100, params.adjustments.saturation / 100, 1,
      g.exposure / 50, g.highlights / 100, g.shadows / 100, (g.temperature / 100) * 0.22,
      (g.tint / 100) * 0.2, g.blur, g.sharpen / 100, g.vignette / 100,
      g.glow / 100, g.filmGrain / 100, g.chromaticAberration / 100, params.timeSeed,
      g.wheels.lift.r, g.wheels.lift.g, g.wheels.lift.b, g.wheels.lift.master,
      g.wheels.gamma.r, g.wheels.gamma.g, g.wheels.gamma.b, g.wheels.gamma.master,
      g.wheels.gain.r, g.wheels.gain.g, g.wheels.gain.b, g.wheels.gain.master,
      g.chromaKey.enabled ? 1 : 0, kr, kg, kb,
      Math.max(0.02, g.chromaKey.similarity / 100), Math.max(0.01, g.chromaKey.smoothness / 100), 0, 0,
      shapeNum, m.x / 50, m.y / 50, m.inverted ? 1 : 0,
      m.width / 100, m.height / 100, (m.feather / 100) * 0.45, maskApplyModeToInt(m.applyTo),
    ]);
    device.queue.writeBuffer(layerUniformBuf, 0, uniforms);

    const bindGroup = device.createBindGroup({
      layout: (this.layerPipeline as { getBindGroupLayout(i: number): unknown }).getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: sourceTex.createView() },
        { binding: 2, resource: curveTex.createView() },
        { binding: 3, resource: lut3d.tex.createView() },
        { binding: 4, resource: { buffer: layerUniformBuf } },
      ],
    });

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.ctx.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.layerPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(4);
    pass.end();
    device.queue.submit([encoder.finish()]);

    return this.canvas;
  }

  dispose(): void {
    for (const entry of this.staticTexCache.values()) {
      entry.tex.destroy();
    }
    this.staticTexCache.clear();
    for (const slot of this.dynamicTexPool) slot.tex.destroy();
    this.dynamicTexPool = [];
    for (const tex of this.curveTexPool) tex.destroy();
    this.curveTexPool = [];
    for (const buf of this.layerUniformPool) buf.destroy();
    this.layerUniformPool = [];
    for (const buf of this.blendUniformPool) buf.destroy();
    this.blendUniformPool = [];
    this.sceneTargets[0]?.tex.destroy();
    this.sceneTargets[1]?.tex.destroy();
    this.layerTarget?.tex.destroy();
    this.sceneTargets = [null, null];
    this.layerTarget = null;
    this.identityLut3dTex?.destroy();
    this.customLut3dTex?.destroy();
    this.device?.destroy();
    this.device = null;
    this.ready = false;
  }
}
