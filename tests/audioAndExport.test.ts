import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeClipGainAtTime,
  computeDuckingMultiplier,
  isTrackAudible,
} from '../src/utils/audioEngine';
import { computeExportDimensions, getVideoBitrate } from '../src/utils/exporter';
import { createDefaultProject } from '../src/state/editorReducer';
import { createDefaultAudioChain } from '../src/utils/migrations';
import type { TimelineClip } from '../src/types/editor';

test('isTrackAudible handles solo and mute flags accurately', () => {
  const project = createDefaultProject('Audio Solo');
  const videoTrack = project.tracks.find((t) => t.id === 'trk_video_1')!;
  const audioTrack = project.tracks.find((t) => t.id === 'trk_audio_1')!;

  assert.equal(isTrackAudible(videoTrack, project.tracks), true);
  assert.equal(isTrackAudible(audioTrack, project.tracks), true);

  // Solo audioTrack -> videoTrack is silenced
  audioTrack.solo = true;
  assert.equal(isTrackAudible(audioTrack, project.tracks), true);
  assert.equal(isTrackAudible(videoTrack, project.tracks), false);

  // Mute overrides solo
  audioTrack.muted = true;
  assert.equal(isTrackAudible(audioTrack, project.tracks), false);
});

test('computeDuckingMultiplier & computeClipGainAtTime attenuate background music under speech', () => {
  const project = createDefaultProject('Ducking');
  const speechClip: TimelineClip = {
    id: 'voice_1',
    trackId: 'trk_video_1',
    assetId: 'a_voice',
    type: 'video',
    name: 'speech.mp4',
    startTime: 2,
    duration: 4,
    trimStart: 0,
    sourceDuration: 10,
    speed: 1,
    volume: 100,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    transform: {
      x: 0, y: 0, scale: 1, rotation: 0, width: 1920, height: 1080,
      flipH: false, flipV: false, crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
    transition: { inType: 'none', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
    audioFx: createDefaultAudioChain(),
  };

  const bgMusic: TimelineClip = {
    ...speechClip,
    id: 'bgm_1',
    trackId: 'trk_audio_1',
    type: 'audio',
    name: 'bgm.mp3',
    startTime: 0,
    duration: 8,
    audioFx: {
      ...createDefaultAudioChain(),
      duckingEnabled: true,
      duckingAmount: 60,
    },
  };

  project.clips = [speechClip, bgMusic];
  const audioTrack = project.tracks.find((t) => t.id === 'trk_audio_1');

  // Outside speech range (t = 1s) -> full gain
  assert.equal(computeDuckingMultiplier(project, bgMusic, audioTrack, 1), 1);
  // Inside speech range (t = 3s) -> attenuated to 0.4
  assert.ok(Math.abs(computeDuckingMultiplier(project, bgMusic, audioTrack, 3) - 0.4) < 0.001);
  assert.ok(Math.abs(computeClipGainAtTime(project, bgMusic, audioTrack, 3, false) - 0.4) < 0.001);
});

test('computeExportDimensions computes even dimensions for 720p, 1080p, 1440p, and 4K', () => {
  const project = createDefaultProject('Export Dims');

  assert.deepEqual(computeExportDimensions(project, '720p'), { width: 1280, height: 720 });
  assert.deepEqual(computeExportDimensions(project, '1080p'), { width: 1920, height: 1080 });
  assert.deepEqual(computeExportDimensions(project, '1440p'), { width: 2560, height: 1440 });
  assert.deepEqual(computeExportDimensions(project, '4k'), { width: 3840, height: 2160 });

  // Vertical 9:16 canvas scales short edge cleanly
  project.canvas = { preset: '9:16', width: 1080, height: 1920, backgroundColor: '#000', fps: 30 };
  assert.deepEqual(computeExportDimensions(project, '4k'), { width: 2160, height: 3840 });

  assert.ok(getVideoBitrate(3840, 2160, 'studio') > getVideoBitrate(1920, 1080, 'high'));
});
