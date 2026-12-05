import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { MediaAsset, ProjectData, RendererBackendPreference, TimelineClip } from '../types/editor';
import { mixProjectAudioOffline } from './audioEngine';
import { renderProjectFrame, type MediaSourceMap } from './compositor';
import { evaluateClipSourceTime } from './keyframes';
import { isClipActiveInMulticam } from '../engine/renderer/hybridCompositor';

export type ExportFormat = 'mp4' | 'webm';
export type ExportResolution = '720p' | '1080p' | '1440p' | '4k' | 'native';
export type ExportQuality = 'standard' | 'high' | 'studio';

export interface ExportOptions {
  format: ExportFormat;
  resolution: ExportResolution;
  fps: 24 | 30 | 60;
  quality: ExportQuality;
  rendererPreference?: RendererBackendPreference;
}

export interface ExportProgress {
  phase: 'preparing' | 'audio' | 'rendering' | 'muxing' | 'complete';
  percent: number;
  message: string;
  currentFrame?: number;
  totalFrames?: number;
  etaSeconds?: number;
}

export interface ExportResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  duration: number;
  width: number;
  height: number;
  engine: 'webcodecs-mp4' | 'mediarecorder-webm';
}

export interface ExportCapabilities {
  webcodecsVideo: boolean;
  webcodecsAudio: boolean;
  matchedH264Codec: string;
  webmVp9: boolean;
  webmVp8: boolean;
  recommendedEngine: 'webcodecs-mp4' | 'mediarecorder-webm' | 'unsupported';
}

export function getProjectDuration(project: ProjectData): number {
  if (project.clips.length === 0) return 0;
  return Math.max(...project.clips.map((c) => c.startTime + c.duration));
}

export function computeExportDimensions(
  project: ProjectData,
  resolution: ExportResolution
): { width: number; height: number } {
  const baseW = project.canvas.width;
  const baseH = project.canvas.height;
  let w = baseW;
  let h = baseH;

  if (resolution !== 'native') {
    const targetShort =
      resolution === '4k'
        ? 2160
        : resolution === '1440p'
          ? 1440
          : resolution === '1080p'
            ? 1080
            : 720;
    const aspect = baseW / Math.max(1, baseH);
    if (baseW >= baseH) {
      h = targetShort;
      w = Math.round(h * aspect);
    } else {
      w = targetShort;
      h = Math.round(w / aspect);
    }
  }

  // Video codecs (H.264 / VP9) require even dimensions
  w = Math.max(2, Math.round(w / 2) * 2);
  h = Math.max(2, Math.round(h / 2) * 2);
  return { width: w, height: h };
}

export async function checkWebCodecsSupport(
  width: number,
  height: number,
  fps: number
): Promise<{
  videoSupported: boolean;
  audioSupported: boolean;
  videoCodec: string;
}> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return { videoSupported: false, audioSupported: false, videoCodec: '' };
  }

  const codecs = ['avc1.640033', 'avc1.4d0032', 'avc1.4d002a', 'avc1.42001f', 'avc1.42E01E'];
  let matchedCodec = '';

  for (const codec of codecs) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate: getVideoBitrate(width, height, 'high'),
        framerate: fps,
      });
      if (support.supported) {
        matchedCodec = codec;
        break;
      }
    } catch {
      // try next codec
    }
  }

  let audioSupported = false;
  if (typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined') {
    try {
      const aSup = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        numberOfChannels: 2,
        sampleRate: 48000,
        bitrate: 128000,
      });
      audioSupported = Boolean(aSup.supported);
    } catch {
      audioSupported = false;
    }
  }

  return {
    videoSupported: Boolean(matchedCodec),
    audioSupported,
    videoCodec: matchedCodec,
  };
}

export async function detectExportCapabilities(
  width: number,
  height: number,
  fps: number
): Promise<ExportCapabilities> {
  const wc = await checkWebCodecsSupport(width, height, fps);
  const hasMR = typeof MediaRecorder !== 'undefined';
  const webmVp9 = hasMR && MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus');
  const webmVp8 = hasMR && MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus');

  const recommendedEngine = wc.videoSupported
    ? 'webcodecs-mp4'
    : webmVp9 || webmVp8 || (hasMR && MediaRecorder.isTypeSupported('video/webm'))
      ? 'mediarecorder-webm'
      : 'unsupported';

  return {
    webcodecsVideo: wc.videoSupported,
    webcodecsAudio: wc.audioSupported,
    matchedH264Codec: wc.videoCodec,
    webmVp9,
    webmVp8,
    recommendedEngine,
  };
}

interface VisualClipDescriptor {
  key: string;
  assetId: string;
  type: 'video' | 'image';
}

function collectUsedVisualDescriptors(project: ProjectData): {
  videoClips: VisualClipDescriptor[];
  imageAssetIds: Set<string>;
} {
  const videoClips: VisualClipDescriptor[] = [];
  const seenVideoKeys = new Set<string>();
  const imageAssetIds = new Set<string>();
  const seenSeqs = new Set<string>();

  const addFromList = (clips: TimelineClip[]) => {
    for (const clip of clips) {
      if (clip.type === 'video' && clip.assetId) {
        if (!seenVideoKeys.has(clip.id)) {
          seenVideoKeys.add(clip.id);
          videoClips.push({ key: clip.id, assetId: clip.assetId, type: 'video' });
        }
      } else if (clip.type === 'image' && clip.assetId) {
        imageAssetIds.add(clip.assetId);
      } else if (clip.type === 'compound' && clip.sequenceId && !seenSeqs.has(clip.sequenceId)) {
        seenSeqs.add(clip.sequenceId);
        const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
        if (seq) addFromList(seq.clips);
      }
    }
  };
  addFromList(project.clips);
  return { videoClips, imageAssetIds };
}

async function preloadVisualElements(
  project: ProjectData,
  assetsMap: Map<string, MediaAsset>
): Promise<{ mediaMap: MediaSourceMap; cleanup: () => void }> {
  const mediaMap: MediaSourceMap = new Map();
  const { videoClips, imageAssetIds } = collectUsedVisualDescriptors(project);

  const loaders: Promise<void>[] = [];
  for (const assetId of imageAssetIds) {
    const asset = assetsMap.get(assetId);
    // Always use full-resolution original asset for final export (never proxy)
    if (!asset || asset.missing || !asset.objectUrl || asset.type !== 'image') continue;
    loaders.push(
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          mediaMap.set(assetId, img);
          resolve();
        };
        img.onerror = () => resolve();
        img.src = asset.objectUrl;
      })
    );
  }

  for (const vc of videoClips) {
    const asset = assetsMap.get(vc.assetId);
    if (!asset || asset.missing || !asset.objectUrl || asset.type !== 'video') continue;
    loaders.push(
      new Promise((resolve) => {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.src = asset.objectUrl;
        const done = () => {
          mediaMap.set(vc.key, video);
          resolve();
        };
        video.onloadeddata = done;
        video.onerror = () => resolve();
        setTimeout(done, 10000);
      })
    );
  }

  await Promise.all(loaders);

  const cleanup = () => {
    for (const el of mediaMap.values()) {
      if (el instanceof HTMLVideoElement) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    }
    mediaMap.clear();
  };

  return { mediaMap, cleanup };
}

function seekVideoTo(video: HTMLVideoElement, targetTime: number): Promise<void> {
  const maxDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration - 0.01 : targetTime;
  const safeTarget = Math.max(0, Math.min(maxDur, targetTime));
  if (Math.abs(video.currentTime - safeTarget) < 0.012 && video.readyState >= 2) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', finish);
      resolve();
    };
    video.addEventListener('seeked', finish);
    try {
      video.currentTime = safeTarget;
    } catch {
      finish();
    }
    setTimeout(finish, 400);
  });
}

export function collectActiveVideoSeeks(
  project: ProjectData,
  t: number,
  mediaMap: MediaSourceMap
): { videoEl: HTMLVideoElement; sourceTime: number; clipId: string }[] {
  const seeks: { videoEl: HTMLVideoElement; sourceTime: number; clipId: string }[] = [];
  const hiddenTracks = new Set(project.tracks.filter((tr) => tr.hidden).map((tr) => tr.id));

  for (const clip of project.clips) {
    if (hiddenTracks.has(clip.trackId)) continue;
    if (t < clip.startTime || t > clip.startTime + clip.duration) continue;
    if (!isClipActiveInMulticam(project, clip.id, t)) continue;

    if (clip.type === 'video' && clip.assetId) {
      const videoEl = mediaMap.get(clip.id) ?? mediaMap.get(clip.assetId);
      if (videoEl instanceof HTMLVideoElement) {
        seeks.push({
          clipId: clip.id,
          videoEl,
          sourceTime: evaluateClipSourceTime(clip, t - clip.startTime),
        });
      }
    } else if (clip.type === 'compound' && clip.sequenceId) {
      const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
      if (seq) {
        const seqHidden = new Set(seq.tracks.filter((tr) => tr.hidden).map((tr) => tr.id));
        const innerT = evaluateClipSourceTime(clip, t - clip.startTime);
        for (const inner of seq.clips) {
          if (inner.type !== 'video' || !inner.assetId || seqHidden.has(inner.trackId)) continue;
          if (innerT >= inner.startTime && innerT <= inner.startTime + inner.duration) {
            const videoEl = mediaMap.get(inner.id) ?? mediaMap.get(inner.assetId);
            if (videoEl instanceof HTMLVideoElement) {
              seeks.push({
                clipId: inner.id,
                videoEl,
                sourceTime: evaluateClipSourceTime(inner, innerT - inner.startTime),
              });
            }
          }
        }
      }
    }
  }

  return seeks;
}

export function getVideoBitrate(width: number, height: number, quality: ExportQuality): number {
  const pixels = width * height;
  const base =
    pixels > 2560 * 1440
      ? 24_000_000
      : pixels > 1920 * 1080
        ? 14_000_000
        : pixels >= 1280 * 720
          ? 6_000_000
          : 3_000_000;
  const mult = quality === 'studio' ? 1.55 : quality === 'high' ? 1.0 : 0.65;
  return Math.round(base * mult);
}

export async function exportProjectVideo(
  project: ProjectData,
  assets: MediaAsset[],
  options: ExportOptions,
  onProgress: (p: ExportProgress) => void,
  signal?: AbortSignal
): Promise<ExportResult> {
  const duration = getProjectDuration(project);
  if (duration <= 0.05) {
    throw new Error('Your timeline is empty. Add at least one clip before exporting.');
  }

  const { width, height } = computeExportDimensions(project, options.resolution);
  const fps = options.fps;
  const assetsMap = new Map(assets.map((a) => [a.id, a]));
  const safeTitle = (project.title || 'ClipForge_Export').replace(/[^a-zA-Z0-9_-]+/g, '_');

  onProgress({ phase: 'preparing', percent: 4, message: 'Loading full-resolution media sources...' });
  const { mediaMap, cleanup } = await preloadVisualElements(project, assetsMap);

  try {
    if (signal?.aborted) throw new Error('Export cancelled');

    onProgress({
      phase: 'audio',
      percent: 12,
      message: 'Mixing multi-track audio, EQ, compression & ducking...',
    });
    const mixedAudio = await mixProjectAudioOffline(project, assetsMap, duration, 48000);
    if (signal?.aborted) throw new Error('Export cancelled');

    const wcSupport =
      options.format === 'mp4'
        ? await checkWebCodecsSupport(width, height, fps)
        : { videoSupported: false, audioSupported: false, videoCodec: '' };

    const rendererPreference = options.rendererPreference ?? 'auto';

    if (options.format === 'mp4' && wcSupport.videoSupported) {
      return await exportWithWebCodecsMP4({
        project,
        mediaMap,
        mixedAudio,
        width,
        height,
        fps,
        duration,
        quality: options.quality,
        rendererPreference,
        videoCodec: wcSupport.videoCodec,
        audioSupported: wcSupport.audioSupported,
        safeTitle,
        onProgress,
        signal,
      });
    }

    if (typeof MediaRecorder === 'undefined') {
      throw new Error(
        'Neither WebCodecs H.264 nor MediaRecorder WebM encoding is available in this browser.'
      );
    }

    // Fallback to MediaRecorder (WebM)
    return await exportWithMediaRecorder({
      project,
      mediaMap,
      mixedAudio,
      width,
      height,
      fps,
      duration,
      quality: options.quality,
      rendererPreference,
      safeTitle,
      onProgress,
      signal,
    });
  } finally {
    cleanup();
  }
}

async function exportWithWebCodecsMP4(params: {
  project: ProjectData;
  mediaMap: MediaSourceMap;
  mixedAudio: AudioBuffer | null;
  width: number;
  height: number;
  fps: 24 | 30 | 60;
  duration: number;
  quality: ExportQuality;
  rendererPreference: RendererBackendPreference;
  videoCodec: string;
  audioSupported: boolean;
  safeTitle: string;
  onProgress: (p: ExportProgress) => void;
  signal?: AbortSignal;
}): Promise<ExportResult> {
  const {
    project,
    mediaMap,
    mixedAudio,
    width,
    height,
    fps,
    duration,
    quality,
    rendererPreference,
    videoCodec,
    audioSupported,
    safeTitle,
    onProgress,
    signal,
  } = params;

  const hasAudio = Boolean(mixedAudio && audioSupported);
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
    },
    audio: hasAudio
      ? {
          codec: 'aac',
          numberOfChannels: 2,
          sampleRate: 48000,
        }
      : undefined,
    fastStart: 'in-memory',
  });

  let encodeError: Error | null = null;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => {
      encodeError = e instanceof Error ? e : new Error(String(e));
    },
  });

  videoEncoder.configure({
    codec: videoCodec,
    width,
    height,
    bitrate: getVideoBitrate(width, height, quality),
    framerate: fps,
  });

  let audioEncoder: AudioEncoder | null = null;
  if (hasAudio && mixedAudio) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (e) => {
        encodeError = e instanceof Error ? e : new Error(String(e));
      },
    });
    audioEncoder.configure({
      codec: 'mp4a.40.2',
      numberOfChannels: 2,
      sampleRate: 48000,
      bitrate: 160_000,
    });

    const ch0 = mixedAudio.getChannelData(0);
    const ch1 = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : ch0;
    const chunkSize = 1024;
    for (let offset = 0; offset < mixedAudio.length; offset += chunkSize) {
      const frames = Math.min(chunkSize, mixedAudio.length - offset);
      const planar = new Float32Array(frames * 2);
      planar.set(ch0.subarray(offset, offset + frames), 0);
      planar.set(ch1.subarray(offset, offset + frames), frames);

      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: 48000,
        numberOfFrames: frames,
        numberOfChannels: 2,
        timestamp: Math.round((offset / 48000) * 1_000_000),
        data: planar,
      });
      audioEncoder.encode(audioData);
      audioData.close();
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;

  const totalFrames = Math.max(1, Math.ceil(duration * fps));
  const renderStartedAt = performance.now();

  try {
    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (signal?.aborted) {
        throw new Error('Export cancelled');
      }
      if (encodeError) throw encodeError;

      const t = frameIdx / fps;
      const seeks = collectActiveVideoSeeks(project, t, mediaMap);
      if (seeks.length > 0) {
        await Promise.all(seeks.map((s) => seekVideoTo(s.videoEl, s.sourceTime)));
      }

      renderProjectFrame(ctx, project, t, mediaMap, width, height, rendererPreference);

      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(t * 1_000_000),
        duration: Math.round((1 / fps) * 1_000_000),
      });
      const keyFrame = frameIdx % (fps * 2) === 0;
      videoEncoder.encode(frame, { keyFrame });
      frame.close();

      while (videoEncoder.encodeQueueSize > 6) {
        if (signal?.aborted) throw new Error('Export cancelled');
        await new Promise((r) => setTimeout(r, 4));
      }

      if (frameIdx % 4 === 0) {
        const pct = 18 + Math.round((frameIdx / totalFrames) * 74);
        const elapsedSec = (performance.now() - renderStartedAt) / 1000;
        const framesPerSec = frameIdx > 4 ? frameIdx / Math.max(0.1, elapsedSec) : 0;
        const etaSeconds =
          framesPerSec > 0 ? Math.max(1, Math.round((totalFrames - frameIdx) / framesPerSec)) : undefined;

        onProgress({
          phase: 'rendering',
          percent: pct,
          message: `Rendering frame ${frameIdx + 1} of ${totalFrames} (${width}×${height})`,
          currentFrame: frameIdx + 1,
          totalFrames,
          etaSeconds,
        });
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    onProgress({ phase: 'muxing', percent: 95, message: 'Finalizing MP4 container...' });
    await videoEncoder.flush();
    if (audioEncoder) {
      await audioEncoder.flush();
    }
    muxer.finalize();
  } finally {
    try {
      if (videoEncoder.state !== 'closed') videoEncoder.close();
    } catch {
      // ignore
    }
    try {
      if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
    } catch {
      // ignore
    }
    canvas.width = 1;
    canvas.height = 1;
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' });

  onProgress({ phase: 'complete', percent: 100, message: 'Export complete' });
  return {
    blob,
    filename: `${safeTitle}.mp4`,
    mimeType: 'video/mp4',
    duration,
    width,
    height,
    engine: 'webcodecs-mp4',
  };
}

async function exportWithMediaRecorder(params: {
  project: ProjectData;
  mediaMap: MediaSourceMap;
  mixedAudio: AudioBuffer | null;
  width: number;
  height: number;
  fps: 24 | 30 | 60;
  duration: number;
  quality: ExportQuality;
  rendererPreference: RendererBackendPreference;
  safeTitle: string;
  onProgress: (p: ExportProgress) => void;
  signal?: AbortSignal;
}): Promise<ExportResult> {
  const {
    project,
    mediaMap,
    mixedAudio,
    width,
    height,
    fps,
    duration,
    quality,
    rendererPreference,
    safeTitle,
    onProgress,
    signal,
  } = params;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;

  const canvasStream = canvas.captureStream(fps);
  let audioCtx: AudioContext | null = null;
  let audioSource: AudioBufferSourceNode | null = null;

  if (mixedAudio) {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioCtx();
    const dest = audioCtx.createMediaStreamDestination();
    audioSource = audioCtx.createBufferSource();
    audioSource.buffer = mixedAudio;
    audioSource.connect(dest);
    dest.stream.getAudioTracks().forEach((tr) => canvasStream.addTrack(tr));
  }

  const mimeCandidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';

  const recorder = new MediaRecorder(canvasStream, {
    mimeType,
    videoBitsPerSecond: getVideoBitrate(width, height, quality),
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  return new Promise<ExportResult>((resolve, reject) => {
    let rafId = 0;
    let stopped = false;

    const cleanupResources = () => {
      try {
        audioSource?.stop();
        audioCtx?.close();
      } catch {
        // ignore
      }
      canvasStream.getTracks().forEach((tr) => tr.stop());
      canvas.width = 1;
      canvas.height = 1;
    };

    recorder.onstop = () => {
      cleanupResources();
      if (signal?.aborted) {
        reject(new Error('Export cancelled'));
        return;
      }
      const blob = new Blob(chunks, { type: mimeType });
      onProgress({ phase: 'complete', percent: 100, message: 'Export complete' });
      resolve({
        blob,
        filename: `${safeTitle}.webm`,
        mimeType: 'video/webm',
        duration,
        width,
        height,
        engine: 'mediarecorder-webm',
      });
    };

    recorder.onerror = () => {
      cleanupResources();
      reject(new Error('MediaRecorder encoding failed.'));
    };

    recorder.start(200);
    audioSource?.start(0);
    const startWall = performance.now();

    const step = () => {
      if (stopped) return;
      if (signal?.aborted) {
        stopped = true;
        cancelAnimationFrame(rafId);
        recorder.stop();
        return;
      }

      const elapsed = (performance.now() - startWall) / 1000;
      const t = Math.min(duration, elapsed);

      const seeks = collectActiveVideoSeeks(project, t, mediaMap);
      for (const s of seeks) {
        if (Math.abs(s.videoEl.currentTime - s.sourceTime) > 0.08) {
          try {
            const maxDur = Number.isFinite(s.videoEl.duration) ? s.videoEl.duration : s.sourceTime;
            s.videoEl.currentTime = Math.max(0, Math.min(maxDur, s.sourceTime));
          } catch {
            // ignore
          }
        }
      }

      renderProjectFrame(ctx, project, t, mediaMap, width, height, rendererPreference);

      const pct = Math.min(96, 15 + Math.round((t / duration) * 81));
      const etaSeconds = Math.max(0, Math.round(duration - t));
      onProgress({
        phase: 'rendering',
        percent: pct,
        message: `Encoding WebM (${t.toFixed(1)}s / ${duration.toFixed(1)}s)`,
        etaSeconds,
      });

      if (t >= duration) {
        stopped = true;
        onProgress({ phase: 'muxing', percent: 98, message: 'Finalizing WebM file...' });
        setTimeout(() => recorder.stop(), 120);
        return;
      }
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
  });
}
