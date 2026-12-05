import type { ClipKeyframe, ProjectData, TimelineClip } from '../types/editor';
import { evaluateClipSourceTime, evaluateKeyframeProperty } from './keyframes';
import { generateId } from './timecode';

export interface NormalizedRoi {
  /** Normalized center X (0..1) */
  cx: number;
  /** Normalized center Y (0..1) */
  cy: number;
  /** Normalized box width (0.04..0.6) */
  w: number;
  /** Normalized box height (0.04..0.6) */
  h: number;
}

export interface MotionTrackSample {
  time: number;      // clip-local time in seconds
  cx: number;        // normalized 0..1 center X
  cy: number;        // normalized 0..1 center Y
  confidence: number; // 0..1
  occluded?: boolean;
}

export interface MotionTrackResult {
  samples: MotionTrackSample[];
  keyframes: ClipKeyframe[];
  averageConfidence: number;
  occlusionCount?: number;
}

function lumaAt(rgba: Uint8ClampedArray, idx: number): number {
  return 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
}

/**
 * Pure grayscale Zero-Mean Normalized Cross-Correlation (ZNCC) block matcher for local 2D motion tracking.
 * Invariant to uniform brightness & contrast shifts (`gain * I + bias`) and resilient to lighting changes.
 * Searches around `(prevCxPx, prevCyPx)` within `searchRadiusPx` on `currRgba` against `templateGray`.
 */
export function matchTemplatePatch(
  templateGray: Float32Array,
  tplW: number,
  tplH: number,
  currRgba: Uint8ClampedArray,
  frameW: number,
  frameH: number,
  prevCxPx: number,
  prevCyPx: number,
  searchRadiusPx = 18
): { cxPx: number; cyPx: number; confidence: number } {
  const halfW = Math.floor(tplW / 2);
  const halfH = Math.floor(tplH / 2);

  const minX = Math.max(0, Math.round(prevCxPx - halfW - searchRadiusPx));
  const maxX = Math.min(frameW - tplW, Math.round(prevCxPx - halfW + searchRadiusPx));
  const minY = Math.max(0, Math.round(prevCyPx - halfH - searchRadiusPx));
  const maxY = Math.min(frameH - tplH, Math.round(prevCyPx - halfH + searchRadiusPx));

  if (maxX < minX || maxY < minY) {
    return { cxPx: prevCxPx, cyPx: prevCyPx, confidence: 0 };
  }

  const pixelCount = Math.max(1, tplW * tplH);

  // Precompute zero-mean template statistics
  let tplSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    tplSum += templateGray[i];
  }
  const tplMean = tplSum / pixelCount;
  const tplZeroMean = new Float32Array(pixelCount);
  let tplEnergy = 0;
  for (let i = 0; i < pixelCount; i++) {
    const d = templateGray[i] - tplMean;
    tplZeroMean[i] = d;
    tplEnergy += d * d;
  }

  const isLowTextureTemplate = tplEnergy < pixelCount * 4; // stdDev < ~2 gray levels

  let bestX = Math.max(0, Math.min(frameW - tplW, Math.round(prevCxPx - halfW)));
  let bestY = Math.max(0, Math.min(frameH - tplH, Math.round(prevCyPx - halfH)));
  let bestScore = -Infinity;
  let bestSad = Infinity;

  const evalScore = (ox: number, oy: number): { zncc: number; sad: number } => {
    let curSum = 0;
    let curSqSum = 0;
    let dot = 0;
    let sad = 0;

    for (let py = 0; py < tplH; py++) {
      const rowOff = ((oy + py) * frameW + ox) * 4;
      const tOff = py * tplW;
      for (let px = 0; px < tplW; px++) {
        const idx = rowOff + px * 4;
        const lum = lumaAt(currRgba, idx);
        const tVal = templateGray[tOff + px];
        const tZm = tplZeroMean[tOff + px];
        curSum += lum;
        curSqSum += lum * lum;
        dot += lum * tZm;
        sad += Math.abs(lum - tVal);
      }
    }

    if (isLowTextureTemplate) {
      const sadNorm = Math.max(0, 1 - sad / (pixelCount * 75));
      return { zncc: sadNorm, sad };
    }

    const curMean = curSum / pixelCount;
    // sum((lum - curMean)^2) = curSqSum - curSum * curMean; sum(tZm) == 0 so sum((lum - curMean)*tZm) == dot
    const curEnergy = Math.max(0, curSqSum - curSum * curMean);
    if (curEnergy < pixelCount * 2) {
      // Uniform/occluded patch has near-zero structure
      return { zncc: 0, sad };
    }

    const denom = Math.sqrt(tplEnergy * curEnergy);
    const zncc = denom > 1e-6 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
    return { zncc, sad };
  };

  // Coarse 2px grid search followed by +/-2px fine refinement
  const step = searchRadiusPx > 10 ? 2 : 1;
  for (let oy = minY; oy <= maxY; oy += step) {
    for (let ox = minX; ox <= maxX; ox += step) {
      const { zncc, sad } = evalScore(ox, oy);
      if (zncc > bestScore + 1e-5 || (Math.abs(zncc - bestScore) <= 1e-5 && sad < bestSad)) {
        bestScore = zncc;
        bestSad = sad;
        bestX = ox;
        bestY = oy;
      }
    }
  }

  if (step > 1) {
    const refineMinX = Math.max(minX, bestX - 2);
    const refineMaxX = Math.min(maxX, bestX + 2);
    const refineMinY = Math.max(minY, bestY - 2);
    const refineMaxY = Math.min(maxY, bestY + 2);
    for (let oy = refineMinY; oy <= refineMaxY; oy++) {
      for (let ox = refineMinX; ox <= refineMaxX; ox++) {
        const { zncc, sad } = evalScore(ox, oy);
        if (zncc > bestScore + 1e-5 || (Math.abs(zncc - bestScore) <= 1e-5 && sad < bestSad)) {
          bestScore = zncc;
          bestSad = sad;
          bestX = ox;
          bestY = oy;
        }
      }
    }
  }

  const confidence = Math.max(0, Math.min(1, bestScore));

  return {
    cxPx: bestX + halfW,
    cyPx: bestY + halfH,
    confidence,
  };
}

export function extractTemplateGray(
  rgba: Uint8ClampedArray,
  frameW: number,
  x0: number,
  y0: number,
  tplW: number,
  tplH: number
): Float32Array {
  const gray = new Float32Array(tplW * tplH);
  for (let py = 0; py < tplH; py++) {
    const rowOff = ((y0 + py) * frameW + x0) * 4;
    const tOff = py * tplW;
    for (let px = 0; px < tplW; px++) {
      const idx = rowOff + px * 4;
      gray[tOff + px] = lumaAt(rgba, idx);
    }
  }
  return gray;
}

export interface SequenceTrackOptions {
  occlusionThreshold?: number;
  templateUpdateThreshold?: number;
  searchRadiusPx?: number;
}

/**
 * Pure frame-sequence tracker implementing anchor + adaptive ZNCC templates,
 * damped velocity coasting during occlusion, and widened re-acquisition search.
 */
export function trackSequenceFrames(
  frames: Uint8ClampedArray[],
  frameW: number,
  frameH: number,
  roi: NormalizedRoi,
  times: number[],
  options: SequenceTrackOptions = {}
): { samples: MotionTrackSample[]; occlusionCount: number } {
  if (frames.length === 0) {
    return { samples: [], occlusionCount: 0 };
  }

  const occlusionThreshold = options.occlusionThreshold ?? 0.62;
  const templateUpdateThreshold = options.templateUpdateThreshold ?? 0.72;
  const baseSearchRadius = options.searchRadiusPx ?? 20;

  const tplW = Math.max(12, Math.min(48, Math.round(roi.w * frameW)));
  const tplH = Math.max(12, Math.min(48, Math.round(roi.h * frameH)));
  const halfW = tplW / 2;
  const halfH = tplH / 2;

  const clampCx = (v: number) => Math.max(halfW, Math.min(frameW - halfW, v));
  const clampCy = (v: number) => Math.max(halfH, Math.min(frameH - halfH, v));

  let curCxPx = clampCx(roi.cx * frameW);
  let curCyPx = clampCy(roi.cy * frameH);
  let vx = 0;
  let vy = 0;
  let occludedStreak = 0;
  let occlusionCount = 0;

  const x0 = Math.max(0, Math.min(frameW - tplW, Math.round(curCxPx - halfW)));
  const y0 = Math.max(0, Math.min(frameH - tplH, Math.round(curCyPx - halfH)));
  const anchorTemplate = extractTemplateGray(frames[0], frameW, x0, y0, tplW, tplH);
  const adaptiveTemplate = new Float32Array(anchorTemplate);

  const samples: MotionTrackSample[] = [
    {
      time: times[0] ?? 0,
      cx: curCxPx / frameW,
      cy: curCyPx / frameH,
      confidence: 1,
      occluded: false,
    },
  ];

  for (let i = 1; i < frames.length; i++) {
    const imgData = frames[i];
    const predCx = clampCx(curCxPx + vx);
    const predCy = clampCy(curCyPx + vy);

    // Widen search radius progressively during/right after occlusion to re-acquire target
    const radiusBoost = occludedStreak > 0 ? 1 + Math.min(4, occludedStreak) * 0.3 : 1;
    const effectiveRadius = Math.min(
      Math.max(frameW, frameH),
      Math.round(baseSearchRadius * radiusBoost)
    );

    let bestMatch = matchTemplatePatch(
      adaptiveTemplate,
      tplW,
      tplH,
      imgData,
      frameW,
      frameH,
      predCx,
      predCy,
      effectiveRadius
    );

    // Cross-check the clean initial anchor template when occluded or confidence drops
    if (occludedStreak > 0 || bestMatch.confidence < templateUpdateThreshold) {
      const anchorMatch = matchTemplatePatch(
        anchorTemplate,
        tplW,
        tplH,
        imgData,
        frameW,
        frameH,
        predCx,
        predCy,
        effectiveRadius
      );
      if (anchorMatch.confidence > bestMatch.confidence) {
        bestMatch = anchorMatch;
      }
    }

    if (bestMatch.confidence < occlusionThreshold) {
      // Occluded: freeze templates so occluder never corrupts appearance; coast via damped velocity
      occludedStreak += 1;
      occlusionCount += 1;
      curCxPx = predCx;
      curCyPx = predCy;
      vx *= 0.72;
      vy *= 0.72;
      samples.push({
        time: times[i] ?? i,
        cx: curCxPx / frameW,
        cy: curCyPx / frameH,
        confidence: bestMatch.confidence,
        occluded: true,
      });
    } else {
      // Valid lock (or re-acquisition after occlusion)
      const prevCx = curCxPx;
      const prevCy = curCyPx;
      if (occludedStreak > 0) {
        // Snap cleanly back onto re-acquired object rather than lagging behind
        curCxPx = clampCx(bestMatch.cxPx);
        curCyPx = clampCy(bestMatch.cyPx);
      } else {
        curCxPx = clampCx(predCx * 0.1 + bestMatch.cxPx * 0.9);
        curCyPx = clampCy(predCy * 0.1 + bestMatch.cyPx * 0.9);
      }
      const stepDx = curCxPx - prevCx;
      const stepDy = curCyPx - prevCy;
      vx = vx * 0.45 + stepDx * 0.55;
      vy = vy * 0.45 + stepDy * 0.55;
      occludedStreak = 0;

      if (bestMatch.confidence >= templateUpdateThreshold) {
        const nx0 = Math.max(0, Math.min(frameW - tplW, Math.round(curCxPx - halfW)));
        const ny0 = Math.max(0, Math.min(frameH - tplH, Math.round(curCyPx - halfH)));
        const fresh = extractTemplateGray(imgData, frameW, nx0, ny0, tplW, tplH);
        for (let k = 0; k < adaptiveTemplate.length; k++) {
          adaptiveTemplate[k] = adaptiveTemplate[k] * 0.75 + fresh[k] * 0.25;
        }
      }

      samples.push({
        time: times[i] ?? i,
        cx: curCxPx / frameW,
        cy: curCyPx / frameH,
        confidence: bestMatch.confidence,
        occluded: false,
      });
    }
  }

  return { samples, occlusionCount };
}

/**
 * Converts normalized ROI track samples into ClipKeyframe[] in canvas center-offset coordinates.
 */
export function samplesToCanvasKeyframes(
  samples: MotionTrackSample[],
  clip: TimelineClip,
  canvasWidth: number,
  canvasHeight: number
): ClipKeyframe[] {
  const kfs: ClipKeyframe[] = [];
  const halfW = (clip.transform.width * clip.transform.scale) / 2;
  const halfH = (clip.transform.height * clip.transform.scale) / 2;
  const baseX = clip.transform.x;
  const baseY = clip.transform.y;

  // Fallback to canvas bounds if logical dimensions are zero
  const effW = halfW > 0 ? halfW * 2 : canvasWidth;
  const effH = halfH > 0 ? halfH * 2 : canvasHeight;

  for (const s of samples) {
    const targetX = Math.round((baseX + (s.cx - 0.5) * effW) * 10) / 10;
    const targetY = Math.round((baseY + (s.cy - 0.5) * effH) * 10) / 10;
    kfs.push({
      id: generateId('kf'),
      time: Math.round(s.time * 1000) / 1000,
      property: 'x',
      value: targetX,
      easing: 'linear',
    });
    kfs.push({
      id: generateId('kf'),
      time: Math.round(s.time * 1000) / 1000,
      property: 'y',
      value: targetY,
      easing: 'linear',
    });
  }
  return kfs;
}

/**
 * Retargets tracked X/Y keyframes from a source clip onto any overlay/text/shape clip,
 * aligned by timeline overlap.
 */
export function remapTrackedKeyframesToOverlay(
  sourceClip: TimelineClip,
  targetClip: TimelineClip
): ClipKeyframe[] {
  const srcX = (sourceClip.keyframes ?? []).filter((k) => k.property === 'x');
  const srcY = (sourceClip.keyframes ?? []).filter((k) => k.property === 'y');
  const sampleTimes = Array.from(new Set([...srcX.map((k) => k.time), ...srcY.map((k) => k.time)])).sort(
    (a, b) => a - b
  );
  if (sampleTimes.length === 0) return [];

  const nonXY = (targetClip.keyframes ?? []).filter((k) => k.property !== 'x' && k.property !== 'y');
  const mapped: ClipKeyframe[] = [];

  for (const srcLocalT of sampleTimes) {
    const timelineT = sourceClip.startTime + srcLocalT;
    const targetLocalT = timelineT - targetClip.startTime;
    if (targetLocalT < -0.05 || targetLocalT > targetClip.duration + 0.05) continue;
    const clampedT = Math.max(0, Math.min(targetClip.duration, targetLocalT));

    const vx = evaluateKeyframeProperty(sourceClip.keyframes, 'x', srcLocalT, sourceClip.transform.x);
    const vy = evaluateKeyframeProperty(sourceClip.keyframes, 'y', srcLocalT, sourceClip.transform.y);
    mapped.push({
      id: generateId('kf'),
      time: Math.round(clampedT * 1000) / 1000,
      property: 'x',
      value: vx,
      easing: 'linear',
    });
    mapped.push({
      id: generateId('kf'),
      time: Math.round(clampedT * 1000) / 1000,
      property: 'y',
      value: vy,
      easing: 'linear',
    });
  }

  return [...nonXY, ...mapped];
}

function seekVideoTo(video: HTMLVideoElement, targetTime: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Motion tracking aborted', 'AbortError'));
      return;
    }
    const clamped = Math.max(0, Math.min(video.duration || targetTime, targetTime));
    if (Math.abs(video.currentTime - clamped) < 0.015) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 1500);
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Motion tracking aborted', 'AbortError'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      signal?.removeEventListener('abort', onAbort);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Browser-side frame-by-frame local 2D motion tracker using ZNCC patch matching
 * with lighting-change resilience and occlusion velocity coasting.
 */
export async function trackRegionAcrossVideo(
  videoUrl: string,
  clip: TimelineClip,
  roi: NormalizedRoi,
  project: ProjectData,
  sampleFps = 8,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<MotionTrackResult> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  video.src = videoUrl;

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to load video for motion tracking.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
  });

  const procW = 192;
  const aspect = (video.videoHeight || 9) / Math.max(1, video.videoWidth || 16);
  const procH = Math.max(48, Math.round(procW * aspect));
  const canvas = document.createElement('canvas');
  canvas.width = procW;
  canvas.height = procH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  try {
    const stepSec = 1 / Math.max(2, Math.min(24, sampleFps));
    const totalSamples = Math.max(2, Math.min(240, Math.floor(clip.duration / stepSec) + 1));

    const frames: Uint8ClampedArray[] = [];
    const times: number[] = [];

    for (let i = 0; i < totalSamples; i++) {
      if (signal?.aborted) {
        throw new DOMException('Motion tracking aborted', 'AbortError');
      }
      const localT = i === totalSamples - 1 ? clip.duration : Math.min(clip.duration, i * stepSec);
      const srcT = evaluateClipSourceTime(clip, localT);
      await seekVideoTo(video, srcT, signal);

      ctx.drawImage(video, 0, 0, procW, procH);
      frames.push(new Uint8ClampedArray(ctx.getImageData(0, 0, procW, procH).data));
      times.push(localT);
      onProgress?.(Math.round(((i + 1) / totalSamples) * 85));
    }

    const { samples, occlusionCount } = trackSequenceFrames(frames, procW, procH, roi, times, {
      searchRadiusPx: 20,
    });
    onProgress?.(100);

    const avgConf =
      samples.reduce((acc, s) => acc + s.confidence, 0) / Math.max(1, samples.length);
    const keyframes = samplesToCanvasKeyframes(
      samples,
      clip,
      project.canvas.width,
      project.canvas.height
    );

    return {
      samples,
      keyframes,
      averageConfidence: Math.round(avgConf * 100) / 100,
      occlusionCount,
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 1;
    canvas.height = 1;
  }
}
