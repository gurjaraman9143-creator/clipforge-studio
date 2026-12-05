import type { ProjectData, RendererBackendPreference, TimelineClip } from '../types/editor';
import {
  evaluateClipTransformAtTime,
  getClipVisibilityOrderFromLists,
  sharedHybridCompositor,
  type MediaSourceMap,
} from '../engine/renderer/hybridCompositor';

export type { MediaSourceMap };

export function getClipVisibilityOrder(project: ProjectData, sequenceId?: string | null): TimelineClip[] {
  if (sequenceId) {
    const seq = (project.sequences ?? []).find((s) => s.id === sequenceId);
    if (seq) return getClipVisibilityOrderFromLists(seq.tracks, seq.clips);
  }
  return getClipVisibilityOrderFromLists(project.tracks, project.clips);
}

export function getClipScreenBounds(
  clip: TimelineClip,
  canvasWidth: number,
  canvasHeight: number,
  localTime?: number
) {
  const tf = localTime !== undefined ? evaluateClipTransformAtTime(clip, localTime) : clip.transform;
  const w = tf.width * tf.scale;
  const h = tf.height * tf.scale;
  const cx = canvasWidth / 2 + tf.x;
  const cy = canvasHeight / 2 + tf.y;
  return { cx, cy, w, h, rotation: tf.rotation };
}

export function renderProjectFrame(
  ctx: CanvasRenderingContext2D,
  project: ProjectData,
  time: number,
  mediaMap: MediaSourceMap,
  targetWidth?: number,
  targetHeight?: number,
  preference: RendererBackendPreference = 'auto',
  overrideSequenceId?: string | null
) {
  sharedHybridCompositor.renderFrame(
    ctx,
    project,
    time,
    mediaMap,
    targetWidth,
    targetHeight,
    preference,
    overrideSequenceId
  );
}

export function hitTestVisualClip(
  project: ProjectData,
  time: number,
  canvasX: number,
  canvasY: number,
  sequenceId?: string | null
): TimelineClip | null {
  const seq = sequenceId ? (project.sequences ?? []).find((s) => s.id === sequenceId) : undefined;
  const tracks = seq ? seq.tracks : project.tracks;
  const hiddenTracks = new Set(tracks.filter((t) => t.hidden).map((t) => t.id));
  const ordered = getClipVisibilityOrder(project, sequenceId);

  for (let i = ordered.length - 1; i >= 0; i--) {
    const clip = ordered[i];
    if (hiddenTracks.has(clip.trackId)) continue;
    if (time < clip.startTime || time > clip.startTime + clip.duration) continue;

    const tf = evaluateClipTransformAtTime(clip, time - clip.startTime);
    const cx = project.canvas.width / 2 + tf.x;
    const cy = project.canvas.height / 2 + tf.y;
    const dx = canvasX - cx;
    const dy = canvasY - cy;

    const rad = (-tf.rotation * Math.PI) / 180;
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ly = dx * Math.sin(rad) + dy * Math.cos(rad);

    const hw = (tf.width * tf.scale) / 2;
    const hh = (tf.height * tf.scale) / 2;

    if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) {
      return clip;
    }
  }
  return null;
}
