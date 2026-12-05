import test from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_SCHEMA_VERSION, migrateClip, migrateProject } from '../src/utils/migrations';
import type { ProjectData, TimelineClip } from '../src/types/editor';

test('migrateProject upgrades legacy v1 project without losing clips, tracks, or assets', () => {
  const legacyProject = {
    id: 'proj_legacy_1',
    title: 'Legacy V1 Edit',
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    canvas: {
      preset: '16:9',
      width: 1920,
      height: 1080,
      backgroundColor: '#000000',
      fps: 30,
    },
    tracks: [
      { id: 'trk_v1', name: 'Video 1', type: 'video', muted: false, hidden: false, locked: false },
      { id: 'trk_a1', name: 'Audio 1', type: 'audio', muted: true, hidden: false, locked: false },
    ],
    clips: [
      {
        id: 'clip_1',
        trackId: 'trk_v1',
        assetId: 'asset_99',
        type: 'video',
        name: 'intro.mp4',
        startTime: 0,
        duration: 4.5,
        trimStart: 0.5,
        sourceDuration: 10,
        speed: 1,
        volume: 85,
        muted: false,
        fadeIn: 0.2,
        fadeOut: 0.3,
        transform: {
          x: 10,
          y: -20,
          scale: 1.1,
          rotation: 0,
          width: 1920,
          height: 1080,
          flipH: false,
          flipV: false,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        adjustments: { brightness: 105, contrast: 110, saturation: 100, opacity: 100 },
        transition: { inType: 'fade', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
      } as TimelineClip,
    ],
    assetIds: ['asset_99'],
  } as ProjectData;

  const migrated = migrateProject(legacyProject);

  assert.equal(migrated.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(migrated.title, 'Legacy V1 Edit');
  assert.deepEqual(migrated.assetIds, ['asset_99']);
  assert.equal(migrated.tracks.length, 2);
  assert.equal(migrated.tracks[1].muted, true);
  assert.equal(migrated.tracks[0].solo, false);
  assert.ok(migrated.tracks[0].audioFx);

  assert.equal(migrated.clips.length, 1);
  const clip = migrated.clips[0];
  assert.equal(clip.id, 'clip_1');
  assert.equal(clip.adjustments.contrast, 110);
  assert.deepEqual(clip.keyframes, []);
  assert.deepEqual(clip.speedRamp, []);
  assert.equal(clip.reversed, false);
  assert.equal(clip.blendMode, 'normal');
  assert.equal(clip.mask?.shape, 'none');
  assert.equal(clip.colorGrading?.lutPreset, 'none');
  assert.equal(migrated.masterAudio?.gain, 100);
  assert.deepEqual(migrated.markers, []);
  assert.deepEqual(migrated.sequences, []);
  assert.deepEqual(migrated.versions, []);
});

test('migrateClip preserves partial colorGrading and mask fields while filling defaults', () => {
  const partialClip = {
    id: 'clip_partial',
    trackId: 'trk_v1',
    type: 'image',
    name: 'photo.png',
    startTime: 2,
    duration: 5,
    trimStart: 0,
    sourceDuration: 3600,
    speed: 1,
    volume: 100,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    transform: {
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
      width: 1280,
      height: 720,
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
    transition: { inType: 'none', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
    colorGrading: {
      exposure: 25,
      lutPreset: 'kodak-warm',
    },
    mask: {
      shape: 'ellipse',
    },
  } as unknown as TimelineClip;

  const migrated = migrateClip(partialClip);
  assert.equal(migrated.colorGrading?.exposure, 25);
  assert.equal(migrated.colorGrading?.lutPreset, 'kodak-warm');
  assert.equal(migrated.colorGrading?.wheels.lift.r, 0);
  assert.equal(migrated.mask?.shape, 'ellipse');
  assert.equal(migrated.mask?.feather, 8);
});
