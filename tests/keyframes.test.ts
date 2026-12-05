import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEasing,
  buildCurveLut,
  evaluateClipSourceTime,
  evaluateKeyframeProperty,
  parseCubeLut,
  solveCubicBezier,
} from '../src/utils/keyframes';
import type { ClipKeyframe, TimelineClip } from '../src/types/editor';

test('solveCubicBezier and applyEasing compute valid monotonic curves', () => {
  assert.equal(solveCubicBezier(0, 0.25, 0.1, 0.25, 1), 0);
  assert.equal(solveCubicBezier(1, 0.25, 0.1, 0.25, 1), 1);

  const midEaseOut = applyEasing(0.5, 'bezier', [0.22, 1, 0.36, 1]);
  assert.ok(midEaseOut > 0.7 && midEaseOut <= 1);
  assert.equal(applyEasing(0.5, 'linear'), 0.5);
});

test('evaluateKeyframeProperty interpolates values across multiple keyframes', () => {
  const kfs: ClipKeyframe[] = [
    { id: 'k1', time: 1, property: 'scale', value: 1, easing: 'linear' },
    { id: 'k2', time: 3, property: 'scale', value: 2, easing: 'linear' },
  ];

  assert.equal(evaluateKeyframeProperty(kfs, 'scale', 0, 0.5), 1);
  assert.equal(evaluateKeyframeProperty(kfs, 'scale', 2, 0.5), 1.5);
  assert.equal(evaluateKeyframeProperty(kfs, 'scale', 5, 0.5), 2);
  assert.equal(evaluateKeyframeProperty(kfs, 'rotation', 2, 15), 15);
});

test('evaluateClipSourceTime handles reverse playback and speed ramps', () => {
  const baseClip = {
    id: 'c1',
    trackId: 'trk_1',
    type: 'video',
    name: 'v.mp4',
    startTime: 0,
    duration: 4,
    trimStart: 1,
    sourceDuration: 10,
    speed: 1,
    reversed: true,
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
  } as TimelineClip;

  // Reversed from trimStart=1, dur=4 -> plays 5s down to 1s
  assert.equal(evaluateClipSourceTime(baseClip, 0), 5);
  assert.equal(evaluateClipSourceTime(baseClip, 4), 1);

  // Forward with speed ramp 2x throughout
  const ramped: TimelineClip = {
    ...baseClip,
    reversed: false,
    trimStart: 0,
    speedRamp: [
      { id: 'r1', progress: 0, speed: 2 },
      { id: 'r2', progress: 1, speed: 2 },
    ],
  };
  const srcEnd = evaluateClipSourceTime(ramped, 4);
  assert.ok(Math.abs(srcEnd - 8) < 0.05);
});

test('buildCurveLut and parseCubeLut handle custom curves and .cube 3D LUT parsing', () => {
  const lut = buildCurveLut([
    { x: 0, y: 0 },
    { x: 0.5, y: 0.75 },
    { x: 1, y: 1 },
  ]);
  assert.equal(lut.length, 256);
  assert.equal(lut[0], 0);
  assert.equal(lut[255], 255);
  assert.ok(lut[128] > 180);

  const sampleCube = [
    'TITLE "Test Look"',
    'LUT_3D_SIZE 2',
    '0 0 0',
    '1 0 0',
    '0 1 0',
    '1 1 0',
    '0 0 1',
    '1 0 1',
    '0 1 1',
    '1 1 1',
  ].join('\n');

  const parsed = parseCubeLut(sampleCube);
  assert.equal(parsed.title, 'Test Look');
  assert.equal(parsed.size, 2);
  assert.equal(parsed.data.length, 24);

  assert.throws(() => parseCubeLut('TITLE "Broken"\nLUT_3D_SIZE 4\n0 0 0\n'));
});
