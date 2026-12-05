import type { AudioChainConfig, MediaAsset, ProjectData, TimelineClip, Track } from '../types/editor';
import { evaluateKeyframeProperty } from './keyframes';
import { createDefaultAudioChain, createDefaultMasterAudio } from './migrations';

/**
 * Computes whether a track should produce audio considering mute & solo states across all tracks.
 */
export function isTrackAudible(track: Track, allTracks: Track[]): boolean {
  if (track.muted) return false;
  const anySolo = allTracks.some((t) => Boolean(t.solo));
  if (anySolo && !track.solo) return false;
  return true;
}

/**
 * Computes ducking gain multiplier at a given timeline timestamp for a clip/track with ducking enabled.
 * Foreground voice/audio clips on non-ducked tracks trigger smooth attenuation.
 */
export function computeDuckingMultiplier(
  project: ProjectData,
  targetClip: TimelineClip,
  targetTrack: Track | undefined,
  timelineTime: number
): number {
  const duckEnabled = Boolean(targetClip.audioFx?.duckingEnabled || targetTrack?.audioFx?.duckingEnabled);
  if (!duckEnabled) return 1;

  const amount = Math.max(
    targetClip.audioFx?.duckingAmount ?? 0,
    targetTrack?.audioFx?.duckingAmount ?? 0
  );
  const attenuation = Math.max(0.08, 1 - amount / 100);

  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));
  const foregroundActive = project.clips.some((other) => {
    if (other.id === targetClip.id) return false;
    if (other.type !== 'audio' && other.type !== 'video') return false;
    if (other.muted || other.volume <= 0) return false;
    const otherTrack = trackMap.get(other.trackId);
    if (!otherTrack || !isTrackAudible(otherTrack, project.tracks)) return false;
    // Foreground clip is one that is NOT itself ducked
    if (other.audioFx?.duckingEnabled || otherTrack.audioFx?.duckingEnabled) return false;
    return timelineTime >= other.startTime && timelineTime <= other.startTime + other.duration;
  });

  return foregroundActive ? attenuation : 1;
}

/**
 * Computes instantaneous gain (0..2) for a clip at timelineTime including fades, keyframes, and ducking.
 */
export function computeClipGainAtTime(
  project: ProjectData,
  clip: TimelineClip,
  track: Track | undefined,
  timelineTime: number,
  masterMuted: boolean
): number {
  if (masterMuted || project.masterAudio?.muted || clip.muted) return 0;
  if (track && !isTrackAudible(track, project.tracks)) return 0;

  if (project.multiCamGroups && project.multiCamGroups.length > 0) {
    for (const group of project.multiCamGroups) {
      const angleIdx = group.angleClipIds.indexOf(clip.id);
      if (angleIdx !== -1) {
        let activeIdx = group.activeAngleIndex ?? 0;
        if (group.cuts && group.cuts.length > 0) {
          const sorted = [...group.cuts].sort((a, b) => a.time - b.time);
          for (const cut of sorted) {
            if (timelineTime >= cut.time) activeIdx = cut.angleIndex;
          }
        }
        if (angleIdx !== Math.max(0, Math.min(group.angleClipIds.length - 1, activeIdx))) {
          return 0;
        }
      }
    }
  }

  const localTime = timelineTime - clip.startTime;
  if (localTime < 0 || localTime > clip.duration) return 0;

  const keyframedVol = evaluateKeyframeProperty(clip.keyframes, 'volume', localTime, clip.volume);
  let gain = Math.max(0, Math.min(2, keyframedVol / 100));

  if (clip.fadeIn > 0 && localTime < clip.fadeIn) {
    gain *= Math.max(0, localTime / clip.fadeIn);
  }
  const rem = clip.duration - localTime;
  if (clip.fadeOut > 0 && rem < clip.fadeOut) {
    gain *= Math.max(0, rem / clip.fadeOut);
  }

  gain *= computeDuckingMultiplier(project, clip, track, timelineTime);
  gain *= (project.masterAudio?.gain ?? 100) / 100;
  return Math.max(0, Math.min(2, gain));
}

/**
 * Builds a Web Audio processing chain (3-band EQ, high-pass noise filter, compressor, limiter)
 * usable on both real-time AudioContext and OfflineAudioContext for preview/export parity.
 */
export function connectAudioProcessingChain(
  ctx: BaseAudioContext,
  input: AudioNode,
  output: AudioNode,
  fx: AudioChainConfig
): AudioNode {
  let tail: AudioNode = input;

  // Noise reduction gentle high-pass + mid-clarity cut
  if (fx.noiseReduction > 0) {
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 60 + (fx.noiseReduction / 100) * 180;
    tail.connect(hp);
    tail = hp;
  }

  // 3-Band EQ
  if (fx.eqLow !== 0) {
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 140;
    low.gain.value = fx.eqLow;
    tail.connect(low);
    tail = low;
  }
  if (fx.eqMid !== 0) {
    const mid = ctx.createBiquadFilter();
    mid.type = 'peaking';
    mid.frequency.value = 1200;
    mid.Q.value = 1.0;
    mid.gain.value = fx.eqMid;
    tail.connect(mid);
    tail = mid;
  }
  if (fx.eqHigh !== 0) {
    const high = ctx.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = 5500;
    high.gain.value = fx.eqHigh;
    tail.connect(high);
    tail = high;
  }

  // Dynamics Compressor
  if (fx.compressorEnabled) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = fx.compressorThreshold;
    comp.ratio.value = fx.compressorRatio;
    comp.attack.value = 0.008;
    comp.release.value = 0.16;
    tail.connect(comp);
    tail = comp;
  }

  // Brickwall Safety Limiter
  if (fx.limiterEnabled) {
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.06;
    tail.connect(limiter);
    tail = limiter;
  }

  tail.connect(output);
  return tail;
}

/**
 * Reverses an AudioBuffer in place (used when clip.reversed is enabled).
 */
export function reverseAudioBuffer(ctx: BaseAudioContext, source: AudioBuffer): AudioBuffer {
  const copy = ctx.createBuffer(source.numberOfChannels, source.length, source.sampleRate);
  for (let ch = 0; ch < source.numberOfChannels; ch++) {
    const srcData = source.getChannelData(ch);
    const dstData = copy.getChannelData(ch);
    for (let i = 0; i < source.length; i++) {
      dstData[i] = srcData[source.length - 1 - i];
    }
  }
  return copy;
}

/**
 * Renders the full multi-track project audio into a stereo OfflineAudioContext AudioBuffer
 * with EQ, compression, limiting, keyframed volume automation, fades, ducking, and nested sequences.
 */
export async function mixProjectAudioOffline(
  project: ProjectData,
  assetsMap: Map<string, MediaAsset>,
  durationSec: number,
  sampleRate = 48000
): Promise<AudioBuffer | null> {
  if (durationSec <= 0) return null;

  // Flatten top-level + compound sequence audio clips
  const flattened: { clip: TimelineClip; track: Track | undefined }[] = [];
  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));

  for (const clip of project.clips) {
    const track = trackMap.get(clip.trackId);
    if (clip.type === 'compound' && clip.sequenceId) {
      const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
      if (seq) {
        const seqTrackMap = new Map(seq.tracks.map((t) => [t.id, t]));
        for (const inner of seq.clips) {
          if (inner.type === 'audio' || inner.type === 'video') {
            flattened.push({
              clip: {
                ...inner,
                startTime: clip.startTime + inner.startTime,
                volume: (inner.volume * clip.volume) / 100,
                muted: clip.muted || inner.muted,
              },
              track: seqTrackMap.get(inner.trackId),
            });
          }
        }
      }
      continue;
    }

    if ((clip.type === 'audio' || clip.type === 'video') && clip.assetId) {
      flattened.push({ clip, track });
    }
  }

  const audibleEntries = flattened.filter(({ clip, track }) => {
    if (!clip.assetId || clip.muted || clip.volume <= 0) return false;
    if (track && !isTrackAudible(track, project.tracks)) return false;
    return true;
  });

  if (audibleEntries.length === 0) return null;

  const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
  const offlineCtx = new OfflineAudioContext(2, totalSamples, sampleRate);
  const master = project.masterAudio ?? createDefaultMasterAudio();
  if (master.muted || master.gain <= 0) return null;

  const masterGain = offlineCtx.createGain();
  masterGain.gain.value = Math.max(0, Math.min(2, master.gain / 100));

  const masterFx: AudioChainConfig = {
    ...createDefaultAudioChain(),
    eqLow: master.eqLow,
    eqMid: master.eqMid,
    eqHigh: master.eqHigh,
    compressorEnabled: master.compressorEnabled,
    limiterEnabled: master.limiterEnabled,
  };
  connectAudioProcessingChain(offlineCtx, masterGain, offlineCtx.destination, masterFx);

  const decodedCache = new Map<string, AudioBuffer | null>();
  let scheduledCount = 0;

  for (const { clip, track } of audibleEntries) {
    if (!clip.assetId) continue;
    let decoded = decodedCache.get(clip.assetId);
    if (decoded === undefined) {
      const asset = assetsMap.get(clip.assetId);
      if (!asset || !asset.blob || asset.blob.size === 0) {
        decodedCache.set(clip.assetId, null);
        continue;
      }
      try {
        const buf = await asset.blob.arrayBuffer();
        decoded = await offlineCtx.decodeAudioData(buf);
        decodedCache.set(clip.assetId, decoded);
      } catch {
        decodedCache.set(clip.assetId, null);
        continue;
      }
    }

    if (!decoded) continue;

    const bufferToPlay = clip.reversed ? reverseAudioBuffer(offlineCtx, decoded) : decoded;
    const src = offlineCtx.createBufferSource();
    src.buffer = bufferToPlay;
    src.playbackRate.value = clip.speed || 1;

    const gainNode = offlineCtx.createGain();
    const start = Math.max(0, clip.startTime);
    const steps = Math.max(4, Math.min(80, Math.ceil(clip.duration * 10)));

    // Schedule automation envelope (keyframes + fades + ducking)
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      const tTimeline = start + frac * clip.duration;
      const g = computeClipGainAtTime(project, clip, track, tTimeline, false);
      const normalized = g / Math.max(0.01, master.gain / 100);
      if (i === 0) {
        gainNode.gain.setValueAtTime(Math.max(0.0001, normalized), tTimeline);
      } else {
        gainNode.gain.linearRampToValueAtTime(Math.max(0.0001, normalized), tTimeline);
      }
    }

    // Merge clip + track audio FX
    const combinedFx: AudioChainConfig = {
      ...(track?.audioFx ?? createDefaultAudioChain()),
      ...(clip.audioFx ?? {}),
      eqLow: (track?.audioFx?.eqLow ?? 0) + (clip.audioFx?.eqLow ?? 0),
      eqMid: (track?.audioFx?.eqMid ?? 0) + (clip.audioFx?.eqMid ?? 0),
      eqHigh: (track?.audioFx?.eqHigh ?? 0) + (clip.audioFx?.eqHigh ?? 0),
      compressorEnabled: Boolean(track?.audioFx?.compressorEnabled || clip.audioFx?.compressorEnabled),
      limiterEnabled: Boolean(track?.audioFx?.limiterEnabled || clip.audioFx?.limiterEnabled),
      noiseReduction: Math.max(track?.audioFx?.noiseReduction ?? 0, clip.audioFx?.noiseReduction ?? 0),
    };

    src.connect(gainNode);
    connectAudioProcessingChain(offlineCtx, gainNode, masterGain, combinedFx);

    const offset = Math.max(0, Math.min(bufferToPlay.duration - 0.01, clip.trimStart));
    const playDur = Math.min(bufferToPlay.duration - offset, clip.duration * (clip.speed || 1));

    if (playDur > 0.01) {
      src.start(start, offset, playDur);
      scheduledCount += 1;
    }
  }

  if (scheduledCount === 0) return null;
  return await offlineCtx.startRendering();
}
