import type {
  AudioChainConfig,
  CanvasConfig,
  ClipKeyframe,
  ClipKind,
  KeyframeEasing,
  KeyframeProperty,
  MasterAudioConfig,
  MediaAsset,
  MultiCamGroup,
  NestedSequence,
  ProjectData,
  ShapeKind,
  TimelineClip,
  TimelineMarker,
  Track,
  TrackType,
} from '../types/editor';
import {
  CURRENT_SCHEMA_VERSION,
  createDefaultAudioChain,
  createDefaultColorGrading,
  createDefaultMask,
  createDefaultMasterAudio,
  migrateProject,
} from '../utils/migrations';
import { clamp, generateId } from '../utils/timecode';

export interface EditorHistoryState {
  project: ProjectData;
  past: ProjectData[];
  future: ProjectData[];
  selectedClipId: string | null;
}

export function createDefaultTracks(): Track[] {
  return [
    { id: 'trk_text_1', name: 'Text & Subtitles', type: 'text', muted: false, hidden: false, locked: false, solo: false, audioFx: createDefaultAudioChain() },
    { id: 'trk_overlay_1', name: 'Overlay / Elements', type: 'overlay', muted: false, hidden: false, locked: false, solo: false, audioFx: createDefaultAudioChain() },
    { id: 'trk_video_1', name: 'Video Track 1', type: 'video', muted: false, hidden: false, locked: false, solo: false, audioFx: createDefaultAudioChain() },
    { id: 'trk_audio_1', name: 'Audio Track 1', type: 'audio', muted: false, hidden: false, locked: false, solo: false, audioFx: createDefaultAudioChain() },
  ];
}

export function createDefaultProject(title = 'Untitled Project'): ProjectData {
  const now = Date.now();
  return {
    id: generateId('proj'),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    title,
    createdAt: now,
    updatedAt: now,
    canvas: {
      preset: '16:9',
      width: 1920,
      height: 1080,
      backgroundColor: '#000000',
      fps: 30,
    },
    tracks: createDefaultTracks(),
    clips: [],
    assetIds: [],
    markers: [],
    trackGroups: [],
    sequences: [],
    masterAudio: createDefaultMasterAudio(),
    versions: [],
  };
}

export function computeFitDimensions(
  mediaW: number,
  mediaH: number,
  canvasW: number,
  canvasH: number
): { width: number; height: number } {
  if (!mediaW || !mediaH) return { width: canvasW, height: canvasH };
  const mediaAspect = mediaW / mediaH;
  const canvasAspect = canvasW / canvasH;
  if (mediaAspect > canvasAspect) {
    return { width: canvasW, height: Math.round(canvasW / mediaAspect) };
  }
  return { width: Math.round(canvasH * mediaAspect), height: canvasH };
}

export function createClipFromAsset(
  asset: MediaAsset,
  trackId: string,
  startTime: number,
  canvas: CanvasConfig
): TimelineClip {
  const isVisual = asset.type === 'video' || asset.type === 'image';
  const fit = isVisual
    ? computeFitDimensions(asset.width, asset.height, canvas.width, canvas.height)
    : { width: 0, height: 0 };

  const duration = asset.type === 'image' ? 5 : Math.max(0.5, asset.duration || 5);

  return {
    id: generateId('clip'),
    trackId,
    assetId: asset.id,
    type: asset.type,
    name: asset.name,
    startTime,
    duration,
    trimStart: 0,
    sourceDuration: asset.type === 'image' ? 3600 : Math.max(0.5, asset.duration || 5),
    speed: 1,
    reversed: false,
    volume: 100,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    transform: {
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      width: fit.width,
      height: fit.height,
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      opacity: 100,
    },
    transition: {
      inType: 'none',
      inDuration: 0.4,
      outType: 'none',
      outDuration: 0.4,
    },
    keyframes: [],
    speedRamp: [],
    colorGrading: createDefaultColorGrading(),
    blendMode: 'normal',
    mask: createDefaultMask(),
    audioFx: createDefaultAudioChain(),
  };
}

export function createTextClip(
  trackId: string,
  startTime: number,
  canvas: CanvasConfig,
  preset: 'heading' | 'body' | 'subtitle' | 'lower-third',
  customText?: string,
  customDuration?: number
): TimelineClip {
  const isSub = preset === 'subtitle';
  const isLower = preset === 'lower-third';
  const fontSize = preset === 'heading' ? 76 : preset === 'lower-third' ? 46 : preset === 'subtitle' ? 42 : 48;
  const content =
    customText ??
    (preset === 'heading'
      ? 'Headline Title'
      : preset === 'subtitle'
      ? 'Add your spoken caption text here'
      : preset === 'lower-third'
      ? 'Speaker Name · Creative Director'
      : 'Clean body text overlay');

  const yOffset = isSub
    ? Math.round(canvas.height * 0.34)
    : isLower
    ? Math.round(canvas.height * 0.28)
    : 0;

  return {
    id: generateId('clip'),
    trackId,
    type: 'text',
    name: isSub ? 'Subtitle' : content.slice(0, 22),
    startTime,
    duration: customDuration ?? 4,
    trimStart: 0,
    sourceDuration: 3600,
    speed: 1,
    reversed: false,
    volume: 100,
    muted: true,
    fadeIn: 0.15,
    fadeOut: 0.15,
    transform: {
      x: isLower ? -Math.round(canvas.width * 0.16) : 0,
      y: yOffset,
      scale: 1,
      rotation: 0,
      width: Math.round(canvas.width * 0.78),
      height: Math.round(fontSize * 2.2),
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      opacity: 100,
    },
    transition: {
      inType: 'fade',
      inDuration: 0.2,
      outType: 'fade',
      outDuration: 0.2,
    },
    textStyle: {
      content,
      fontFamily: 'Plus Jakarta Sans',
      fontSize,
      fontWeight: preset === 'heading' ? '700' : '600',
      color: '#FFFFFF',
      backgroundColor: isSub ? '#000000' : isLower ? '#1E293B' : '#000000',
      backgroundOpacity: isSub ? 75 : isLower ? 88 : 0,
      align: isLower ? 'left' : 'center',
      isSubtitle: isSub,
      borderRadius: isSub ? 10 : 8,
      padding: isSub ? 18 : 16,
      shadow: !isSub,
    },
    keyframes: [],
    speedRamp: [],
    colorGrading: createDefaultColorGrading(),
    blendMode: 'normal',
    mask: createDefaultMask(),
    audioFx: createDefaultAudioChain(),
  };
}

export function createShapeClip(
  trackId: string,
  startTime: number,
  kind: ShapeKind,
  fillColor = '#3B82F6'
): TimelineClip {
  const isWide = kind === 'arrow' || kind === 'rounded-rect';
  return {
    id: generateId('clip'),
    trackId,
    type: 'shape',
    name: kind.replace('badge-', '').replace('-', ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    startTime,
    duration: 4,
    trimStart: 0,
    sourceDuration: 3600,
    speed: 1,
    reversed: false,
    volume: 100,
    muted: true,
    fadeIn: 0,
    fadeOut: 0,
    transform: {
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      width: isWide ? 280 : 200,
      height: isWide ? 140 : 200,
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      opacity: 100,
    },
    transition: {
      inType: 'none',
      inDuration: 0.3,
      outType: 'none',
      outDuration: 0.3,
    },
    shapeStyle: {
      kind,
      fillColor,
      strokeColor: '#FFFFFF',
      strokeWidth: 0,
    },
    keyframes: [],
    speedRamp: [],
    colorGrading: createDefaultColorGrading(),
    blendMode: 'normal',
    mask: createDefaultMask(),
    audioFx: createDefaultAudioChain(),
  };
}

export function isTrackCompatible(trackType: TrackType, clipType: ClipKind): boolean {
  if (trackType === 'audio') return clipType === 'audio';
  if (trackType === 'text') return clipType === 'text';
  if (trackType === 'overlay') return clipType === 'video' || clipType === 'image' || clipType === 'shape' || clipType === 'compound';
  if (trackType === 'video') return clipType === 'video' || clipType === 'image' || clipType === 'shape' || clipType === 'compound';
  return false;
}

export function findNonOverlappingTime(
  clips: TimelineClip[],
  trackId: string,
  desiredStart: number,
  duration: number
): number {
  const trackClips = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startTime - b.startTime);

  let candidate = Math.max(0, desiredStart);
  for (const c of trackClips) {
    const cEnd = c.startTime + c.duration;
    if (candidate < cEnd - 0.01 && candidate + duration > c.startTime + 0.01) {
      candidate = cEnd;
    }
  }
  return Math.round(candidate * 1000) / 1000;
}

export type EditorAction =
  | { type: 'LOAD_PROJECT'; project: ProjectData }
  | { type: 'REPLACE_PROJECT'; project: ProjectData; selectedClipId?: string | null }
  | { type: 'RENAME_PROJECT'; title: string; pushHistory?: boolean }
  | { type: 'REGISTER_ASSET_ID'; assetId: string }
  | { type: 'REMOVE_ASSET_FROM_PROJECT'; assetId: string }
  | { type: 'SELECT_CLIP'; clipId: string | null }
  | { type: 'RECORD_SNAPSHOT' }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'ADD_CLIP'; clip: TimelineClip; pushHistory?: boolean }
  | { type: 'ADD_CLIPS_BATCH'; clips: TimelineClip[] }
  | { type: 'UPDATE_CLIP'; clipId: string; patch: Partial<TimelineClip>; pushHistory?: boolean }
  | { type: 'DELETE_CLIP'; clipId: string; ripple?: boolean }
  | { type: 'DUPLICATE_CLIP'; clipId: string }
  | { type: 'SPLIT_CLIP'; clipId: string; splitTime: number }
  | { type: 'SLIP_CLIP'; clipId: string; deltaSeconds: number; pushHistory?: boolean }
  | { type: 'ROLL_EDIT'; leftClipId: string; rightClipId: string; newBoundaryTime: number; pushHistory?: boolean }
  | { type: 'SLIDE_CLIP'; clipId: string; newStartTime: number; pushHistory?: boolean }
  | { type: 'UPSERT_KEYFRAME'; clipId: string; property: KeyframeProperty; time: number; value: number; easing?: KeyframeEasing; bezier?: [number, number, number, number] }
  | { type: 'DELETE_KEYFRAME'; clipId: string; keyframeId: string }
  | { type: 'ADD_MARKER'; time: number; label: string; color?: string }
  | { type: 'UPDATE_MARKER'; markerId: string; patch: Partial<TimelineMarker> }
  | { type: 'DELETE_MARKER'; markerId: string }
  | { type: 'ADD_TRACK'; trackType: TrackType }
  | { type: 'RENAME_TRACK'; trackId: string; name: string }
  | { type: 'TOGGLE_TRACK_FLAG'; trackId: string; flag: 'muted' | 'hidden' | 'locked' | 'solo' }
  | { type: 'UPDATE_TRACK_AUDIO_FX'; trackId: string; audioFx: Partial<AudioChainConfig> }
  | { type: 'GROUP_TRACKS'; name: string; trackIds: string[]; color?: string }
  | { type: 'TOGGLE_GROUP_COLLAPSE'; groupId: string }
  | { type: 'DELETE_TRACK'; trackId: string }
  | { type: 'UPDATE_CANVAS'; patch: Partial<CanvasConfig>; pushHistory?: boolean }
  | { type: 'UPDATE_MASTER_AUDIO'; patch: Partial<MasterAudioConfig> }
  | { type: 'CREATE_COMPOUND_CLIP'; clipIds: string[]; name?: string }
  | { type: 'DECOMPOSE_COMPOUND_CLIP'; clipId: string }
  | { type: 'CREATE_MULTICAM_GROUP'; clipIds: string[]; name?: string }
  | { type: 'SWITCH_MULTICAM_ANGLE'; groupId: string; time: number; angleIndex: number }
  | { type: 'DELETE_MULTICAM_GROUP'; groupId: string }
  | { type: 'APPLY_MOTION_TRACK_KEYFRAMES'; clipId: string; keyframes: ClipKeyframe[]; sourceClipId?: string }
  | { type: 'SAVE_VERSION_SNAPSHOT'; label: string }
  | { type: 'RESTORE_VERSION_SNAPSHOT'; versionId: string };

function withUpdatedProject(
  state: EditorHistoryState,
  nextProject: ProjectData,
  pushHistory = true
): EditorHistoryState {
  const stamped: ProjectData = { ...nextProject, updatedAt: Date.now() };
  if (!pushHistory) {
    return { ...state, project: stamped };
  }
  return {
    ...state,
    project: stamped,
    past: [...state.past.slice(-39), state.project],
    future: [],
  };
}

export function editorReducer(state: EditorHistoryState, action: EditorAction): EditorHistoryState {
  switch (action.type) {
    case 'LOAD_PROJECT':
      return {
        project: migrateProject(action.project),
        past: [],
        future: [],
        selectedClipId: null,
      };

    case 'REPLACE_PROJECT':
      return {
        ...withUpdatedProject(state, migrateProject(action.project), true),
        selectedClipId: action.selectedClipId ?? state.selectedClipId,
      };

    case 'RECORD_SNAPSHOT':
      return {
        ...state,
        past: [...state.past.slice(-39), state.project],
        future: [],
      };

    case 'UNDO': {
      if (state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1];
      return {
        ...state,
        project: previous,
        past: state.past.slice(0, -1),
        future: [state.project, ...state.future].slice(0, 40),
        selectedClipId:
          state.selectedClipId && previous.clips.some((c) => c.id === state.selectedClipId)
            ? state.selectedClipId
            : null,
      };
    }

    case 'REDO': {
      if (state.future.length === 0) return state;
      const next = state.future[0];
      return {
        ...state,
        project: next,
        past: [...state.past, state.project].slice(-40),
        future: state.future.slice(1),
        selectedClipId:
          state.selectedClipId && next.clips.some((c) => c.id === state.selectedClipId)
            ? state.selectedClipId
            : null,
      };
    }

    case 'RENAME_PROJECT':
      return withUpdatedProject(
        state,
        { ...state.project, title: action.title },
        action.pushHistory ?? true
      );

    case 'REGISTER_ASSET_ID': {
      if (state.project.assetIds.includes(action.assetId)) return state;
      return {
        ...state,
        project: {
          ...state.project,
          assetIds: [...state.project.assetIds, action.assetId],
          updatedAt: Date.now(),
        },
      };
    }

    case 'REMOVE_ASSET_FROM_PROJECT': {
      const remainingClips = state.project.clips.filter((c) => c.assetId !== action.assetId);
      const nextSelected =
        state.selectedClipId && remainingClips.some((c) => c.id === state.selectedClipId)
          ? state.selectedClipId
          : null;
      return {
        ...withUpdatedProject(state, {
          ...state.project,
          assetIds: state.project.assetIds.filter((id) => id !== action.assetId),
          clips: remainingClips,
        }),
        selectedClipId: nextSelected,
      };
    }

    case 'SELECT_CLIP':
      return { ...state, selectedClipId: action.clipId };

    case 'ADD_CLIP': {
      const assetIds =
        action.clip.assetId && !state.project.assetIds.includes(action.clip.assetId)
          ? [...state.project.assetIds, action.clip.assetId]
          : state.project.assetIds;
      return {
        ...withUpdatedProject(
          state,
          {
            ...state.project,
            assetIds,
            clips: [...state.project.clips, action.clip],
          },
          action.pushHistory ?? true
        ),
        selectedClipId: action.clip.id,
      };
    }

    case 'ADD_CLIPS_BATCH': {
      if (action.clips.length === 0) return state;
      const newAssetIds = new Set(state.project.assetIds);
      for (const c of action.clips) {
        if (c.assetId) newAssetIds.add(c.assetId);
      }
      return {
        ...withUpdatedProject(state, {
          ...state.project,
          assetIds: Array.from(newAssetIds),
          clips: [...state.project.clips, ...action.clips],
        }),
        selectedClipId: action.clips[0].id,
      };
    }

    case 'UPDATE_CLIP': {
      const idx = state.project.clips.findIndex((c) => c.id === action.clipId);
      if (idx === -1) return state;
      const existing = state.project.clips[idx];
      const track = state.project.tracks.find((t) => t.id === existing.trackId);
      if (track?.locked) return state;

      const updated: TimelineClip = {
        ...existing,
        ...action.patch,
        transform: action.patch.transform
          ? {
              ...existing.transform,
              ...action.patch.transform,
              crop: action.patch.transform.crop
                ? { ...existing.transform.crop, ...action.patch.transform.crop }
                : existing.transform.crop,
            }
          : existing.transform,
        adjustments: action.patch.adjustments
          ? { ...existing.adjustments, ...action.patch.adjustments }
          : existing.adjustments,
        transition: action.patch.transition
          ? { ...existing.transition, ...action.patch.transition }
          : existing.transition,
        textStyle: action.patch.textStyle && existing.textStyle
          ? { ...existing.textStyle, ...action.patch.textStyle }
          : action.patch.textStyle ?? existing.textStyle,
        shapeStyle: action.patch.shapeStyle && existing.shapeStyle
          ? { ...existing.shapeStyle, ...action.patch.shapeStyle }
          : action.patch.shapeStyle ?? existing.shapeStyle,
        colorGrading: action.patch.colorGrading
          ? {
              ...(existing.colorGrading ?? createDefaultColorGrading()),
              ...action.patch.colorGrading,
            }
          : existing.colorGrading,
        mask: action.patch.mask
          ? { ...(existing.mask ?? createDefaultMask()), ...action.patch.mask }
          : existing.mask,
        audioFx: action.patch.audioFx
          ? { ...(existing.audioFx ?? createDefaultAudioChain()), ...action.patch.audioFx }
          : existing.audioFx,
      };

      const clips = [...state.project.clips];
      clips[idx] = updated;
      return withUpdatedProject(state, { ...state.project, clips }, action.pushHistory ?? true);
    }

    case 'DELETE_CLIP': {
      const target = state.project.clips.find((c) => c.id === action.clipId);
      if (!target) return state;
      const track = state.project.tracks.find((t) => t.id === target.trackId);
      if (track?.locked) return state;

      let clips = state.project.clips.filter((c) => c.id !== action.clipId);
      if (action.ripple) {
        clips = clips.map((c) =>
          c.trackId === target.trackId && c.startTime > target.startTime
            ? { ...c, startTime: Math.max(0, Math.round((c.startTime - target.duration) * 1000) / 1000) }
            : c
        );
      }

      return {
        ...withUpdatedProject(state, { ...state.project, clips }),
        selectedClipId: state.selectedClipId === action.clipId ? null : state.selectedClipId,
      };
    }

    case 'DUPLICATE_CLIP': {
      const src = state.project.clips.find((c) => c.id === action.clipId);
      if (!src) return state;
      const startTime = findNonOverlappingTime(
        state.project.clips,
        src.trackId,
        src.startTime + src.duration,
        src.duration
      );
      const copy: TimelineClip = {
        ...structuredClone(src),
        id: generateId('clip'),
        name: `${src.name} (Copy)`,
        startTime,
      };
      return {
        ...withUpdatedProject(state, {
          ...state.project,
          clips: [...state.project.clips, copy],
        }),
        selectedClipId: copy.id,
      };
    }

    case 'SPLIT_CLIP': {
      const src = state.project.clips.find((c) => c.id === action.clipId);
      if (!src) return state;
      const track = state.project.tracks.find((t) => t.id === src.trackId);
      if (track?.locked) return state;

      const offset = action.splitTime - src.startTime;
      if (offset <= 0.1 || offset >= src.duration - 0.1) return state;

      const leftClip: TimelineClip = {
        ...structuredClone(src),
        duration: Math.round(offset * 1000) / 1000,
        fadeOut: 0,
        keyframes: (src.keyframes ?? []).filter((k) => k.time <= offset),
      };

      const rightClip: TimelineClip = {
        ...structuredClone(src),
        id: generateId('clip'),
        startTime: Math.round(action.splitTime * 1000) / 1000,
        duration: Math.round((src.duration - offset) * 1000) / 1000,
        trimStart:
          src.type === 'video' || src.type === 'audio'
            ? clamp(src.trimStart + offset * (src.speed || 1), 0, src.sourceDuration)
            : src.trimStart,
        fadeIn: 0,
        keyframes: (src.keyframes ?? [])
          .filter((k) => k.time > offset)
          .map((k) => ({ ...k, id: generateId('kf'), time: Math.round((k.time - offset) * 1000) / 1000 })),
      };

      const clips = state.project.clips.flatMap((c) => (c.id === src.id ? [leftClip, rightClip] : [c]));
      return {
        ...withUpdatedProject(state, { ...state.project, clips }),
        selectedClipId: rightClip.id,
      };
    }

    case 'SLIP_CLIP': {
      const clip = state.project.clips.find((c) => c.id === action.clipId);
      if (!clip || (clip.type !== 'video' && clip.type !== 'audio')) return state;
      const maxTrim = Math.max(0, clip.sourceDuration - clip.duration * (clip.speed || 1));
      const nextTrim = clamp(
        Math.round((clip.trimStart + action.deltaSeconds) * 1000) / 1000,
        0,
        maxTrim
      );
      return withUpdatedProject(
        state,
        {
          ...state.project,
          clips: state.project.clips.map((c) =>
            c.id === clip.id ? { ...c, trimStart: nextTrim } : c
          ),
        },
        action.pushHistory ?? true
      );
    }

    case 'ROLL_EDIT': {
      const left = state.project.clips.find((c) => c.id === action.leftClipId);
      const right = state.project.clips.find((c) => c.id === action.rightClipId);
      if (!left || !right || left.trackId !== right.trackId) return state;

      const minBound = left.startTime + 0.2;
      const rightEnd = right.startTime + right.duration;
      const maxBound = rightEnd - 0.2;
      const bound = clamp(Math.round(action.newBoundaryTime * 1000) / 1000, minBound, maxBound);
      const deltaRight = bound - right.startTime;

      const leftMaxDur =
        left.type === 'video' || left.type === 'audio'
          ? (left.sourceDuration - left.trimStart) / (left.speed || 1)
          : 3600;
      const nextLeftDur = clamp(bound - left.startTime, 0.2, leftMaxDur);
      const clampedBound = left.startTime + nextLeftDur;
      const nextRightTrim =
        right.type === 'video' || right.type === 'audio'
          ? clamp(right.trimStart + deltaRight * (right.speed || 1), 0, right.sourceDuration - 0.2)
          : right.trimStart;
      const nextRightDur = Math.max(0.2, rightEnd - clampedBound);

      return withUpdatedProject(
        state,
        {
          ...state.project,
          clips: state.project.clips.map((c) => {
            if (c.id === left.id) return { ...c, duration: Math.round(nextLeftDur * 1000) / 1000 };
            if (c.id === right.id) {
              return {
                ...c,
                startTime: Math.round(clampedBound * 1000) / 1000,
                duration: Math.round(nextRightDur * 1000) / 1000,
                trimStart: Math.round(nextRightTrim * 1000) / 1000,
              };
            }
            return c;
          }),
        },
        action.pushHistory ?? true
      );
    }

    case 'SLIDE_CLIP': {
      const target = state.project.clips.find((c) => c.id === action.clipId);
      if (!target) return state;
      const trackClips = state.project.clips
        .filter((c) => c.trackId === target.trackId)
        .sort((a, b) => a.startTime - b.startTime);
      const idx = trackClips.findIndex((c) => c.id === target.id);
      const prev = idx > 0 ? trackClips[idx - 1] : null;
      const next = idx < trackClips.length - 1 ? trackClips[idx + 1] : null;

      const minStart = prev ? prev.startTime + 0.2 : 0;
      const maxStart = next ? next.startTime + next.duration - target.duration - 0.2 : 3600;
      const nextStart = clamp(Math.round(action.newStartTime * 1000) / 1000, minStart, maxStart);

      return withUpdatedProject(
        state,
        {
          ...state.project,
          clips: state.project.clips.map((c) => {
            if (c.id === target.id) return { ...c, startTime: nextStart };
            if (prev && c.id === prev.id && nextStart < prev.startTime + prev.duration) {
              return { ...c, duration: Math.max(0.2, Math.round((nextStart - prev.startTime) * 1000) / 1000) };
            }
            if (next && c.id === next.id && nextStart + target.duration > next.startTime) {
              const end = next.startTime + next.duration;
              const newNextStart = nextStart + target.duration;
              return {
                ...c,
                startTime: Math.round(newNextStart * 1000) / 1000,
                duration: Math.max(0.2, Math.round((end - newNextStart) * 1000) / 1000),
              };
            }
            return c;
          }),
        },
        action.pushHistory ?? true
      );
    }

    case 'UPSERT_KEYFRAME': {
      const clip = state.project.clips.find((c) => c.id === action.clipId);
      if (!clip) return state;
      const t = clamp(Math.round(action.time * 1000) / 1000, 0, clip.duration);
      const existingList = [...(clip.keyframes ?? [])];
      const matchIdx = existingList.findIndex(
        (k) => k.property === action.property && Math.abs(k.time - t) < 0.04
      );
      const kf: ClipKeyframe = {
        id: matchIdx >= 0 ? existingList[matchIdx].id : generateId('kf'),
        time: t,
        property: action.property,
        value: action.value,
        easing: action.easing ?? (matchIdx >= 0 ? existingList[matchIdx].easing : 'ease-in-out'),
        bezier: action.bezier ?? (matchIdx >= 0 ? existingList[matchIdx].bezier : undefined),
      };
      if (matchIdx >= 0) existingList[matchIdx] = kf;
      else existingList.push(kf);

      return withUpdatedProject(state, {
        ...state.project,
        clips: state.project.clips.map((c) =>
          c.id === clip.id ? { ...c, keyframes: existingList } : c
        ),
      });
    }

    case 'DELETE_KEYFRAME': {
      return withUpdatedProject(state, {
        ...state.project,
        clips: state.project.clips.map((c) =>
          c.id === action.clipId
            ? { ...c, keyframes: (c.keyframes ?? []).filter((k) => k.id !== action.keyframeId) }
            : c
        ),
      });
    }

    case 'ADD_MARKER': {
      const marker: TimelineMarker = {
        id: generateId('mrk'),
        time: Math.max(0, Math.round(action.time * 1000) / 1000),
        label: action.label.trim() || 'Marker',
        color: action.color || '#F59E0B',
      };
      return withUpdatedProject(state, {
        ...state.project,
        markers: [...(state.project.markers ?? []), marker].sort((a, b) => a.time - b.time),
      });
    }

    case 'UPDATE_MARKER': {
      return withUpdatedProject(state, {
        ...state.project,
        markers: (state.project.markers ?? []).map((m) =>
          m.id === action.markerId ? { ...m, ...action.patch } : m
        ),
      });
    }

    case 'DELETE_MARKER': {
      return withUpdatedProject(state, {
        ...state.project,
        markers: (state.project.markers ?? []).filter((m) => m.id !== action.markerId),
      });
    }

    case 'ADD_TRACK': {
      const count = state.project.tracks.filter((t) => t.type === action.trackType).length + 1;
      const labelMap: Record<TrackType, string> = {
        video: `Video Track ${count}`,
        overlay: `Overlay Track ${count}`,
        text: `Text Track ${count}`,
        audio: `Audio Track ${count}`,
      };
      const newTrack: Track = {
        id: generateId('trk'),
        name: labelMap[action.trackType],
        type: action.trackType,
        muted: false,
        hidden: false,
        locked: false,
        solo: false,
        audioFx: createDefaultAudioChain(),
      };

      const tracks = [...state.project.tracks];
      if (action.trackType === 'audio') {
        tracks.push(newTrack);
      } else if (action.trackType === 'text') {
        tracks.unshift(newTrack);
      } else {
        const firstAudio = tracks.findIndex((t) => t.type === 'audio');
        if (firstAudio === -1) tracks.push(newTrack);
        else tracks.splice(firstAudio, 0, newTrack);
      }

      return withUpdatedProject(state, { ...state.project, tracks });
    }

    case 'RENAME_TRACK': {
      return withUpdatedProject(state, {
        ...state.project,
        tracks: state.project.tracks.map((t) =>
          t.id === action.trackId ? { ...t, name: action.name.trim() || t.name } : t
        ),
      });
    }

    case 'TOGGLE_TRACK_FLAG': {
      const tracks = state.project.tracks.map((t) =>
        t.id === action.trackId ? { ...t, [action.flag]: !t[action.flag] } : t
      );
      return withUpdatedProject(state, { ...state.project, tracks });
    }

    case 'UPDATE_TRACK_AUDIO_FX': {
      return withUpdatedProject(state, {
        ...state.project,
        tracks: state.project.tracks.map((t) =>
          t.id === action.trackId
            ? { ...t, audioFx: { ...(t.audioFx ?? createDefaultAudioChain()), ...action.audioFx } }
            : t
        ),
      });
    }

    case 'GROUP_TRACKS': {
      const groupId = generateId('grp');
      const group = {
        id: groupId,
        name: action.name.trim() || 'Track Group',
        color: action.color || '#3B82F6',
        collapsed: false,
      };
      return withUpdatedProject(state, {
        ...state.project,
        trackGroups: [...(state.project.trackGroups ?? []), group],
        tracks: state.project.tracks.map((t) =>
          action.trackIds.includes(t.id) ? { ...t, groupId } : t
        ),
      });
    }

    case 'TOGGLE_GROUP_COLLAPSE': {
      return withUpdatedProject(state, {
        ...state.project,
        trackGroups: (state.project.trackGroups ?? []).map((g) =>
          g.id === action.groupId ? { ...g, collapsed: !g.collapsed } : g
        ),
      });
    }

    case 'DELETE_TRACK': {
      if (state.project.tracks.length <= 1) return state;
      const tracks = state.project.tracks.filter((t) => t.id !== action.trackId);
      const clips = state.project.clips.filter((c) => c.trackId !== action.trackId);
      const selectedClipId =
        state.selectedClipId && clips.some((c) => c.id === state.selectedClipId)
          ? state.selectedClipId
          : null;
      return {
        ...withUpdatedProject(state, { ...state.project, tracks, clips }),
        selectedClipId,
      };
    }

    case 'UPDATE_CANVAS':
      return withUpdatedProject(
        state,
        {
          ...state.project,
          canvas: { ...state.project.canvas, ...action.patch },
        },
        action.pushHistory ?? true
      );

    case 'UPDATE_MASTER_AUDIO':
      return withUpdatedProject(state, {
        ...state.project,
        masterAudio: {
          ...(state.project.masterAudio ?? createDefaultMasterAudio()),
          ...action.patch,
        },
      });

    case 'CREATE_COMPOUND_CLIP': {
      const targets = state.project.clips.filter((c) => action.clipIds.includes(c.id));
      if (targets.length === 0) return state;

      const minStart = Math.min(...targets.map((c) => c.startTime));
      const maxEnd = Math.max(...targets.map((c) => c.startTime + c.duration));
      const totalDur = Math.max(0.5, Math.round((maxEnd - minStart) * 1000) / 1000);

      const usedTrackIds = new Set(targets.map((c) => c.trackId));
      const seqTracks = state.project.tracks.filter((t) => usedTrackIds.has(t.id)).map((t) => structuredClone(t));
      const seqClips = targets.map((c) => ({
        ...structuredClone(c),
        startTime: Math.round((c.startTime - minStart) * 1000) / 1000,
      }));

      const seqId = generateId('seq');
      const sequence: NestedSequence = {
        id: seqId,
        name: action.name?.trim() || `Compound Sequence ${(state.project.sequences?.length ?? 0) + 1}`,
        tracks: seqTracks,
        clips: seqClips,
      };

      const targetTrack =
        state.project.tracks.find((t) => t.type === 'video' && !t.locked) ||
        state.project.tracks.find((t) => t.type === 'overlay' && !t.locked) ||
        state.project.tracks[0];

      const compoundClip: TimelineClip = {
        id: generateId('clip'),
        trackId: targetTrack.id,
        sequenceId: seqId,
        type: 'compound',
        name: sequence.name,
        startTime: minStart,
        duration: totalDur,
        trimStart: 0,
        sourceDuration: totalDur,
        speed: 1,
        reversed: false,
        volume: 100,
        muted: false,
        fadeIn: 0,
        fadeOut: 0,
        transform: {
          x: 0,
          y: 0,
          scale: 1,
          rotation: 0,
          width: state.project.canvas.width,
          height: state.project.canvas.height,
          flipH: false,
          flipV: false,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
        transition: { inType: 'none', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
        keyframes: [],
        speedRamp: [],
        colorGrading: createDefaultColorGrading(),
        blendMode: 'normal',
        mask: createDefaultMask(),
        audioFx: createDefaultAudioChain(),
      };

      const remainingClips = state.project.clips.filter((c) => !action.clipIds.includes(c.id));
      return {
        ...withUpdatedProject(state, {
          ...state.project,
          sequences: [...(state.project.sequences ?? []), sequence],
          clips: [...remainingClips, compoundClip],
        }),
        selectedClipId: compoundClip.id,
      };
    }

    case 'DECOMPOSE_COMPOUND_CLIP': {
      const compound = state.project.clips.find((c) => c.id === action.clipId);
      if (!compound || compound.type !== 'compound' || !compound.sequenceId) return state;
      const seq = (state.project.sequences ?? []).find((s) => s.id === compound.sequenceId);
      if (!seq) return state;

      const existingTrackIds = new Set(state.project.tracks.map((t) => t.id));
      const fallbackVideoTrack =
        state.project.tracks.find((t) => t.type === 'video') ?? state.project.tracks[0];
      const fallbackAudioTrack =
        state.project.tracks.find((t) => t.type === 'audio') ?? fallbackVideoTrack;

      const expandedClips: TimelineClip[] = seq.clips.map((inner) => {
        const cloned = structuredClone(inner);
        const mappedTrackId = existingTrackIds.has(inner.trackId)
          ? inner.trackId
          : inner.type === 'audio'
          ? fallbackAudioTrack.id
          : fallbackVideoTrack.id;
        return {
          ...cloned,
          id: generateId('clip'),
          trackId: mappedTrackId,
          startTime: Math.round((compound.startTime + inner.startTime) * 1000) / 1000,
        };
      });

      const remainingClips = state.project.clips.filter((c) => c.id !== compound.id);
      const stillReferenced = remainingClips.some((c) => c.sequenceId === seq.id);
      const nextSequences = stillReferenced
        ? state.project.sequences ?? []
        : (state.project.sequences ?? []).filter((s) => s.id !== seq.id);

      return {
        ...withUpdatedProject(state, {
          ...state.project,
          sequences: nextSequences,
          clips: [...remainingClips, ...expandedClips],
        }),
        selectedClipId: expandedClips[0]?.id ?? null,
      };
    }

    case 'CREATE_MULTICAM_GROUP': {
      const validIds = action.clipIds.filter((id) =>
        state.project.clips.some((c) => c.id === id && (c.type === 'video' || c.type === 'image'))
      );
      if (validIds.length < 2) return state;
      const group: MultiCamGroup = {
        id: generateId('mcam'),
        name: action.name?.trim() || `Multi-Cam ${(state.project.multiCamGroups?.length ?? 0) + 1}`,
        angleClipIds: validIds,
        activeAngleIndex: 0,
        cuts: [{ time: 0, angleIndex: 0 }],
      };
      return withUpdatedProject(state, {
        ...state.project,
        multiCamGroups: [...(state.project.multiCamGroups ?? []), group],
      });
    }

    case 'SWITCH_MULTICAM_ANGLE': {
      const groups = state.project.multiCamGroups ?? [];
      const idx = groups.findIndex((g) => g.id === action.groupId);
      if (idx === -1) return state;
      const group = groups[idx];
      const clampedAngle = clamp(action.angleIndex, 0, Math.max(0, group.angleClipIds.length - 1));
      const t = Math.max(0, Math.round(action.time * 1000) / 1000);
      const existingCuts = [...(group.cuts ?? [])];
      const nearIdx = existingCuts.findIndex((c) => Math.abs(c.time - t) < 0.08);
      if (nearIdx >= 0) {
        existingCuts[nearIdx] = { time: existingCuts[nearIdx].time, angleIndex: clampedAngle };
      } else {
        existingCuts.push({ time: t, angleIndex: clampedAngle });
      }
      existingCuts.sort((a, b) => a.time - b.time);

      const updatedGroup: MultiCamGroup = {
        ...group,
        activeAngleIndex: clampedAngle,
        cuts: existingCuts,
      };
      const nextGroups = [...groups];
      nextGroups[idx] = updatedGroup;

      return withUpdatedProject(state, {
        ...state.project,
        multiCamGroups: nextGroups,
      });
    }

    case 'DELETE_MULTICAM_GROUP': {
      return withUpdatedProject(state, {
        ...state.project,
        multiCamGroups: (state.project.multiCamGroups ?? []).filter((g) => g.id !== action.groupId),
      });
    }

    case 'APPLY_MOTION_TRACK_KEYFRAMES': {
      return withUpdatedProject(state, {
        ...state.project,
        clips: state.project.clips.map((c) => {
          if (c.id !== action.clipId) return c;
          const preserved = (c.keyframes ?? []).filter((k) => k.property !== 'x' && k.property !== 'y');
          return {
            ...c,
            keyframes: [...preserved, ...action.keyframes],
            motionTrackSourceId: action.sourceClipId ?? c.motionTrackSourceId,
          };
        }),
      });
    }

    case 'SAVE_VERSION_SNAPSHOT': {
      const snap = {
        id: generateId('ver'),
        label: action.label.trim() || `Snapshot ${new Date().toLocaleTimeString()}`,
        createdAt: Date.now(),
        tracks: structuredClone(state.project.tracks),
        clips: structuredClone(state.project.clips),
        canvas: structuredClone(state.project.canvas),
      };
      return withUpdatedProject(
        state,
        {
          ...state.project,
          versions: [snap, ...(state.project.versions ?? [])].slice(0, 20),
        },
        false
      );
    }

    case 'RESTORE_VERSION_SNAPSHOT': {
      const snap = (state.project.versions ?? []).find((v) => v.id === action.versionId);
      if (!snap) return state;
      return {
        ...withUpdatedProject(state, {
          ...state.project,
          tracks: structuredClone(snap.tracks),
          clips: structuredClone(snap.clips),
          canvas: structuredClone(snap.canvas),
        }),
        selectedClipId: null,
      };
    }

    default:
      return state;
  }
}
