import test from 'node:test';
import assert from 'node:assert/strict';
import { executeValidatedAICommands, validateAICommands } from '../src/ai/commandRegistry';
import { createDefaultProject } from '../src/state/editorReducer';
import type { MediaAsset } from '../src/types/editor';

function makeDummyAsset(id: string): MediaAsset {
  return {
    id,
    name: 'broll.mp4',
    type: 'video',
    mimeType: 'video/mp4',
    size: 1024,
    duration: 8,
    width: 1920,
    height: 1080,
    objectUrl: 'blob:dummy',
    blob: new Blob(['dummy']),
    createdAt: Date.now(),
  };
}

test('validateAICommands rejects unknown actions, missing assets, and locked track edits', () => {
  const project = createDefaultProject('AI Test');
  // Lock video track
  project.tracks = project.tracks.map((t) =>
    t.id === 'trk_video_1' ? { ...t, locked: true } : t
  );
  project.clips.push({
    id: 'locked_clip',
    trackId: 'trk_video_1',
    assetId: 'asset_1',
    type: 'video',
    name: 'locked.mp4',
    startTime: 0,
    duration: 5,
    trimStart: 0,
    sourceDuration: 5,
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
  });

  const assets = [makeDummyAsset('asset_1')];

  const result = validateAICommands(
    [
      { action: 'add_text_clip', startTime: 0.5, duration: 3, text: 'Launch Video', style: 'cinematic' },
      { action: 'add_asset_clip', assetId: 'non_existent_asset' },
      { action: 'delete_clip', clipId: 'locked_clip' },
      { action: 'totally_fake_action', foo: 'bar' },
      { action: 'set_aspect_ratio', preset: '9:16' },
    ],
    project,
    assets
  );

  assert.equal(result.validCommands.length, 2);
  assert.equal(result.rejected.length, 3);
  assert.match(result.rejected[0].reason, /not found/i);
  assert.match(result.rejected[1].reason, /locked track/i);
  assert.match(result.rejected[2].reason, /Unknown AI command/i);

  const { nextProject, appliedSummaries } = executeValidatedAICommands(
    project,
    assets,
    result.validCommands
  );

  assert.equal(appliedSummaries.length, 2);
  assert.equal(nextProject.canvas.preset, '9:16');
  assert.equal(nextProject.canvas.width, 1080);
  assert.equal(nextProject.canvas.height, 1920);
  assert.equal(nextProject.clips.length, 2);
  assert.equal(nextProject.clips[1].type, 'text');
  assert.equal(nextProject.clips[1].textStyle?.content, 'Launch Video');
});
