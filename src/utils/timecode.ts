import type { AspectRatioPreset } from '../types/editor';

export function formatTimecode(seconds: number, showFrames = false, fps = 30): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;

  if (showFrames) {
    const frames = Math.floor((safe - Math.floor(safe)) * fps);
    const base = `${String(remMins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
    return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${base}` : base;
  }

  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  const base = `${String(remMins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${base}` : base;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function generateId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export const ASPECT_PRESETS: Record<Exclude<AspectRatioPreset, 'custom'>, { label: string; width: number; height: number; desc: string }> = {
  '16:9': { label: '16:9', width: 1920, height: 1080, desc: 'Landscape · YouTube & Desktop' },
  '9:16': { label: '9:16', width: 1080, height: 1920, desc: 'Vertical · Reels, Shorts & TikTok' },
  '1:1': { label: '1:1', width: 1080, height: 1080, desc: 'Square · Feed Post' },
  '4:5': { label: '4:5', width: 1080, height: 1350, desc: 'Portrait · Social Feed' },
};

export function parseSrtTimestamp(ts: string): number {
  // Format: 00:01:23,456 or 00:01:23.456
  const match = ts.trim().match(/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/);
  if (!match) return 0;
  const [, h, m, s, ms] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
}

export interface ParsedSrtCue {
  startTime: number;
  endTime: number;
  text: string;
}

export function parseSrtContent(raw: string): ParsedSrtCue[] {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  const blocks = normalized.split(/\n{2,}/);
  const cues: ParsedSrtCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timingLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingLineIdx === -1) continue;
    const [startStr, endStr] = lines[timingLineIdx].split('-->');
    const startTime = parseSrtTimestamp(startStr);
    const endTime = parseSrtTimestamp(endStr);
    const text = lines.slice(timingLineIdx + 1).join('\n').replace(/<[^>]+>/g, '');
    if (endTime > startTime && text) {
      cues.push({ startTime, endTime, text });
    }
  }
  return cues;
}
