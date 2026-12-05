import type { MediaAsset, TimelineClip } from '../types/editor';
import { wrapPcmAsWav } from './wavUtils.ts';

export type SfxPresetId = 'whoosh' | 'riser' | 'impact' | 'ui-click' | 'sub-drop' | 'chime-notif';

export interface SfxPresetMeta {
  id: SfxPresetId;
  title: string;
  category: string;
  duration: number;
  desc: string;
}

export const SFX_PRESETS: SfxPresetMeta[] = [
  { id: 'whoosh', title: 'Air Whoosh', category: 'Transition', duration: 0.75, desc: 'Fast swipe transition · 0.8s' },
  { id: 'riser', title: 'Tension Riser', category: 'Build', duration: 2.2, desc: 'Ascending harmonic swell · 2.2s' },
  { id: 'impact', title: 'Cinema Impact', category: 'Hit', duration: 1.15, desc: 'Sub punch + body tail · 1.2s' },
  { id: 'ui-click', title: 'Tactile Click', category: 'UI', duration: 0.18, desc: 'Crisp pop accent · 0.2s' },
  { id: 'sub-drop', title: 'Sub Bass Drop', category: 'Hit', duration: 1.6, desc: 'Deep 808 pitch drop · 1.6s' },
  { id: 'chime-notif', title: 'Studio Ping', category: 'Accent', duration: 0.9, desc: 'Clean harmonic bell · 0.9s' },
];

// Deterministic PRNG for clean repeatable noise shaping (no Math.random jitter issues)
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pure PCM/WAV sound effect synthesizer (works in Node tests and browsers without WebAudio dependency).
 */
export function synthesizeSfxWavBytes(
  preset: SfxPresetId,
  sampleRate = 44100
): { wavBytes: Uint8Array; filename: string; meta: SfxPresetMeta } {
  const meta = SFX_PRESETS.find((p) => p.id === preset) ?? SFX_PRESETS[0];
  const channels = 2;
  const totalFrames = Math.max(1, Math.floor(sampleRate * meta.duration));
  const pcmBytes = new Uint8Array(totalFrames * channels * 2);
  const view = new DataView(pcmBytes.buffer);
  const rng = mulberry32(preset.length * 1337 + 91);

  let lpL = 0;
  let lpR = 0;
  let bpPrevL = 0;
  let bpPrevR = 0;
  let phase = 0;

  for (let i = 0; i < totalFrames; i++) {
    const t = i / sampleRate;
    const norm = t / meta.duration;
    let sL = 0;
    let sR = 0;

    if (preset === 'whoosh') {
      const nL = rng() * 2 - 1;
      const nR = rng() * 2 - 1;
      const cutoff = 0.04 + 0.36 * Math.sin(Math.PI * norm);
      lpL += cutoff * (nL - lpL);
      lpR += cutoff * (nR - lpR);
      const hpL = lpL - bpPrevL * 0.72;
      const hpR = lpR - bpPrevR * 0.72;
      bpPrevL = lpL;
      bpPrevR = lpR;
      const env = Math.pow(Math.sin(Math.PI * norm), 1.5);
      const sub = Math.sin(2 * Math.PI * (90 + 160 * Math.sin(Math.PI * norm)) * t) * 0.2;
      sL = (hpL * 0.85 + sub) * env;
      sR = (hpR * 0.85 + sub) * env;
    } else if (preset === 'riser') {
      const freq = 110 * Math.pow(6.2, norm);
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.pow(norm, 1.4) * Math.min(1, (1 - norm) * 18);
      const air = (rng() * 2 - 1) * 0.22 * Math.pow(norm, 2);
      lpL += (0.05 + 0.35 * norm) * (air - lpL);
      sL = (Math.sin(phase) * 0.42 + Math.sin(phase * 1.5) * 0.22 + lpL) * env;
      sR = (Math.sin(phase + 0.2) * 0.42 + Math.sin(phase * 1.5 + 0.35) * 0.22 + lpL) * env;
    } else if (preset === 'impact') {
      const freq = 42 + 170 * Math.exp(-t * 28);
      phase += (2 * Math.PI * freq) / sampleRate;
      const bodyEnv = Math.exp(-t * 3.8);
      const transient = (rng() * 2 - 1) * Math.exp(-t * 48) * 0.55;
      const boom = Math.sin(phase) * 0.75 * bodyEnv;
      sL = boom + transient;
      sR = boom + transient * 0.92;
    } else if (preset === 'ui-click') {
      const freq = 1150 * Math.exp(-t * 42) + 420;
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.exp(-t * 34) * Math.min(1, t * 500);
      sL = Math.sin(phase) * 0.65 * env;
      sR = sL;
    } else if (preset === 'sub-drop') {
      const freq = 110 * Math.pow(0.28, norm);
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.min(1, t / 0.015) * Math.exp(-t * 1.9);
      sL = (Math.sin(phase) * 0.78 + Math.sin(phase * 2) * 0.12) * env;
      sR = sL;
    } else {
      // chime-notif
      const env1 = Math.exp(-t * 4.5);
      const env2 = t > 0.09 ? Math.exp(-(t - 0.09) * 4.2) : 0;
      const tone1 = Math.sin(2 * Math.PI * 880 * t) * 0.35 * env1;
      const tone2 = t > 0.09 ? Math.sin(2 * Math.PI * 1318.51 * (t - 0.09)) * 0.38 * env2 : 0;
      sL = tone1 + tone2;
      sR = tone1 * 0.92 + tone2;
    }

    const cl = Math.max(-0.98, Math.min(0.98, sL));
    const cr = Math.max(-0.98, Math.min(0.98, sR));
    const off = i * 4;
    view.setInt16(off, cl < 0 ? cl * 0x8000 : cl * 0x7fff, true);
    view.setInt16(off + 2, cr < 0 ? cr * 0x8000 : cr * 0x7fff, true);
  }

  const wavBytes = wrapPcmAsWav(pcmBytes, sampleRate, channels, 16, false);
  const filename = `SFX_${meta.id.replace(/[^a-z0-9]/gi, '_')}.wav`;
  return { wavBytes, filename, meta };
}

export function generateSfxWavFile(preset: SfxPresetId): File {
  const { wavBytes, filename } = synthesizeSfxWavBytes(preset, 44100);
  return new File([wavBytes.slice().buffer], filename, { type: 'audio/wav' });
}

/**
 * Downsamples raw PCM samples into an RMS energy envelope at `envRate` Hz (default 250Hz = 4ms resolution).
 */
function buildEnergyEnvelope(samples: Float32Array, sampleRate: number, envRate = 250): Float32Array {
  const win = Math.max(1, Math.floor(sampleRate / envRate));
  const len = Math.max(1, Math.floor(samples.length / win));
  const env = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let sumSq = 0;
    const base = i * win;
    for (let k = 0; k < win; k++) {
      const s = samples[base + k];
      sumSq += s * s;
    }
    env[i] = Math.sqrt(sumSq / win);
  }
  return env;
}

/**
 * Pure normalized cross-correlation (NCC) audio synchronizer.
 * Computes `offsetSeconds` such that `alignedTargetStartTime = refClip.startTime + offsetSeconds`
 * aligns matching transient peaks/dialogue between `refSamples` and `targetSamples`.
 */
export function computeAudioSyncOffset(
  refSamples: Float32Array,
  targetSamples: Float32Array,
  sampleRate: number,
  maxLagSec = 8
): { offsetSeconds: number; confidence: number } {
  if (refSamples.length === 0 || targetSamples.length === 0 || sampleRate <= 0) {
    return { offsetSeconds: 0, confidence: 0 };
  }

  const envRate = 250; // 4ms precision
  const refEnv = buildEnergyEnvelope(refSamples, sampleRate, envRate);
  const tgtEnv = buildEnergyEnvelope(targetSamples, sampleRate, envRate);

  const maxLag = Math.min(
    Math.floor(maxLagSec * envRate),
    Math.max(1, Math.min(refEnv.length, tgtEnv.length) - 4)
  );

  let bestShift = 0;
  let bestScore = -1;

  for (let shift = -maxLag; shift <= maxLag; shift++) {
    // Correlate ref[i] with target[i - shift]
    const iStart = Math.max(0, shift);
    const iEnd = Math.min(refEnv.length, tgtEnv.length + shift);
    if (iEnd - iStart < 4) continue;

    let dot = 0;
    let normRef = 0;
    let normTgt = 0;
    for (let i = iStart; i < iEnd; i++) {
      const a = refEnv[i];
      const b = tgtEnv[i - shift];
      dot += a * b;
      normRef += a * a;
      normTgt += b * b;
    }

    const denom = Math.sqrt(normRef * normTgt);
    const score = denom > 1e-8 ? dot / denom : 0;
    if (score > bestScore) {
      bestScore = score;
      bestShift = shift;
    }
  }

  return {
    offsetSeconds: Math.round((bestShift / envRate) * 1000) / 1000,
    confidence: Math.round(Math.max(0, Math.min(1, bestScore)) * 100) / 100,
  };
}

/**
 * Browser helper: decodes up to 45s of two audio/video assets and computes timeline alignment shift.
 */
export async function syncClipsByWaveform(
  refClip: TimelineClip,
  refAsset: MediaAsset,
  targetClip: TimelineClip,
  targetAsset: MediaAsset
): Promise<{ recommendedStartTime: number; offsetSeconds: number; confidence: number }> {
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API is required for waveform synchronization.');
  }

  const decodeSlice = async (asset: MediaAsset, trimStart: number, clipDuration: number): Promise<Float32Array> => {
    const ctx = new AudioCtx({ sampleRate: 16000 });
    try {
      const ab = await asset.blob.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab);
      const sr = decoded.sampleRate;
      const startSample = Math.max(0, Math.floor(trimStart * sr));
      const maxSamples = Math.min(decoded.length - startSample, Math.floor(Math.min(45, clipDuration) * sr));
      if (maxSamples <= 0) return new Float32Array(0);
      return decoded.getChannelData(0).slice(startSample, startSample + maxSamples);
    } finally {
      await ctx.close();
    }
  };

  const [refSamples, tgtSamples] = await Promise.all([
    decodeSlice(refAsset, refClip.trimStart, refClip.duration),
    decodeSlice(targetAsset, targetClip.trimStart, targetClip.duration),
  ]);

  const { offsetSeconds, confidence } = computeAudioSyncOffset(refSamples, tgtSamples, 16000, 10);
  const recommendedStartTime = Math.max(0, Math.round((refClip.startTime + offsetSeconds) * 1000) / 1000);
  return { recommendedStartTime, offsetSeconds, confidence };
}
