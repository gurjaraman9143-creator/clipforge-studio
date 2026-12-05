import type {
  AspectRatioPreset,
  ClipKeyframe,
  KeyframeEasing,
  KeyframeProperty,
  LutPresetId,
  MediaAsset,
  ProjectData,
  ShapeKind,
  TextAnimationPreset,
  TimelineClip,
  TrackType,
  TransitionType,
} from '../types/editor';
import {
  createClipFromAsset,
  createShapeClip,
  createTextClip,
  findNonOverlappingTime,
  isTrackCompatible,
} from '../state/editorReducer';
import { ASPECT_PRESETS, clamp, generateId } from '../utils/timecode';

export interface AICommandKeyframeSpec {
  time: number;
  property: KeyframeProperty;
  value: number;
  easing?: KeyframeEasing;
}

export type AICommand =
  | {
      action: 'add_text_clip';
      startTime: number;
      duration: number;
      text: string;
      style?: 'heading' | 'body' | 'subtitle' | 'lower-third' | 'cinematic';
      color?: string;
      fontSize?: number;
      animation?: TextAnimationPreset;
    }
  | {
      action: 'add_shape_clip';
      startTime: number;
      duration: number;
      kind: ShapeKind;
      fillColor?: string;
    }
  | {
      action: 'add_asset_clip';
      assetId: string;
      startTime?: number;
      trimStart?: number;
      duration?: number;
      trackType?: TrackType;
    }
  | {
      action: 'split_clip';
      clipId: string;
      splitTime: number;
    }
  | {
      action: 'trim_clip';
      clipId: string;
      startTime?: number;
      duration?: number;
      trimStart?: number;
    }
  | {
      action: 'delete_clip';
      clipId: string;
      ripple?: boolean;
    }
  | {
      action: 'update_clip_transform';
      clipId: string;
      x?: number;
      y?: number;
      scale?: number;
      rotation?: number;
    }
  | {
      action: 'set_clip_keyframes';
      clipId: string;
      replaceExisting?: boolean;
      keyframes: AICommandKeyframeSpec[];
    }
  | {
      action: 'update_clip_color';
      clipId: string;
      brightness?: number;
      contrast?: number;
      saturation?: number;
      exposure?: number;
      temperature?: number;
      vignette?: number;
      lutPreset?: LutPresetId;
    }
  | {
      action: 'update_clip_transition';
      clipId: string;
      inType?: TransitionType;
      inDuration?: number;
      outType?: TransitionType;
      outDuration?: number;
    }
  | {
      action: 'update_clip_audio';
      clipId: string;
      volume?: number;
      muted?: boolean;
      fadeIn?: number;
      fadeOut?: number;
      duckingEnabled?: boolean;
    }
  | {
      action: 'set_aspect_ratio';
      preset: Exclude<AspectRatioPreset, 'custom'>;
    }
  | {
      action: 'add_marker';
      time: number;
      label: string;
      color?: string;
    };

export interface CommandValidationResult {
  validCommands: AICommand[];
  rejected: { command: unknown; reason: string }[];
  previewSummaries: string[];
}

export interface CommandExecutionLog {
  id: string;
  timestamp: number;
  appliedCount: number;
  rejectedCount: number;
  summaries: string[];
}

const VALID_SHAPES = new Set<ShapeKind>([
  'rectangle',
  'rounded-rect',
  'circle',
  'triangle',
  'star',
  'arrow',
  'badge-play',
  'badge-pin',
  'badge-check',
]);

const VALID_TRANSITIONS = new Set<TransitionType>([
  'none',
  'fade',
  'cross-dissolve',
  'slide-left',
  'slide-up',
  'zoom',
  'whip-pan',
  'flash-cut',
  'spin-in',
  'wipe-left',
  'wipe-up',
  'dissolve-blur',
]);

const VALID_TEXT_ANIMATIONS = new Set<TextAnimationPreset>([
  'none',
  'typewriter',
  'slide-reveal',
  'kinetic-pop',
  'glitch-in',
  'logo-spin',
]);

const VALID_KF_PROPS = new Set<KeyframeProperty>([
  'x',
  'y',
  'scale',
  'rotation',
  'opacity',
  'volume',
  'blur',
  'vignette',
]);

const VALID_KF_EASINGS = new Set<KeyframeEasing>([
  'linear',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'bezier',
]);

const VALID_LUTS = new Set<LutPresetId>([
  'none',
  'cinematic-teal-orange',
  'kodak-warm',
  'noir-bw',
  'bleach-bypass',
  'vibrant-pop',
  'custom',
]);

export function validateAICommands(
  rawCommands: unknown[],
  project: ProjectData,
  assets: MediaAsset[]
): CommandValidationResult {
  const validCommands: AICommand[] = [];
  const rejected: { command: unknown; reason: string }[] = [];
  const previewSummaries: string[] = [];

  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const clipMap = new Map(project.clips.map((c) => [c.id, c]));
  const trackMap = new Map(project.tracks.map((t) => [t.id, t]));

  for (const raw of rawCommands) {
    if (!raw || typeof raw !== 'object') {
      rejected.push({ command: raw, reason: 'Command is not an object' });
      continue;
    }
    const cmd = raw as Record<string, unknown>;
    const action = cmd.action;

    if (action === 'add_text_clip') {
      const text = typeof cmd.text === 'string' ? cmd.text.trim() : '';
      if (!text) {
        rejected.push({ command: raw, reason: 'add_text_clip requires non-empty text' });
        continue;
      }
      const startTime = Math.max(0, Number(cmd.startTime) || 0);
      const duration = clamp(Number(cmd.duration) || 3.5, 0.4, 120);
      const styleRaw = String(cmd.style || 'heading');
      const style = (['heading', 'body', 'subtitle', 'lower-third', 'cinematic'].includes(styleRaw)
        ? styleRaw
        : 'heading') as Extract<AICommand, { action: 'add_text_clip' }>['style'];
      const animRaw = typeof cmd.animation === 'string' ? (cmd.animation as TextAnimationPreset) : undefined;
      const animation = animRaw && VALID_TEXT_ANIMATIONS.has(animRaw) ? animRaw : undefined;
      validCommands.push({
        action: 'add_text_clip',
        startTime,
        duration,
        text: text.slice(0, 300),
        style,
        color: typeof cmd.color === 'string' ? cmd.color : undefined,
        fontSize: typeof cmd.fontSize === 'number' ? clamp(cmd.fontSize, 16, 180) : undefined,
        animation,
      });
      previewSummaries.push(`Add ${style} text "${text.slice(0, 28)}" at ${startTime.toFixed(1)}s (${duration.toFixed(1)}s)`);
    } else if (action === 'add_shape_clip') {
      const kind = VALID_SHAPES.has(cmd.kind as ShapeKind) ? (cmd.kind as ShapeKind) : 'rounded-rect';
      const startTime = Math.max(0, Number(cmd.startTime) || 0);
      const duration = clamp(Number(cmd.duration) || 3, 0.4, 120);
      validCommands.push({
        action: 'add_shape_clip',
        startTime,
        duration,
        kind,
        fillColor: typeof cmd.fillColor === 'string' ? cmd.fillColor : '#3B82F6',
      });
      previewSummaries.push(`Add ${kind} overlay at ${startTime.toFixed(1)}s`);
    } else if (action === 'add_asset_clip') {
      const assetId = String(cmd.assetId || '');
      const asset = assetMap.get(assetId);
      if (!asset) {
        rejected.push({ command: raw, reason: `Asset "${assetId}" not found in project library` });
        continue;
      }
      validCommands.push({
        action: 'add_asset_clip',
        assetId,
        startTime: typeof cmd.startTime === 'number' ? Math.max(0, cmd.startTime) : undefined,
        trimStart: typeof cmd.trimStart === 'number' ? Math.max(0, cmd.trimStart) : undefined,
        duration: typeof cmd.duration === 'number' ? clamp(cmd.duration, 0.3, 3600) : undefined,
        trackType: ['video', 'overlay', 'audio'].includes(String(cmd.trackType))
          ? (cmd.trackType as TrackType)
          : undefined,
      });
      previewSummaries.push(`Place "${asset.name}" onto timeline`);
    } else if (action === 'split_clip') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for split' });
        continue;
      }
      if (trackMap.get(clip.trackId)?.locked) {
        rejected.push({ command: raw, reason: `Clip "${clip.name}" is on a locked track` });
        continue;
      }
      const splitTime = Number(cmd.splitTime);
      if (!Number.isFinite(splitTime) || splitTime <= clip.startTime + 0.1 || splitTime >= clip.startTime + clip.duration - 0.1) {
        rejected.push({ command: raw, reason: 'Split time is outside clip boundaries' });
        continue;
      }
      validCommands.push({ action: 'split_clip', clipId: clip.id, splitTime });
      previewSummaries.push(`Split "${clip.name}" at ${splitTime.toFixed(2)}s`);
    } else if (action === 'trim_clip') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for trim' });
        continue;
      }
      if (trackMap.get(clip.trackId)?.locked) {
        rejected.push({ command: raw, reason: `Clip "${clip.name}" is on a locked track` });
        continue;
      }
      validCommands.push({
        action: 'trim_clip',
        clipId: clip.id,
        startTime: typeof cmd.startTime === 'number' ? Math.max(0, cmd.startTime) : undefined,
        duration: typeof cmd.duration === 'number' ? clamp(cmd.duration, 0.2, 3600) : undefined,
        trimStart: typeof cmd.trimStart === 'number' ? Math.max(0, cmd.trimStart) : undefined,
      });
      previewSummaries.push(`Trim/reposition "${clip.name}"`);
    } else if (action === 'delete_clip') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for deletion' });
        continue;
      }
      if (trackMap.get(clip.trackId)?.locked) {
        rejected.push({ command: raw, reason: `Clip "${clip.name}" is on a locked track` });
        continue;
      }
      validCommands.push({ action: 'delete_clip', clipId: clip.id, ripple: Boolean(cmd.ripple) });
      previewSummaries.push(`Delete "${clip.name}"${cmd.ripple ? ' (ripple)' : ''}`);
    } else if (action === 'update_clip_transform') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for transform' });
        continue;
      }
      validCommands.push({
        action: 'update_clip_transform',
        clipId: clip.id,
        x: typeof cmd.x === 'number' ? clamp(cmd.x, -4000, 4000) : undefined,
        y: typeof cmd.y === 'number' ? clamp(cmd.y, -4000, 4000) : undefined,
        scale: typeof cmd.scale === 'number' ? clamp(cmd.scale, 0.1, 4) : undefined,
        rotation: typeof cmd.rotation === 'number' ? clamp(cmd.rotation, -180, 180) : undefined,
      });
      previewSummaries.push(`Transform "${clip.name}"`);
    } else if (action === 'set_clip_keyframes') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for keyframes' });
        continue;
      }
      if (trackMap.get(clip.trackId)?.locked) {
        rejected.push({ command: raw, reason: `Clip "${clip.name}" is on a locked track` });
        continue;
      }
      const rawKfs = Array.isArray(cmd.keyframes) ? cmd.keyframes : [];
      const parsedKfs: AICommandKeyframeSpec[] = [];
      for (const item of rawKfs) {
        if (!item || typeof item !== 'object') continue;
        const k = item as Record<string, unknown>;
        const prop = k.property as KeyframeProperty;
        if (!VALID_KF_PROPS.has(prop)) continue;
        const rawVal = Number(k.value);
        if (!Number.isFinite(rawVal)) continue;
        let clampedVal = rawVal;
        if (prop === 'scale') clampedVal = clamp(rawVal, 0.1, 6);
        else if (prop === 'opacity' || prop === 'vignette') clampedVal = clamp(rawVal, 0, 100);
        else if (prop === 'blur') clampedVal = clamp(rawVal, 0, 40);
        else if (prop === 'volume') clampedVal = clamp(rawVal, 0, 200);
        else if (prop === 'rotation') clampedVal = clamp(rawVal, -360, 360);
        else clampedVal = clamp(rawVal, -6000, 6000);
        const easingRaw = k.easing as KeyframeEasing | undefined;
        parsedKfs.push({
          time: clamp(Number(k.time) || 0, 0, Math.max(0.05, clip.duration)),
          property: prop,
          value: clampedVal,
          easing: easingRaw && VALID_KF_EASINGS.has(easingRaw) ? easingRaw : 'ease-in-out',
        });
      }
      if (parsedKfs.length === 0) {
        rejected.push({ command: raw, reason: 'set_clip_keyframes had no valid keyframe points' });
        continue;
      }
      validCommands.push({
        action: 'set_clip_keyframes',
        clipId: clip.id,
        replaceExisting: Boolean(cmd.replaceExisting),
        keyframes: parsedKfs,
      });
      previewSummaries.push(`Animate ${parsedKfs.length} keyframes on "${clip.name}"`);
    } else if (action === 'update_clip_color') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for color grading' });
        continue;
      }
      validCommands.push({
        action: 'update_clip_color',
        clipId: clip.id,
        brightness: typeof cmd.brightness === 'number' ? clamp(cmd.brightness, 20, 200) : undefined,
        contrast: typeof cmd.contrast === 'number' ? clamp(cmd.contrast, 20, 200) : undefined,
        saturation: typeof cmd.saturation === 'number' ? clamp(cmd.saturation, 0, 200) : undefined,
        exposure: typeof cmd.exposure === 'number' ? clamp(cmd.exposure, -100, 100) : undefined,
        temperature: typeof cmd.temperature === 'number' ? clamp(cmd.temperature, -100, 100) : undefined,
        vignette: typeof cmd.vignette === 'number' ? clamp(cmd.vignette, 0, 100) : undefined,
        lutPreset: VALID_LUTS.has(cmd.lutPreset as LutPresetId) ? (cmd.lutPreset as LutPresetId) : undefined,
      });
      previewSummaries.push(`Color grade "${clip.name}"`);
    } else if (action === 'update_clip_transition') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for transition' });
        continue;
      }
      validCommands.push({
        action: 'update_clip_transition',
        clipId: clip.id,
        inType: VALID_TRANSITIONS.has(cmd.inType as TransitionType) ? (cmd.inType as TransitionType) : undefined,
        inDuration: typeof cmd.inDuration === 'number' ? clamp(cmd.inDuration, 0.1, 3) : undefined,
        outType: VALID_TRANSITIONS.has(cmd.outType as TransitionType) ? (cmd.outType as TransitionType) : undefined,
        outDuration: typeof cmd.outDuration === 'number' ? clamp(cmd.outDuration, 0.1, 3) : undefined,
      });
      previewSummaries.push(`Apply transitions to "${clip.name}"`);
    } else if (action === 'update_clip_audio') {
      const clip = clipMap.get(String(cmd.clipId || ''));
      if (!clip) {
        rejected.push({ command: raw, reason: 'Target clip not found for audio update' });
        continue;
      }
      validCommands.push({
        action: 'update_clip_audio',
        clipId: clip.id,
        volume: typeof cmd.volume === 'number' ? clamp(cmd.volume, 0, 200) : undefined,
        muted: typeof cmd.muted === 'boolean' ? cmd.muted : undefined,
        fadeIn: typeof cmd.fadeIn === 'number' ? clamp(cmd.fadeIn, 0, 10) : undefined,
        fadeOut: typeof cmd.fadeOut === 'number' ? clamp(cmd.fadeOut, 0, 10) : undefined,
        duckingEnabled: typeof cmd.duckingEnabled === 'boolean' ? cmd.duckingEnabled : undefined,
      });
      previewSummaries.push(`Update audio levels on "${clip.name}"`);
    } else if (action === 'set_aspect_ratio') {
      const preset = String(cmd.preset || '16:9') as Exclude<AspectRatioPreset, 'custom'>;
      if (!['16:9', '9:16', '1:1', '4:5'].includes(preset)) {
        rejected.push({ command: raw, reason: `Unsupported aspect ratio "${preset}"` });
        continue;
      }
      validCommands.push({ action: 'set_aspect_ratio', preset });
      previewSummaries.push(`Switch canvas aspect ratio to ${preset}`);
    } else if (action === 'add_marker') {
      const time = Math.max(0, Number(cmd.time) || 0);
      const label = String(cmd.label || 'AI Marker').slice(0, 64);
      validCommands.push({
        action: 'add_marker',
        time,
        label,
        color: typeof cmd.color === 'string' ? cmd.color : '#3B82F6',
      });
      previewSummaries.push(`Add timeline marker "${label}" at ${time.toFixed(1)}s`);
    } else {
      rejected.push({ command: raw, reason: `Unknown AI command action "${String(action)}"` });
    }
  }

  return { validCommands, rejected, previewSummaries };
}

/**
 * Purely executes validated AI commands on a cloned ProjectData so it can be committed
 * atomically through REPLACE_PROJECT with full Undo/Redo support.
 */
export function executeValidatedAICommands(
  project: ProjectData,
  assets: MediaAsset[],
  commands: AICommand[]
): { nextProject: ProjectData; appliedSummaries: string[] } {
  let next: ProjectData = structuredClone(project);
  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const appliedSummaries: string[] = [];

  for (const cmd of commands) {
    if (cmd.action === 'set_aspect_ratio') {
      const spec = ASPECT_PRESETS[cmd.preset];
      next.canvas = { ...next.canvas, preset: cmd.preset, width: spec.width, height: spec.height };
      appliedSummaries.push(`Aspect ratio -> ${cmd.preset}`);
    } else if (cmd.action === 'add_marker') {
      next.markers = [
        ...(next.markers ?? []),
        {
          id: generateId('mrk'),
          time: cmd.time,
          label: cmd.label,
          color: cmd.color || '#3B82F6',
        },
      ].sort((a, b) => a.time - b.time);
      appliedSummaries.push(`Marker "${cmd.label}"`);
    } else if (cmd.action === 'add_text_clip') {
      const textTrack =
        next.tracks.find((t) => t.type === 'text' && !t.locked) ||
        next.tracks.find((t) => t.type === 'overlay' && !t.locked);
      if (!textTrack) continue;
      const preset = cmd.style === 'cinematic' ? 'heading' : (cmd.style ?? 'heading');
      const startTime = findNonOverlappingTime(next.clips, textTrack.id, cmd.startTime, cmd.duration);
      const clip = createTextClip(textTrack.id, startTime, next.canvas, preset, cmd.text, cmd.duration);
      if (cmd.style === 'cinematic' && clip.textStyle) {
        clip.textStyle.fontWeight = '700';
        clip.textStyle.shadow = true;
        clip.transition = { inType: 'fade', inDuration: 0.45, outType: 'fade', outDuration: 0.45 };
      }
      if (cmd.color && clip.textStyle) clip.textStyle.color = cmd.color;
      if (cmd.fontSize && clip.textStyle) clip.textStyle.fontSize = cmd.fontSize;
      if (cmd.animation && clip.textStyle) clip.textStyle.animation = cmd.animation;
      next.clips.push(clip);
      appliedSummaries.push(`Added text "${cmd.text.slice(0, 24)}"`);
    } else if (cmd.action === 'add_shape_clip') {
      const ovTrack =
        next.tracks.find((t) => t.type === 'overlay' && !t.locked) ||
        next.tracks.find((t) => t.type === 'video' && !t.locked);
      if (!ovTrack) continue;
      const startTime = findNonOverlappingTime(next.clips, ovTrack.id, cmd.startTime, cmd.duration);
      const clip = createShapeClip(ovTrack.id, startTime, cmd.kind, cmd.fillColor || '#3B82F6');
      clip.duration = cmd.duration;
      next.clips.push(clip);
      appliedSummaries.push(`Added shape ${cmd.kind}`);
    } else if (cmd.action === 'add_asset_clip') {
      const asset = assetMap.get(cmd.assetId);
      if (!asset) continue;
      const targetTrack =
        next.tracks.find((t) => (!cmd.trackType || t.type === cmd.trackType) && !t.locked && isTrackCompatible(t.type, asset.type)) ||
        next.tracks.find((t) => !t.locked && isTrackCompatible(t.type, asset.type));
      if (!targetTrack) continue;

      const dur = cmd.duration ?? (asset.type === 'image' ? 5 : Math.max(0.5, asset.duration || 5));
      const startTime = findNonOverlappingTime(next.clips, targetTrack.id, cmd.startTime ?? 0, dur);
      const clip = createClipFromAsset(asset, targetTrack.id, startTime, next.canvas);
      clip.duration = Math.min(dur, clip.sourceDuration);
      if (cmd.trimStart !== undefined) {
        clip.trimStart = clamp(cmd.trimStart, 0, Math.max(0, clip.sourceDuration - 0.2));
      }
      if (!next.assetIds.includes(asset.id)) next.assetIds.push(asset.id);
      next.clips.push(clip);
      appliedSummaries.push(`Placed ${asset.name}`);
    } else if (cmd.action === 'split_clip') {
      const src = next.clips.find((c) => c.id === cmd.clipId);
      if (!src) continue;
      const offset = cmd.splitTime - src.startTime;
      if (offset <= 0.1 || offset >= src.duration - 0.1) continue;
      const left: TimelineClip = { ...structuredClone(src), duration: offset, fadeOut: 0 };
      const right: TimelineClip = {
        ...structuredClone(src),
        id: generateId('clip'),
        startTime: cmd.splitTime,
        duration: src.duration - offset,
        trimStart: src.type === 'video' || src.type === 'audio' ? src.trimStart + offset * (src.speed || 1) : src.trimStart,
        fadeIn: 0,
      };
      next.clips = next.clips.flatMap((c) => (c.id === src.id ? [left, right] : [c]));
      appliedSummaries.push(`Split ${src.name}`);
    } else if (cmd.action === 'trim_clip') {
      next.clips = next.clips.map((c) => {
        if (c.id !== cmd.clipId) return c;
        return {
          ...c,
          startTime: cmd.startTime ?? c.startTime,
          duration: cmd.duration ?? c.duration,
          trimStart: cmd.trimStart ?? c.trimStart,
        };
      });
      appliedSummaries.push('Trimmed clip');
    } else if (cmd.action === 'delete_clip') {
      const target = next.clips.find((c) => c.id === cmd.clipId);
      if (!target) continue;
      next.clips = next.clips.filter((c) => c.id !== cmd.clipId);
      if (cmd.ripple) {
        next.clips = next.clips.map((c) =>
          c.trackId === target.trackId && c.startTime > target.startTime
            ? { ...c, startTime: Math.max(0, c.startTime - target.duration) }
            : c
        );
      }
      appliedSummaries.push(`Removed ${target.name}`);
    } else if (cmd.action === 'update_clip_transform') {
      next.clips = next.clips.map((c) =>
        c.id === cmd.clipId
          ? {
              ...c,
              transform: {
                ...c.transform,
                x: cmd.x ?? c.transform.x,
                y: cmd.y ?? c.transform.y,
                scale: cmd.scale ?? c.transform.scale,
                rotation: cmd.rotation ?? c.transform.rotation,
              },
            }
          : c
      );
      appliedSummaries.push('Updated transform');
    } else if (cmd.action === 'set_clip_keyframes') {
      const targetProps = new Set(cmd.keyframes.map((k) => k.property));
      next.clips = next.clips.map((c) => {
        if (c.id !== cmd.clipId) return c;
        const base = cmd.replaceExisting
          ? (c.keyframes ?? []).filter((k) => !targetProps.has(k.property))
          : [...(c.keyframes ?? [])];
        const added: ClipKeyframe[] = cmd.keyframes.map((k) => ({
          id: generateId('kf'),
          time: clamp(k.time, 0, Math.max(0.05, c.duration)),
          property: k.property,
          value: k.value,
          easing: k.easing ?? 'ease-in-out',
        }));
        const merged = [...base, ...added].sort((a, b) => a.time - b.time);
        return { ...c, keyframes: merged };
      });
      appliedSummaries.push(`Animated ${cmd.keyframes.length} keyframes`);
    } else if (cmd.action === 'update_clip_color') {
      next.clips = next.clips.map((c) =>
        c.id === cmd.clipId
          ? {
              ...c,
              adjustments: {
                ...c.adjustments,
                brightness: cmd.brightness ?? c.adjustments.brightness,
                contrast: cmd.contrast ?? c.adjustments.contrast,
                saturation: cmd.saturation ?? c.adjustments.saturation,
              },
              colorGrading: c.colorGrading
                ? {
                    ...c.colorGrading,
                    exposure: cmd.exposure ?? c.colorGrading.exposure,
                    temperature: cmd.temperature ?? c.colorGrading.temperature,
                    vignette: cmd.vignette ?? c.colorGrading.vignette,
                    lutPreset: cmd.lutPreset ?? c.colorGrading.lutPreset,
                  }
                : c.colorGrading,
            }
          : c
      );
      appliedSummaries.push('Applied color grading');
    } else if (cmd.action === 'update_clip_transition') {
      next.clips = next.clips.map((c) =>
        c.id === cmd.clipId
          ? {
              ...c,
              transition: {
                inType: cmd.inType ?? c.transition.inType,
                inDuration: cmd.inDuration ?? c.transition.inDuration,
                outType: cmd.outType ?? c.transition.outType,
                outDuration: cmd.outDuration ?? c.transition.outDuration,
              },
            }
          : c
      );
      appliedSummaries.push('Updated transitions');
    } else if (cmd.action === 'update_clip_audio') {
      next.clips = next.clips.map((c) =>
        c.id === cmd.clipId
          ? {
              ...c,
              volume: cmd.volume ?? c.volume,
              muted: cmd.muted ?? c.muted,
              fadeIn: cmd.fadeIn ?? c.fadeIn,
              fadeOut: cmd.fadeOut ?? c.fadeOut,
              audioFx: c.audioFx
                ? { ...c.audioFx, duckingEnabled: cmd.duckingEnabled ?? c.audioFx.duckingEnabled }
                : c.audioFx,
            }
          : c
      );
      appliedSummaries.push('Adjusted clip audio');
    }
  }

  return { nextProject: next, appliedSummaries };
}
