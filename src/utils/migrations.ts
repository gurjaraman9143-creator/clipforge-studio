import type {
  AudioChainConfig,
  ClipMask,
  ColorGradingConfig,
  MasterAudioConfig,
  ProjectData,
  RGBWheel,
  TimelineClip,
} from '../types/editor';

export const CURRENT_SCHEMA_VERSION = 2;

export function createDefaultRGBWheel(): RGBWheel {
  return { r: 0, g: 0, b: 0, master: 0 };
}

export function createDefaultAudioChain(): AudioChainConfig {
  return {
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    compressorEnabled: false,
    compressorThreshold: -18,
    compressorRatio: 4,
    limiterEnabled: true,
    noiseReduction: 0,
    duckingEnabled: false,
    duckingAmount: 45,
  };
}

export function createDefaultColorGrading(): ColorGradingConfig {
  return {
    exposure: 0,
    highlights: 0,
    shadows: 0,
    temperature: 0,
    tint: 0,
    wheels: {
      lift: createDefaultRGBWheel(),
      gamma: createDefaultRGBWheel(),
      gain: createDefaultRGBWheel(),
    },
    curves: {
      master: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      red: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      green: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      blue: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    },
    lutPreset: 'none',
    blur: 0,
    sharpen: 0,
    vignette: 0,
    glow: 0,
    filmGrain: 0,
    chromaticAberration: 0,
    chromaKey: {
      enabled: false,
      color: '#00b140',
      similarity: 28,
      smoothness: 12,
    },
  };
}

export function createDefaultMask(): ClipMask {
  return {
    shape: 'none',
    x: 0,
    y: 0,
    width: 80,
    height: 80,
    feather: 8,
    inverted: false,
    applyTo: 'clip',
  };
}

export function createDefaultMasterAudio(): MasterAudioConfig {
  return {
    gain: 100,
    muted: false,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    compressorEnabled: false,
    limiterEnabled: true,
  };
}

export function migrateClip(clip: TimelineClip): TimelineClip {
  return {
    ...clip,
    keyframes: clip.keyframes ?? [],
    speedRamp: clip.speedRamp ?? [],
    reversed: clip.reversed ?? false,
    blendMode: clip.blendMode ?? 'normal',
    mask: clip.mask ? { ...createDefaultMask(), ...clip.mask } : createDefaultMask(),
    colorGrading: clip.colorGrading
      ? {
          ...createDefaultColorGrading(),
          ...clip.colorGrading,
          wheels: {
            lift: { ...createDefaultRGBWheel(), ...clip.colorGrading.wheels?.lift },
            gamma: { ...createDefaultRGBWheel(), ...clip.colorGrading.wheels?.gamma },
            gain: { ...createDefaultRGBWheel(), ...clip.colorGrading.wheels?.gain },
          },
          curves: {
            master: clip.colorGrading.curves?.master ?? [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            red: clip.colorGrading.curves?.red ?? [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            green: clip.colorGrading.curves?.green ?? [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            blue: clip.colorGrading.curves?.blue ?? [{ x: 0, y: 0 }, { x: 1, y: 1 }],
          },
          chromaKey: {
            ...createDefaultColorGrading().chromaKey,
            ...clip.colorGrading.chromaKey,
          },
        }
      : createDefaultColorGrading(),
    audioFx: clip.audioFx ? { ...createDefaultAudioChain(), ...clip.audioFx } : createDefaultAudioChain(),
  };
}

/**
 * Safely migrates any v1 or partial ProjectData from IndexedDB or JSON import
 * to the latest schema without losing clips, tracks, or asset references.
 */
export function migrateProject(raw: ProjectData): ProjectData {
  return {
    ...raw,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    canvas: {
      preset: raw.canvas?.preset ?? '16:9',
      width: raw.canvas?.width || 1920,
      height: raw.canvas?.height || 1080,
      backgroundColor: raw.canvas?.backgroundColor || '#000000',
      fps: raw.canvas?.fps || 30,
    },
    tracks: (raw.tracks ?? []).map((t) => ({
      ...t,
      solo: t.solo ?? false,
      audioFx: t.audioFx ? { ...createDefaultAudioChain(), ...t.audioFx } : createDefaultAudioChain(),
    })),
    clips: (raw.clips ?? []).map(migrateClip),
    assetIds: Array.isArray(raw.assetIds) ? raw.assetIds : [],
    markers: Array.isArray(raw.markers) ? raw.markers : [],
    trackGroups: Array.isArray(raw.trackGroups) ? raw.trackGroups : [],
    sequences: Array.isArray(raw.sequences)
      ? raw.sequences.map((seq) => ({
          ...seq,
          tracks: seq.tracks ?? [],
          clips: (seq.clips ?? []).map(migrateClip),
        }))
      : [],
    multiCamGroups: Array.isArray(raw.multiCamGroups) ? raw.multiCamGroups : [],
    masterAudio: raw.masterAudio
      ? { ...createDefaultMasterAudio(), ...raw.masterAudio }
      : createDefaultMasterAudio(),
    versions: Array.isArray(raw.versions) ? raw.versions : [],
  };
}
