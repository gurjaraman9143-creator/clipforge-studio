import type { MediaAsset, MediaType } from '../types/editor';
import { generateId } from './timecode';

let workerInstance: Worker | null = null;
let workerFailed = false;

function getMediaWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  if (!workerInstance) {
    try {
      workerInstance = new Worker(new URL('../workers/mediaWorker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      workerFailed = true;
      return null;
    }
  }
  return workerInstance;
}

function runWorkerTask<T>(payload: unknown, transfer?: Transferable[], signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Import cancelled'));
      return;
    }
    const worker = getMediaWorker();
    if (!worker) {
      reject(new Error('Worker unavailable'));
      return;
    }

    const id = generateId('wk');
    const onMessage = (e: MessageEvent<{ id: string; ok: boolean; result: T; error?: string }>) => {
      if (e.data?.id !== id) return;
      cleanup();
      if (e.data.ok) resolve(e.data.result);
      else reject(new Error(e.data.error || 'Worker error'));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Import cancelled'));
    };
    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      signal?.removeEventListener('abort', onAbort);
    };

    worker.addEventListener('message', onMessage);
    signal?.addEventListener('abort', onAbort);
    worker.postMessage({ ...(payload as Record<string, unknown>), id }, transfer ?? []);
  });
}

export async function computeBlobHash(blob: Blob, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('Import cancelled');
  // Hash full buffer up to 48MB (covering all cloud-uploadable <=44MB assets for exact server SHA-256 match); slice first 8MB on giant local-only videos
  const slice = blob.size > 48 * 1024 * 1024 ? blob.slice(0, 8 * 1024 * 1024) : blob;
  const buffer = await slice.arrayBuffer();
  if (signal?.aborted) throw new Error('Import cancelled');

  try {
    const hash = await runWorkerTask<string>({ type: 'hash', buffer }, [buffer], signal);
    return `${hash}_${blob.size}`;
  } catch (err) {
    if (err instanceof Error && err.message === 'Import cancelled') throw err;
    const digest = await crypto.subtle.digest('SHA-256', await slice.arrayBuffer());
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return `${hex}_${blob.size}`;
  }
}

export function detectMediaType(file: File): MediaType | null {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('audio/')) return 'audio';
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv'].includes(ext)) return 'video';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'ogg', 'aac', 'm4a', 'flac', 'opus'].includes(ext)) return 'audio';
  return null;
}

async function computeAudioPeaks(
  blob: Blob,
  buckets = 96,
  signal?: AbortSignal
): Promise<{ peaks: number[]; duration?: number }> {
  if (signal?.aborted) throw new Error('Import cancelled');
  if (blob.size > 80 * 1024 * 1024) {
    return { peaks: Array.from({ length: buckets }, (_, i) => 0.25 + 0.35 * Math.abs(Math.sin(i * 0.45))) };
  }
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return { peaks: [] };
    const ctx = new AudioCtx();
    const arrayBuffer = await blob.arrayBuffer();
    if (signal?.aborted) {
      await ctx.close();
      throw new Error('Import cancelled');
    }
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const channelData = audioBuffer.getChannelData(0);
    const duration = audioBuffer.duration;
    await ctx.close();

    try {
      const copy = new Float32Array(channelData);
      const peaks = await runWorkerTask<number[]>(
        { type: 'peaks', channelData: copy, buckets },
        [copy.buffer],
        signal
      );
      return { peaks, duration };
    } catch {
      const step = Math.max(1, Math.floor(channelData.length / buckets));
      const peaks: number[] = [];
      let maxPeak = 0.001;
      for (let i = 0; i < buckets; i++) {
        const start = i * step;
        const end = Math.min(channelData.length, start + step);
        let max = 0;
        for (let j = start; j < end; j += Math.max(1, Math.floor(step / 32))) {
          const val = Math.abs(channelData[j]);
          if (val > max) max = val;
        }
        if (max > maxPeak) maxPeak = max;
        peaks.push(max);
      }
      return {
        peaks: peaks.map((p) => Math.max(0.06, Math.min(1, p / maxPeak))),
        duration,
      };
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'Import cancelled') throw err;
    return { peaks: [] };
  }
}

function processVideoMetadata(
  objectUrl: string,
  signal?: AbortSignal
): Promise<{ duration: number; width: number; height: number; thumbnailUrl: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Import cancelled'));
      return;
    }

    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = objectUrl;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      video.pause();
      video.removeAttribute('src');
      video.load();
    };

    const onAbort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(new Error('Import cancelled'));
    };
    signal?.addEventListener('abort', onAbort);

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out reading video metadata. The codec may be unsupported by this browser.'));
    }, 12000);

    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 5;
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 720;
      const seekTarget = Math.min(duration * 0.15, 1.0);
      video.currentTime = seekTarget;
      video.dataset.metaReady = '1';
      if (video.readyState >= 2 && seekTarget === 0) {
        captureFrame(width, height, duration);
      }
    };

    const captureFrame = (width: number, height: number, duration: number) => {
      clearTimeout(timeout);
      const canvas = document.createElement('canvas');
      try {
        const thumbW = 320;
        const thumbH = Math.max(1, Math.round((height / Math.max(1, width)) * thumbW));
        canvas.width = thumbW;
        canvas.height = thumbH;
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.drawImage(video, 0, 0, thumbW, thumbH);
        const thumbnailUrl = canvas.toDataURL('image/jpeg', 0.78);
        cleanup();
        resolve({ duration, width, height, thumbnailUrl });
      } catch {
        cleanup();
        resolve({ duration, width, height, thumbnailUrl: '' });
      } finally {
        canvas.width = 1;
        canvas.height = 1;
      }
    };

    video.onseeked = () => {
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 5;
      captureFrame(video.videoWidth || 1280, video.videoHeight || 720, duration);
    };

    video.onerror = () => {
      clearTimeout(timeout);
      cleanup();
      reject(new Error('Unsupported video format or corrupted media file.'));
    };
  });
}

function processImageMetadata(
  objectUrl: string,
  signal?: AbortSignal
): Promise<{ width: number; height: number; thumbnailUrl: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Import cancelled'));
      return;
    }
    const img = new Image();
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
    };
    const onAbort = () => {
      cleanup();
      img.src = '';
      reject(new Error('Import cancelled'));
    };
    signal?.addEventListener('abort', onAbort);

    img.onload = () => {
      cleanup();
      const width = img.naturalWidth || 1080;
      const height = img.naturalHeight || 1080;
      const canvas = document.createElement('canvas');
      const thumbW = 320;
      const thumbH = Math.max(1, Math.round((height / Math.max(1, width)) * thumbW));
      canvas.width = thumbW;
      canvas.height = thumbH;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.drawImage(img, 0, 0, thumbW, thumbH);
      const thumbnailUrl = canvas.toDataURL('image/jpeg', 0.8);
      canvas.width = 1;
      canvas.height = 1;
      resolve({
        width,
        height,
        thumbnailUrl,
      });
    };
    img.onerror = () => {
      cleanup();
      reject(new Error('Unable to decode image file.'));
    };
    img.src = objectUrl;
  });
}

function processAudioMetadata(objectUrl: string, signal?: AbortSignal): Promise<{ duration: number }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Import cancelled'));
      return;
    }
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Import cancelled'));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out reading audio metadata.'));
    }, 10000);
    signal?.addEventListener('abort', onAbort);

    audio.onloadedmetadata = () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 10;
      cleanup();
      resolve({ duration: dur });
    };
    audio.onerror = () => {
      cleanup();
      reject(new Error('Unsupported audio format.'));
    };
    audio.src = objectUrl;
  });
}

export async function processImportedFile(
  file: File,
  signal?: AbortSignal
): Promise<MediaAsset> {
  const type = detectMediaType(file);
  if (!type) {
    throw new Error(`Unsupported file type: ${file.name}`);
  }

  const hash = await computeBlobHash(file, signal);
  const objectUrl = URL.createObjectURL(file);

  try {
    if (type === 'video') {
      const meta = await processVideoMetadata(objectUrl, signal);
      const { peaks } = await computeAudioPeaks(file, 72, signal);
      return {
        id: generateId('asset'),
        name: file.name,
        type: 'video',
        mimeType: file.type || 'video/mp4',
        size: file.size,
        duration: meta.duration,
        width: meta.width,
        height: meta.height,
        thumbnailUrl: meta.thumbnailUrl,
        waveformPeaks: peaks,
        objectUrl,
        blob: file,
        createdAt: Date.now(),
        hash,
        missing: false,
      };
    }

    if (type === 'image') {
      const meta = await processImageMetadata(objectUrl, signal);
      return {
        id: generateId('asset'),
        name: file.name,
        type: 'image',
        mimeType: file.type || 'image/png',
        size: file.size,
        duration: 5,
        width: meta.width,
        height: meta.height,
        thumbnailUrl: meta.thumbnailUrl,
        objectUrl,
        blob: file,
        createdAt: Date.now(),
        hash,
        missing: false,
      };
    }

    const [audioMeta, decoded] = await Promise.all([
      processAudioMetadata(objectUrl, signal).catch(() => ({ duration: 0 })),
      computeAudioPeaks(file, 96, signal),
    ]);
    const duration = decoded.duration || audioMeta.duration || 10;
    return {
      id: generateId('asset'),
      name: file.name,
      type: 'audio',
      mimeType: file.type || 'audio/mpeg',
      size: file.size,
      duration,
      width: 0,
      height: 0,
      waveformPeaks: decoded.peaks.length > 0 ? decoded.peaks : Array.from({ length: 64 }, () => 0.35),
      objectUrl,
      blob: file,
      createdAt: Date.now(),
      hash,
      missing: false,
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

/**
 * Generates an editing proxy blob (max 640px edge) for heavy video or image assets.
 */
export async function generateProxyForAsset(
  asset: MediaAsset,
  maxEdge = 640
): Promise<{ proxyBlob: Blob; proxyObjectUrl: string; proxyWidth: number; proxyHeight: number } | null> {
  if (asset.type === 'audio' || asset.missing || !asset.objectUrl) return null;

  if (asset.type === 'image') {
    const img = new Image();
    img.src = asset.objectUrl;
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('Image load failed'));
    });
    const scale = Math.min(1, maxEdge / Math.max(1, img.naturalWidth, img.naturalHeight));
    const w = Math.max(2, Math.round(img.naturalWidth * scale));
    const h = Math.max(2, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const proxyBlob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.8));
    if (!proxyBlob) return null;
    return {
      proxyBlob,
      proxyObjectUrl: URL.createObjectURL(proxyBlob),
      proxyWidth: w,
      proxyHeight: h,
    };
  }

  // Video proxy via MediaRecorder (max 20s playback cap to keep generation responsive)
  if (typeof MediaRecorder === 'undefined') return null;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.src = asset.objectUrl;

  await new Promise<void>((res, rej) => {
    video.onloadedmetadata = () => res();
    video.onerror = () => rej(new Error('Video load failed'));
  });

  const scale = Math.min(1, maxEdge / Math.max(1, video.videoWidth || 1280, video.videoHeight || 720));
  const w = Math.max(2, Math.round(((video.videoWidth || 1280) * scale) / 2) * 2);
  const h = Math.max(2, Math.round(((video.videoHeight || 720) * scale) / 2) * 2);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const stream = canvas.captureStream(24);
  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 900_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  return await new Promise((resolve) => {
    let raf = 0;
    const stopAll = () => {
      cancelAnimationFrame(raf);
      video.pause();
      if (recorder.state !== 'inactive') recorder.stop();
    };

    recorder.onstop = () => {
      video.removeAttribute('src');
      video.load();
      const proxyBlob = new Blob(chunks, { type: mimeType });
      if (proxyBlob.size === 0) {
        resolve(null);
        return;
      }
      resolve({
        proxyBlob,
        proxyObjectUrl: URL.createObjectURL(proxyBlob),
        proxyWidth: w,
        proxyHeight: h,
      });
    };

    const draw = () => {
      if (video.ended || video.paused || video.currentTime >= Math.min(asset.duration, 25)) {
        stopAll();
        return;
      }
      ctx.drawImage(video, 0, 0, w, h);
      raf = requestAnimationFrame(draw);
    };

    video.currentTime = 0;
    recorder.start(150);
    video.play().then(() => {
      raf = requestAnimationFrame(draw);
    }).catch(() => {
      stopAll();
      resolve(null);
    });
  });
}

/**
 * Relinks a missing MediaAsset using a user-supplied File while keeping the asset.id intact.
 */
export async function relinkMediaAsset(existing: MediaAsset, file: File, signal?: AbortSignal): Promise<MediaAsset> {
  const fresh = await processImportedFile(file, signal);
  if (existing.objectUrl) URL.revokeObjectURL(existing.objectUrl);
  if (existing.proxyObjectUrl) URL.revokeObjectURL(existing.proxyObjectUrl);
  return {
    ...fresh,
    id: existing.id,
    createdAt: existing.createdAt,
  };
}

/**
 * Generates a real WAV Blob locally using Web Audio synthesis.
 */
export async function generateSynthesizedAudioFile(
  preset: 'ambient' | 'pulse' | 'chime',
  durationSec = 8
): Promise<File> {
  const sampleRate = 44100;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const buffer = new AudioBuffer({ length: totalSamples, numberOfChannels: 2, sampleRate });

  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.4) * Math.min(1, (durationSec - t) / 0.6);

    let sampleL = 0;
    let sampleR = 0;

    if (preset === 'ambient') {
      const freqs = [130.81, 196.0, 246.94, 293.66, 329.63];
      for (let f = 0; f < freqs.length; f++) {
        const mod = 1 + 0.002 * Math.sin(2 * Math.PI * (0.2 + f * 0.07) * t);
        sampleL += Math.sin(2 * Math.PI * freqs[f] * mod * t) * 0.12;
        sampleR += Math.sin(2 * Math.PI * freqs[f] * mod * t + 0.35 * f) * 0.12;
      }
    } else if (preset === 'pulse') {
      const beatPos = (t * 2) % 1;
      const kickEnv = Math.exp(-beatPos * 12);
      const kick = Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-beatPos * 25)) * t) * kickEnv * 0.45;
      const arpNote = [261.63, 329.63, 392.0, 523.25][Math.floor(t * 4) % 4];
      const arpEnv = Math.exp(-((t * 4) % 1) * 7);
      const arp = Math.sin(2 * Math.PI * arpNote * t) * arpEnv * 0.18;
      sampleL = kick + arp;
      sampleR = kick + arp * 0.85;
    } else {
      const chimeT = t % 2;
      const cEnv = Math.exp(-chimeT * 3.5);
      const tone = Math.sin(2 * Math.PI * 523.25 * t) * 0.25 + Math.sin(2 * Math.PI * 783.99 * t) * 0.15;
      sampleL = tone * cEnv;
      sampleR = tone * cEnv;
    }

    left[i] = Math.max(-0.95, Math.min(0.95, sampleL * env));
    right[i] = Math.max(-0.95, Math.min(0.95, sampleR * env));
  }

  const wavBlob = audioBufferToWavBlob(buffer);
  const labelMap = {
    ambient: 'Studio_Ambient_Pad.wav',
    pulse: 'Studio_Pulse_120BPM.wav',
    chime: 'Studio_Chime_Loop.wav',
  };
  return new File([wavBlob], labelMap[preset], { type: 'audio/wav' });
}

export function audioBufferToWavBlob(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const length = buffer.length * numChannels * 2 + 44;
  const arrayBuffer = new ArrayBuffer(length);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, length - 8, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, length - 44, true);

  const channels = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

export async function generateSampleVideoFile(): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d')!;
  const stream = canvas.captureStream(30);
  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : 'video/webm';

  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  return new Promise((resolve, reject) => {
    recorder.onstop = () => {
      stream.getTracks().forEach((tr) => tr.stop());
      canvas.width = 1;
      canvas.height = 1;
      const blob = new Blob(chunks, { type: mimeType });
      resolve(new File([blob], 'Sample_Motion_Reel.webm', { type: 'video/webm' }));
    };
    recorder.onerror = () => {
      stream.getTracks().forEach((tr) => tr.stop());
      canvas.width = 1;
      canvas.height = 1;
      reject(new Error('Failed to generate sample video'));
    };

    recorder.start(100);
    const totalMs = 4000;
    const start = performance.now();

    const drawFrame = () => {
      const elapsed = performance.now() - start;
      const progress = Math.min(1, elapsed / totalMs);

      const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      grad.addColorStop(0, '#0F172A');
      grad.addColorStop(0.5, '#1E293B');
      grad.addColorStop(1, '#1D4ED8');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1;
      for (let x = 0; x < canvas.width; x += 80) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      for (let y = 0; y < canvas.height; y += 80) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
        ctx.stroke();
      }

      const cx = 240 + progress * 800;
      const cy = 360 + Math.sin(progress * Math.PI * 2) * 90;
      ctx.fillStyle = 'rgba(59, 130, 246, 0.25)';
      ctx.beginPath();
      ctx.arc(cx, cy, 130, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = '#60A5FA';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(cx, cy, 88, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#F8FAFC';
      ctx.font = '600 44px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('CLIPFORGE SAMPLE REEL', canvas.width / 2, 345);

      ctx.fillStyle = '#94A3B8';
      ctx.font = '500 22px monospace';
      ctx.fillText(`FRAME ${Math.round(progress * 120)} · 1280×720`, canvas.width / 2, 395);

      if (elapsed < totalMs) {
        requestAnimationFrame(drawFrame);
      } else {
        recorder.stop();
      }
    };

    requestAnimationFrame(drawFrame);
  });
}

export async function generateSampleImageFile(): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 1280, 720);
  grad.addColorStop(0, '#18181B');
  grad.addColorStop(1, '#312E81');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1280, 720);

  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 3;
  ctx.strokeRect(64, 64, 1152, 592);

  ctx.fillStyle = '#E0E7FF';
  ctx.font = '700 52px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('STUDIO TITLE CARD', 640, 340);

  ctx.fillStyle = '#A5B4FC';
  ctx.font = '500 24px sans-serif';
  ctx.fillText('1280 × 720 Graphic Overlay', 640, 395);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(new File([blob!], 'Studio_Title_Card.png', { type: 'image/png' }));
    }, 'image/png');
  });
}
