import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProject,
  createTextClip,
  editorReducer,
  type EditorHistoryState,
} from '../src/state/editorReducer';
import type { TimelineClip } from '../src/types/editor';

function makeInitialState(): EditorHistoryState {
  return {
    project: createDefaultProject('Test Project'),
    past: [],
    future: [],
    selectedClipId: null,
  };
}

function makeVideoClip(id: string, trackId: string, startTime: number, duration: number, trimStart = 0): TimelineClip {
  return {
    id,
    trackId,
    assetId: 'asset_v1',
    type: 'video',
    name: `${id}.mp4`,
    startTime,
    duration,
    trimStart,
    sourceDuration: 30,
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
      width: 1920,
      height: 1080,
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
    transition: { inType: 'none', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
    keyframes: [],
  };
}

test('SPLIT_CLIP splits clip and adjusts right clip trimStart and keyframes, and supports UNDO/REDO', () => {
  let state = makeInitialState();
  const clip = makeVideoClip('c1', 'trk_video_1', 0, 10, 2);
  state = editorReducer(state, { type: 'ADD_CLIP', clip });
  state = editorReducer(state, {
    type: 'UPSERT_KEYFRAME',
    clipId: 'c1',
    property: 'x',
    time: 7,
    value: 150,
  });

  state = editorReducer(state, { type: 'SPLIT_CLIP', clipId: 'c1', splitTime: 4 });
  assert.equal(state.project.clips.length, 2);
  const [left, right] = state.project.clips;
  assert.equal(left.duration, 4);
  assert.equal(right.startTime, 4);
  assert.equal(right.duration, 6);
  assert.equal(right.trimStart, 6);
  assert.equal(right.keyframes?.length, 1);
  assert.equal(right.keyframes?.[0].time, 3);

  state = editorReducer(state, { type: 'UNDO' });
  assert.equal(state.project.clips.length, 1);
  assert.equal(state.project.clips[0].duration, 10);

  state = editorReducer(state, { type: 'REDO' });
  assert.equal(state.project.clips.length, 2);
});

test('DELETE_CLIP with ripple shifts downstream clips earlier on the same track', () => {
  let state = makeInitialState();
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c1', 'trk_video_1', 0, 3) });
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c2', 'trk_video_1', 3, 4) });
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c3', 'trk_video_1', 8, 2) });

  state = editorReducer(state, { type: 'DELETE_CLIP', clipId: 'c1', ripple: true });
  assert.equal(state.project.clips.length, 2);
  assert.equal(state.project.clips[0].startTime, 0);
  assert.equal(state.project.clips[1].startTime, 5);
});

test('SLIP_CLIP, ROLL_EDIT, and SLIDE_CLIP mutate clip boundaries within source bounds', () => {
  let state = makeInitialState();
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c1', 'trk_video_1', 0, 5, 2) });
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c2', 'trk_video_1', 5, 5, 5) });
  state = editorReducer(state, { type: 'ADD_CLIP', clip: makeVideoClip('c3', 'trk_video_1', 10, 5, 1) });

  // Slip c1 forward by 3s -> trimStart becomes 5s without changing timeline start/duration
  state = editorReducer(state, { type: 'SLIP_CLIP', clipId: 'c1', deltaSeconds: 3 });
  assert.equal(state.project.clips[0].trimStart, 5);
  assert.equal(state.project.clips[0].duration, 5);

  // Roll edit boundary between c1 and c2 from 5s to 6.5s
  state = editorReducer(state, { type: 'ROLL_EDIT', leftClipId: 'c1', rightClipId: 'c2', newBoundaryTime: 6.5 });
  assert.equal(state.project.clips[0].duration, 6.5);
  assert.equal(state.project.clips[1].startTime, 6.5);
  assert.equal(state.project.clips[1].duration, 3.5);
  assert.equal(state.project.clips[1].trimStart, 6.5);

  // Slide c2 left to 5.5s -> trims c1 duration to 5.5s
  state = editorReducer(state, { type: 'SLIDE_CLIP', clipId: 'c2', newStartTime: 5.5 });
  assert.equal(state.project.clips[1].startTime, 5.5);
  assert.equal(state.project.clips[0].duration, 5.5);
});

test('ADD_MARKER, CREATE_COMPOUND_CLIP, and SAVE/RESTORE_VERSION_SNAPSHOT work atomically', () => {
  let state = makeInitialState();
  const c1 = makeVideoClip('c1', 'trk_video_1', 1, 4);
  const t1 = createTextClip('trk_text_1', 2, state.project.canvas, 'heading', 'Title', 3);
  state = editorReducer(state, { type: 'ADD_CLIP', clip: c1 });
  state = editorReducer(state, { type: 'ADD_CLIP', clip: t1 });
  state = editorReducer(state, { type: 'ADD_MARKER', time: 2.5, label: 'Beat Drop' });

  assert.equal(state.project.markers?.length, 1);
  assert.equal(state.project.markers?.[0].label, 'Beat Drop');

  state = editorReducer(state, { type: 'SAVE_VERSION_SNAPSHOT', label: 'Pre-Compound' });
  assert.equal(state.project.versions?.length, 1);
  const versionId = state.project.versions![0].id;

  state = editorReducer(state, {
    type: 'CREATE_COMPOUND_CLIP',
    clipIds: ['c1', t1.id],
    name: 'Intro Stack',
  });
  assert.equal(state.project.clips.length, 1);
  assert.equal(state.project.clips[0].type, 'compound');
  assert.equal(state.project.clips[0].startTime, 1);
  assert.equal(state.project.clips[0].duration, 4);
  assert.equal(state.project.sequences?.length, 1);
  assert.equal(state.project.sequences?.[0].clips.length, 2);

  // Restore snapshot back to 2 clips
  state = editorReducer(state, { type: 'RESTORE_VERSION_SNAPSHOT', versionId });
  assert.equal(state.project.clips.length, 2);
});
