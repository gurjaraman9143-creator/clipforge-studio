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

const FULLSCREEN_QUAD_VS = `#version 300 es
precision highp float;
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const LAYER_FRAG_SHADER = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform sampler2D u_curveTex;
uniform sampler3D u_lut3d;
uniform int u_useLut3d;
uniform int u_lutPreset;

uniform vec2 u_canvasSize;
uniform vec2 u_layerCenter;
uniform vec2 u_layerSize;
uniform vec2 u_layerScale;
uniform vec2 u_layerRot; // cos(theta), sin(theta)
uniform vec2 u_wipe;     // wipeLeft, wipeUp
uniform float u_flashWhite;
uniform float u_singlePass; // 1.0 when called via processClip (top-down canvas), 0.0 when FBO screen composite

uniform vec4 u_srcRect; // x, y, w, h normalized (0..1)
uniform vec2 u_texelSize;

// Adjustments: brightness, contrast, saturation, unused
uniform vec4 u_adj;
// Grading: exposure, highlights, shadows, temperature
uniform vec4 u_gradeA;
// Grading: tint, blur, sharpen, vignette
uniform vec4 u_gradeB;
// FX: glow, filmGrain, chromaticAberration, timeSeed
uniform vec4 u_fx;

uniform vec4 u_lift;  // r, g, b, master
uniform vec4 u_gamma; // r, g, b, master
uniform vec4 u_gain;  // r, g, b, master

// Chroma key: enabled, r, g, b
uniform vec4 u_keyA;
// Chroma key: similarity, smoothness, 0, 0
uniform vec4 u_keyB;

// Mask: shape (0 none, 1 rect, 2 ellipse), mx, my, inverted
uniform vec4 u_maskA;
// Mask: mw, mh, featherNorm, applyMode (0 clip, 1 grade-only, 2 blur-outside)
uniform vec4 u_maskB;

vec3 applyBuiltinLut(vec3 c, int preset) {
  if (preset == 0) return c;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (preset == 3) { // noir-bw
    float m = clamp((lum - 0.5) * 1.24 + 0.5, 0.0, 1.0);
    return vec3(m);
  }
  if (preset == 1) { // cinematic-teal-orange
    float sh = max(0.0, 1.0 - lum * 1.6);
    float hi = max(0.0, (lum - 0.35) * 1.4);
    return clamp(vec3(
      c.r + hi * 0.14 - sh * 0.08,
      c.g + sh * 0.04 + hi * 0.02,
      c.b + sh * 0.14 - hi * 0.11
    ), 0.0, 1.0);
  }
  if (preset == 2) { // kodak-warm
    return clamp(vec3(
      (c.r - 0.5) * 1.10 + 0.5 + 0.05,
      (c.g - 0.5) * 1.07 + 0.5 + 0.02,
      (c.b - 0.5) * 1.04 + 0.5 - 0.05
    ), 0.0, 1.0);
  }
  if (preset == 4) { // bleach-bypass
    vec3 desat = mix(c, vec3(lum), 0.45);
    return clamp((desat - 0.5) * 1.32 + 0.5, 0.0, 1.0);
  }
  if (preset == 5) { // vibrant-pop
    vec3 sat = mix(vec3(lum), c, 1.32);
    return clamp((sat - 0.5) * 1.08 + 0.5, 0.0, 1.0);
  }
  return c;
}

vec4 sampleSrc(vec2 uv) {
  vec2 suv = clamp(u_srcRect.xy + uv * u_srcRect.zw, vec2(0.0), vec2(1.0));
  return texture(u_tex, suv);
}

void main() {
  vec2 localUv;
  if (u_singlePass > 0.5) {
    localUv = vec2(v_uv.x, 1.0 - v_uv.y);
  } else {
    vec2 screenPos = vec2(v_uv.x * u_canvasSize.x, (1.0 - v_uv.y) * u_canvasSize.y);
    vec2 delta = screenPos - u_layerCenter;
    float c = u_layerRot.x;
    float s = u_layerRot.y;
    vec2 unrotated = vec2(delta.x * c + delta.y * s, -delta.x * s + delta.y * c);
    vec2 unscaled = unrotated / u_layerScale;
    localUv = unscaled / u_layerSize + 0.5;
  }

  // Bounds + wipe clipping
  if (localUv.x < u_wipe.x || localUv.x > 1.0 || localUv.y < u_wipe.y || localUv.y > 1.0) {
    outColor = vec4(0.0);
    return;
  }

  vec4 base = sampleSrc(localUv);
  vec3 origCol = base.rgb;
  vec3 col = origCol;
  float alpha = base.a;
  if (alpha <= 0.001) {
    outColor = vec4(0.0);
    return;
  }

  float blurAmt = u_gradeB.y;
  float sharpAmt = u_gradeB.z;
  float glowAmt = u_fx.x;
  int maskApplyMode = int(u_maskB.w + 0.5);

  vec3 avgSample = origCol;
  if (blurAmt > 0.01 || glowAmt > 0.01 || sharpAmt > 0.01 || (u_maskA.x > 0.5 && maskApplyMode == 2)) {
    float effectiveBlur = (u_maskA.x > 0.5 && maskApplyMode == 2) ? max(blurAmt, 8.0) : blurAmt;
    float rPx = max(1.0, effectiveBlur * 0.55);
    vec2 off = u_texelSize * rPx;
    avgSample = (
      sampleSrc(localUv + vec2(-off.x, -off.y)).rgb +
      sampleSrc(localUv + vec2(0.0, -off.y)).rgb +
      sampleSrc(localUv + vec2(off.x, -off.y)).rgb +
      sampleSrc(localUv + vec2(-off.x, 0.0)).rgb +
      origCol +
      sampleSrc(localUv + vec2(off.x, 0.0)).rgb +
      sampleSrc(localUv + vec2(-off.x, off.y)).rgb +
      sampleSrc(localUv + vec2(0.0, off.y)).rgb +
      sampleSrc(localUv + vec2(off.x, off.y)).rgb
    ) / 9.0;

    if (blurAmt > 0.01) {
      col = mix(col, avgSample, clamp(blurAmt / 8.0, 0.0, 1.0));
    }
    if (sharpAmt > 0.01) {
      col = clamp(col + (col - avgSample) * sharpAmt * 1.2, 0.0, 1.0);
    }
    if (glowAmt > 0.01) {
      vec3 bright = max(vec3(0.0), avgSample - 0.35) * 1.4;
      col = 1.0 - (1.0 - col) * (1.0 - clamp(bright * glowAmt * 0.75, 0.0, 0.85));
    }
  }

  // Chromatic aberration
  float ca = u_fx.z;
  if (ca > 0.001) {
    float shift = ca * 0.008;
    col.r = sampleSrc(localUv + vec2(shift, 0.0)).r;
    col.b = sampleSrc(localUv - vec2(shift, 0.0)).b;
  }

  // Basic adjustments: brightness, contrast, saturation
  col *= u_adj.x;
  col = (col - 0.5) * u_adj.y + 0.5;
  float lumAdj = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(lumAdj), col, u_adj.z);

  // Exposure + Temp + Tint
  float expMult = pow(2.0, u_gradeA.x);
  float temp = u_gradeA.w;
  float tint = u_gradeB.x;
  col = col * expMult + vec3(temp - tint * 0.35, tint * 0.7, -temp - tint * 0.35);

  // Shadows / Highlights
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float shW = max(0.0, 1.0 - lum * 2.0);
  float hiW = max(0.0, (lum - 0.5) * 2.0);
  col += vec3(u_gradeA.z * 0.28 * shW + u_gradeA.y * 0.28 * hiW);

  // Lift / Gamma / Gain
  vec3 liftShift = (u_lift.rgb + u_lift.a) * 0.22;
  vec3 gainMult = 1.0 + (u_gain.rgb + u_gain.a) * 0.45;
  vec3 gammaPow = pow(vec3(2.0), -(u_gamma.rgb + u_gamma.a) * 0.55);
  col = pow(clamp((col + liftShift) * gainMult, 0.0, 1.0), gammaPow);

  // 1D Curves (R, G, B then Master)
  float cr = texture(u_curveTex, vec2(col.r, 0.125)).r;
  float cg = texture(u_curveTex, vec2(col.g, 0.375)).g;
  float cb = texture(u_curveTex, vec2(col.b, 0.625)).b;
  col.r = texture(u_curveTex, vec2(cr, 0.875)).r;
  col.g = texture(u_curveTex, vec2(cg, 0.875)).r;
  col.b = texture(u_curveTex, vec2(cb, 0.875)).r;

  // 3D LUT or Builtin LUT
  if (u_useLut3d == 1) {
    col = texture(u_lut3d, clamp(col, 0.0, 1.0)).rgb;
  } else if (u_lutPreset > 0) {
    col = applyBuiltinLut(col, u_lutPreset);
  }

  // Chroma Key
  if (u_keyA.x > 0.5) {
    float dist = distance(col, u_keyA.yzw);
    alpha *= clamp((dist - u_keyB.x) / max(0.01, u_keyB.y), 0.0, 1.0);
  }

  // Vignette
  vec2 centered = localUv * 2.0 - 1.0;
  if (u_gradeB.w > 0.001) {
    float vig = max(0.08, 1.0 - dot(centered, centered) * 0.48 * u_gradeB.w);
    col *= vig;
  }

  // Film Grain
  if (u_fx.y > 0.001) {
    float noise = fract(sin(dot(localUv * 1000.0, vec2(12.9898, 78.233)) + u_fx.w) * 43758.5453) - 0.5;
    col += noise * u_fx.y * 0.16;
  }

  // Flash cut overlay
  if (u_flashWhite > 0.001) {
    col = mix(col, vec3(1.0), clamp(u_flashWhite, 0.0, 1.0));
  }

  // Masking (clip alpha, grade-only inside mask, or blur-outside mask)
  if (u_maskA.x > 0.5) {
    vec2 dvec = abs(centered - u_maskA.yz) / max(vec2(0.05), u_maskB.xy);
    float d = u_maskA.x > 1.5 ? length(dvec) : max(dvec.x, dvec.y);
    float f = max(0.005, u_maskB.z);
    float ma = 1.0 - clamp((d - (1.0 - f)) / f, 0.0, 1.0);
    if (u_maskA.w > 0.5) ma = 1.0 - ma;

    if (maskApplyMode == 1) {
      col = mix(origCol, col, ma);
    } else if (maskApplyMode == 2) {
      vec3 blurredOutside = avgSample * 0.88;
      col = mix(blurredOutside, col, ma);
    } else {
      alpha *= ma;
    }
  }

  outColor = vec4(clamp(col, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
}
`;

const BLEND_FRAG_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_dstTex;
uniform sampler2D u_srcTex;
uniform float u_alpha;
uniform int u_blendMode;

vec3 blendRgb(vec3 dst, vec3 src, int mode) {
  if (mode == 1) { // multiply
    return dst * src;
  }
  if (mode == 2) { // screen
    return 1.0 - (1.0 - dst) * (1.0 - src);
  }
  if (mode == 3) { // overlay
    return mix(
      2.0 * dst * src,
      1.0 - 2.0 * (1.0 - dst) * (1.0 - src),
      step(0.5, dst)
    );
  }
  if (mode == 4) { // darken
    return min(dst, src);
  }
  if (mode == 5) { // lighten
    return max(dst, src);
  }
  if (mode == 6) { // color-dodge
    return min(vec3(1.0), dst / max(vec3(0.004), 1.0 - src));
  }
  return src;
}

void main() {
  vec4 dst = texture(u_dstTex, v_uv);
  vec4 src = texture(u_srcTex, v_uv);
  float sa = clamp(src.a * u_alpha, 0.0, 1.0);
  if (sa <= 0.0005) {
    outColor = dst;
    return;
  }
  vec3 blended = blendRgb(dst.rgb, src.rgb, u_blendMode);
  vec3 outRgb = mix(dst.rgb, blended, sa);
  float outA = sa + dst.a * (1.0 - sa);
  outColor = vec4(clamp(outRgb, 0.0, 1.0), clamp(outA, 0.0, 1.0));
}
`;

const BLIT_FRAG_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;

void main() {
  outColor = texture(u_tex, v_uv);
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

function hexToRgb01(hex: string): [number, number, number] {
  return parseCssHexColor(hex);
}

interface CachedTextureEntry {
  tex: WebGLTexture;
  width: number;
  height: number;
  lastUsed: number;
}

interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

const MAX_STATIC_TEXTURE_CACHE = 48;

export class WebGL2FrameProcessor implements GpuFrameProcessor {
  readonly backend = 'webgl2' as const;
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private layerProgram: WebGLProgram | null = null;
  private blendProgram: WebGLProgram | null = null;
  private blitProgram: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private srcTex: WebGLTexture | null = null;
  private curveTex: WebGLTexture | null = null;
  private lut3dTex: WebGLTexture | null = null;
  private staticTexCache = new Map<string, CachedTextureEntry>();
  private useTick = 0;

  private sceneTargets: [RenderTarget | null, RenderTarget | null] = [null, null];
  private layerTarget: RenderTarget | null = null;

  private lastLutKey = '';
  private contextLost = false;
  private layerUniforms: Record<string, WebGLUniformLocation | null> = {};
  private blendUniforms: Record<string, WebGLUniformLocation | null> = {};
  private blitUniforms: Record<string, WebGLUniformLocation | null> = {};

  constructor() {
    this.canvas = document.createElement('canvas');
    this.initContext();
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
      });
      if (!gl) return;
      this.gl = gl;

      this.canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.contextLost = true;
      });
      this.canvas.addEventListener('webglcontextrestored', () => {
        this.contextLost = false;
        this.disposeResourcesOnly();
        this.initContext();
      });

      this.layerProgram = this.linkProgram(gl, FULLSCREEN_QUAD_VS, LAYER_FRAG_SHADER);
      this.blendProgram = this.linkProgram(gl, FULLSCREEN_QUAD_VS, BLEND_FRAG_SHADER);
      this.blitProgram = this.linkProgram(gl, FULLSCREEN_QUAD_VS, BLIT_FRAG_SHADER);
      if (!this.layerProgram || !this.blendProgram || !this.blitProgram) return;

      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW
      );
      const loc = gl.getAttribLocation(this.layerProgram, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      this.vao = vao;
      this.vbo = vbo;

      this.srcTex = this.createLinearTexture2D(gl);
      this.curveTex = this.createLinearTexture2D(gl);

      this.lut3dTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, this.lut3dTex);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

      const layerNames = [
        'u_tex', 'u_curveTex', 'u_lut3d', 'u_useLut3d', 'u_lutPreset',
        'u_canvasSize', 'u_layerCenter', 'u_layerSize', 'u_layerScale', 'u_layerRot', 'u_wipe', 'u_flashWhite', 'u_singlePass',
        'u_srcRect', 'u_texelSize', 'u_adj', 'u_gradeA', 'u_gradeB', 'u_fx',
        'u_lift', 'u_gamma', 'u_gain', 'u_keyA', 'u_keyB', 'u_maskA', 'u_maskB',
      ];
      for (const n of layerNames) {
        this.layerUniforms[n] = gl.getUniformLocation(this.layerProgram, n);
      }

      for (const n of ['u_dstTex', 'u_srcTex', 'u_alpha', 'u_blendMode']) {
        this.blendUniforms[n] = gl.getUniformLocation(this.blendProgram, n);
      }
      this.blitUniforms.u_tex = gl.getUniformLocation(this.blitProgram, 'u_tex');
    } catch {
      this.gl = null;
    }
  }

  private createLinearTexture2D(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  private linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    if (!prog) return null;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  private compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  private ensureRenderTarget(gl: WebGL2RenderingContext, existing: RenderTarget | null, width: number, height: number): RenderTarget | null {
    if (existing && existing.width === width && existing.height === height) {
      return existing;
    }
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }
    const tex = this.createLinearTexture2D(gl);
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      return null;
    }
    return { fbo, tex, width, height };
  }

  private obtainSourceTexture(
    gl: WebGL2RenderingContext,
    source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
    cacheKey?: string,
    isDynamic?: boolean
  ): WebGLTexture | null {
    if (!isDynamic && cacheKey) {
      const hit = this.staticTexCache.get(cacheKey);
      if (hit) {
        hit.lastUsed = ++this.useTick;
        return hit.tex;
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
          const evicted = this.staticTexCache.get(oldestKey);
          if (evicted) gl.deleteTexture(evicted.tex);
          this.staticTexCache.delete(oldestKey);
        }
      }
      const cachedTex = this.createLinearTexture2D(gl);
      if (cachedTex) {
        gl.bindTexture(gl.TEXTURE_2D, cachedTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        const w = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
        const h = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
        this.staticTexCache.set(cacheKey, {
          tex: cachedTex,
          width: w,
          height: h,
          lastUsed: ++this.useTick,
        });
        return cachedTex;
      }
    }

    if (!this.srcTex) return null;
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    return this.srcTex;
  }

  private bindGradingUniforms(
    gl: WebGL2RenderingContext,
    params: Pick<ClipRenderProcessParams, 'adjustments' | 'colorGrading' | 'mask' | 'timeSeed' | 'sx' | 'sy' | 'sw' | 'sh'>,
    srcW: number,
    srcH: number,
    targetW: number,
    targetH: number
  ): void {
    const g = params.colorGrading;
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
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveBuf);
    gl.uniform1i(this.layerUniforms.u_curveTex, 1);

    let useLut3d = 0;
    if (g.lutPreset === 'custom' && g.customLutSize && g.customLutData && g.customLutSize > 1) {
      const sz = g.customLutSize;
      const key = `${g.customLutName || 'custom'}_${sz}_${g.customLutData.length}`;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_3D, this.lut3dTex);
      if (this.lastLutKey !== key && g.customLutData.length >= sz * sz * sz * 3) {
        const rgba = new Uint8Array(sz * sz * sz * 4);
        for (let i = 0, j = 0; i < sz * sz * sz; i++, j += 3) {
          rgba[i * 4] = Math.round(Math.max(0, Math.min(1, g.customLutData[j])) * 255);
          rgba[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, g.customLutData[j + 1])) * 255);
          rgba[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, g.customLutData[j + 2])) * 255);
          rgba[i * 4 + 3] = 255;
        }
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, sz, sz, sz, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        this.lastLutKey = key;
      }
      useLut3d = 1;
    }
    gl.uniform1i(this.layerUniforms.u_lut3d, 2);
    gl.uniform1i(this.layerUniforms.u_useLut3d, useLut3d);
    gl.uniform1i(this.layerUniforms.u_lutPreset, presetToInt(g.lutPreset));

    gl.uniform4f(
      this.layerUniforms.u_srcRect,
      params.sx / srcW,
      params.sy / srcH,
      params.sw / srcW,
      params.sh / srcH
    );
    gl.uniform2f(this.layerUniforms.u_texelSize, 1 / Math.max(1, targetW), 1 / Math.max(1, targetH));

    gl.uniform4f(
      this.layerUniforms.u_adj,
      params.adjustments.brightness / 100,
      params.adjustments.contrast / 100,
      params.adjustments.saturation / 100,
      1
    );
    gl.uniform4f(
      this.layerUniforms.u_gradeA,
      g.exposure / 50,
      g.highlights / 100,
      g.shadows / 100,
      (g.temperature / 100) * 0.22
    );
    gl.uniform4f(
      this.layerUniforms.u_gradeB,
      (g.tint / 100) * 0.2,
      g.blur,
      g.sharpen / 100,
      g.vignette / 100
    );
    gl.uniform4f(
      this.layerUniforms.u_fx,
      g.glow / 100,
      g.filmGrain / 100,
      g.chromaticAberration / 100,
      params.timeSeed
    );

    gl.uniform4f(this.layerUniforms.u_lift, g.wheels.lift.r, g.wheels.lift.g, g.wheels.lift.b, g.wheels.lift.master);
    gl.uniform4f(this.layerUniforms.u_gamma, g.wheels.gamma.r, g.wheels.gamma.g, g.wheels.gamma.b, g.wheels.gamma.master);
    gl.uniform4f(this.layerUniforms.u_gain, g.wheels.gain.r, g.wheels.gain.g, g.wheels.gain.b, g.wheels.gain.master);

    const [kr, kg, kb] = hexToRgb01(g.chromaKey.color);
    gl.uniform4f(this.layerUniforms.u_keyA, g.chromaKey.enabled ? 1 : 0, kr, kg, kb);
    gl.uniform4f(
      this.layerUniforms.u_keyB,
      Math.max(0.02, g.chromaKey.similarity / 100),
      Math.max(0.01, g.chromaKey.smoothness / 100),
      0,
      0
    );

    const m = params.mask;
    const shapeNum = m.shape === 'rect' ? 1 : m.shape === 'ellipse' ? 2 : 0;
    gl.uniform4f(this.layerUniforms.u_maskA, shapeNum, m.x / 50, m.y / 50, m.inverted ? 1 : 0);
    gl.uniform4f(
      this.layerUniforms.u_maskB,
      m.width / 100,
      m.height / 100,
      (m.feather / 100) * 0.45,
      maskApplyModeToInt(m.applyTo)
    );
  }

  isReady(): boolean {
    return Boolean(this.gl && this.layerProgram && this.blendProgram && this.blitProgram && !this.contextLost);
  }

  getMemoryStats(): GpuMemoryStats {
    return {
      cachedTextures: this.staticTexCache.size,
      pooledTargets:
        (this.sceneTargets[0] ? 1 : 0) +
        (this.sceneTargets[1] ? 1 : 0) +
        (this.layerTarget ? 1 : 0),
    };
  }

  compositeFrame(
    layers: GpuCompositeLayer[],
    targetWidth: number,
    targetHeight: number,
    backgroundColor: string
  ): HTMLCanvasElement | null {
    const gl = this.gl;
    if (!gl || !this.layerProgram || !this.blendProgram || !this.blitProgram || this.contextLost) {
      return null;
    }

    const w = Math.max(2, Math.min(4096, Math.round(targetWidth)));
    const h = Math.max(2, Math.min(4096, Math.round(targetHeight)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    this.sceneTargets[0] = this.ensureRenderTarget(gl, this.sceneTargets[0], w, h);
    this.sceneTargets[1] = this.ensureRenderTarget(gl, this.sceneTargets[1], w, h);
    this.layerTarget = this.ensureRenderTarget(gl, this.layerTarget, w, h);
    const t0 = this.sceneTargets[0];
    const t1 = this.sceneTargets[1];
    const lt = this.layerTarget;
    if (!t0 || !t1 || !lt) return null;

    let readIdx: 0 | 1 = 0;
    const targets: [RenderTarget, RenderTarget] = [t0, t1];
    const [bgR, bgG, bgB] = parseCssHexColor(backgroundColor);

    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);

    // Clear initial scene buffer with background color
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets[readIdx].fbo);
    gl.clearColor(bgR, bgG, bgB, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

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

      const sourceTex = this.obtainSourceTexture(gl, layer.source, layer.cacheKey, layer.isDynamicSource);
      if (!sourceTex) continue;

      // Pass 1: Render transformed + graded + masked + transitioned layer into layerTarget
      gl.bindFramebuffer(gl.FRAMEBUFFER, lt.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(this.layerProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sourceTex);
      gl.uniform1i(this.layerUniforms.u_tex, 0);

      const rad = (layer.rotationDeg * Math.PI) / 180;
      gl.uniform2f(this.layerUniforms.u_canvasSize, w, h);
      gl.uniform2f(this.layerUniforms.u_layerCenter, layer.cx, layer.cy);
      gl.uniform2f(this.layerUniforms.u_layerSize, layer.width, layer.height);
      gl.uniform2f(
        this.layerUniforms.u_layerScale,
        Math.abs(layer.scaleX) < 0.001 ? 0.001 : layer.scaleX,
        Math.abs(layer.scaleY) < 0.001 ? 0.001 : layer.scaleY
      );
      gl.uniform2f(this.layerUniforms.u_layerRot, Math.cos(rad), Math.sin(rad));
      gl.uniform2f(this.layerUniforms.u_wipe, layer.wipeLeft, layer.wipeUp);
      gl.uniform1f(this.layerUniforms.u_flashWhite, layer.flashWhite ?? 0);
      gl.uniform1f(this.layerUniforms.u_singlePass, 0);

      this.bindGradingUniforms(
        gl,
        {
          sx: layer.sx,
          sy: layer.sy,
          sw: layer.sw,
          sh: layer.sh,
          adjustments: layer.adjustments,
          colorGrading: layer.colorGrading,
          mask: { ...layer.mask, applyTo: layer.maskApplyTo ?? layer.mask.applyTo },
          timeSeed: layer.timeSeed,
        },
        srcW,
        srcH,
        Math.max(1, layer.width * Math.abs(layer.scaleX)),
        Math.max(1, layer.height * Math.abs(layer.scaleY))
      );

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Pass 2: Shader-based blend mode compositing onto ping-pong scene FBO
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0;
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets[writeIdx].fbo);
      gl.useProgram(this.blendProgram);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, targets[readIdx].tex);
      gl.uniform1i(this.blendUniforms.u_dstTex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, lt.tex);
      gl.uniform1i(this.blendUniforms.u_srcTex, 1);

      gl.uniform1f(this.blendUniforms.u_alpha, layer.alpha);
      gl.uniform1i(this.blendUniforms.u_blendMode, blendModeToInt(layer.blendMode));

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      readIdx = writeIdx;
    }

    // Pass 3: Blit final GPU-composited frame onto default WebGL canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.blitProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, targets[readIdx].tex);
    gl.uniform1i(this.blitUniforms.u_tex, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
    return this.canvas;
  }

  processClip(params: ClipRenderProcessParams): HTMLCanvasElement | null {
    const gl = this.gl;
    if (!gl || !this.layerProgram || this.contextLost) return null;

    const w = Math.max(2, Math.min(2048, Math.round(params.targetWidth)));
    const h = Math.max(2, Math.min(2048, Math.round(params.targetHeight)));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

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

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.layerProgram);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, params.source);
    gl.uniform1i(this.layerUniforms.u_tex, 0);

    gl.uniform2f(this.layerUniforms.u_canvasSize, w, h);
    gl.uniform2f(this.layerUniforms.u_layerCenter, w / 2, h / 2);
    gl.uniform2f(this.layerUniforms.u_layerSize, w, h);
    gl.uniform2f(this.layerUniforms.u_layerScale, 1, 1);
    gl.uniform2f(this.layerUniforms.u_layerRot, 1, 0);
    gl.uniform2f(this.layerUniforms.u_wipe, 0, 0);
    gl.uniform1f(this.layerUniforms.u_flashWhite, 0);
    gl.uniform1f(this.layerUniforms.u_singlePass, 1);

    this.bindGradingUniforms(gl, params, srcW, srcH, w, h);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  private disposeResourcesOnly(): void {
    const gl = this.gl;
    if (!gl) return;
    for (const entry of this.staticTexCache.values()) {
      gl.deleteTexture(entry.tex);
    }
    this.staticTexCache.clear();
    for (const rt of this.sceneTargets) {
      if (rt) {
        gl.deleteFramebuffer(rt.fbo);
        gl.deleteTexture(rt.tex);
      }
    }
    this.sceneTargets = [null, null];
    if (this.layerTarget) {
      gl.deleteFramebuffer(this.layerTarget.fbo);
      gl.deleteTexture(this.layerTarget.tex);
      this.layerTarget = null;
    }
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    if (this.curveTex) gl.deleteTexture(this.curveTex);
    if (this.lut3dTex) gl.deleteTexture(this.lut3dTex);
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.layerProgram) gl.deleteProgram(this.layerProgram);
    if (this.blendProgram) gl.deleteProgram(this.blendProgram);
    if (this.blitProgram) gl.deleteProgram(this.blitProgram);
  }

  dispose(): void {
    this.disposeResourcesOnly();
    this.gl = null;
    this.canvas.width = 1;
    this.canvas.height = 1;
  }
}
