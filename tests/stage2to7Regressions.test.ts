import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  blendModeToInt,
  maskApplyModeToInt,
  parseCssHexColor,
  resolveBackend,
} from '../src/engine/renderer/types';
import {
  extractTemplateGray,
  matchTemplatePatch,
  remapTrackedKeyframesToOverlay,
} from '../src/utils/motionTracker';
import {
  createDefaultProject,
  createShapeClip,
  createTextClip,
  editorReducer,
} from '../src/state/editorReducer';
import { computeClipGainAtTime } from '../src/utils/audioEngine';
import { evaluateKeyframeProperty } from '../src/utils/keyframes';
import { executeValidatedAICommands, validateAICommands } from '../src/ai/commandRegistry';
import { computeAudioSyncOffset, SFX_PRESETS, synthesizeSfxWavBytes } from '../src/utils/audioSfx';
import { isValidWavBuffer } from '../src/utils/wavUtils';
import { createCloudStore } from '../server/cloudStore';
import type { MediaAsset, TimelineClip } from '../src/types/editor';

function makeVideoClip(id: string, startTime: number, duration: number, trackId = 'trk_video_1'): TimelineClip {
  return {
    id,
    trackId,
    assetId: `asset_${id}`,
    type: 'video',
    name: `${id}.mp4`,
    startTime,
    duration,
    trimStart: 0,
    sourceDuration: duration,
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
      width: 1920,
      height: 1080,
      flipH: false,
      flipV: false,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
    transition: { inType: 'none', inDuration: 0.4, outType: 'none', outDuration: 0.4 },
  };
}

test('Stage 2: GPU backend resolution & shader enum/color mappers behave deterministically', () => {
  assert.equal(resolveBackend('auto', { webgpu: true, webgl2: true, canvas2d: true, preferred: 'webgpu' }), 'webgpu');
  assert.equal(resolveBackend('auto', { webgpu: false, webgl2: true, canvas2d: true, preferred: 'webgl2' }), 'webgl2');
  assert.equal(resolveBackend('webgpu', { webgpu: false, webgl2: true, canvas2d: true, preferred: 'webgl2' }), 'webgl2');
  assert.equal(resolveBackend('webgl2', { webgpu: true, webgl2: false, canvas2d: true, preferred: 'webgpu' }), 'canvas2d');

  assert.equal(blendModeToInt('normal'), 0);
  assert.equal(blendModeToInt('color-dodge'), 6);
  assert.equal(maskApplyModeToInt('clip'), 0);
  assert.equal(maskApplyModeToInt('grade-only'), 1);
  assert.equal(maskApplyModeToInt('blur-outside'), 2);

  const [r, g, b] = parseCssHexColor('#3B82F6');
  assert.ok(Math.abs(r - 0x3b / 255) < 0.01);
  assert.ok(Math.abs(g - 0x82 / 255) < 0.01);
  assert.ok(Math.abs(b - 0xf6 / 255) < 0.01);
});

test('Stage 3: Local 2D SAD motion tracker tracks a moving bright target accurately', () => {
  const w = 96;
  const h = 64;
  const drawBox = (cx: number, cy: number): Uint8ClampedArray => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const inside = Math.abs(x - cx) <= 6 && Math.abs(y - cy) <= 6;
        const val = inside ? 240 : 20;
        buf[idx] = val;
        buf[idx + 1] = val;
        buf[idx + 2] = val;
        buf[idx + 3] = 255;
      }
    }
    return buf;
  };

  const frame1 = drawBox(30, 30);
  const frame2 = drawBox(40, 35); // shifted +10px X, +5px Y
  const tplW = 14;
  const tplH = 14;
  const tpl = extractTemplateGray(frame1, w, 30 - 7, 30 - 7, tplW, tplH);
  const match = matchTemplatePatch(tpl, tplW, tplH, frame2, w, h, 30, 30, 18);

  assert.ok(Math.abs(match.cxPx - 40) <= 1, `Expected cx ~40, got ${match.cxPx}`);
  assert.ok(Math.abs(match.cyPx - 35) <= 1, `Expected cy ~35, got ${match.cyPx}`);
  assert.ok(match.confidence > 0.85);

  const srcClip = makeVideoClip('vid1', 0, 4);
  srcClip.keyframes = [
    { id: 'k1', time: 0, property: 'x', value: 120, easing: 'linear' },
    { id: 'k2', time: 2, property: 'y', value: -80, easing: 'linear' },
  ];
  const overlay = createShapeClip('trk_overlay_1', 1, 'circle', '#3B82F6');
  overlay.duration = 2;
  const remapped = remapTrackedKeyframesToOverlay(srcClip, overlay);
  assert.ok(remapped.some((k) => k.property === 'x' && k.time === 1));
  assert.ok(remapped.some((k) => k.property === 'y' && k.time === 1 && k.value === -80));
});

test('Stage 3: Reducer handles Multi-Cam switching, audio muting, Compound decomposition & Bezier blur keyframes', () => {
  const proj = createDefaultProject('Pro Edit Test');
  const cam1 = makeVideoClip('cam1', 0, 6, 'trk_video_1');
  const cam2 = makeVideoClip('cam2', 0, 6, 'trk_overlay_1');
  proj.clips.push(cam1, cam2);

  let state: ReturnType<typeof editorReducer> = { project: proj, past: [], future: [], selectedClipId: null };
  state = editorReducer(state, {
    type: 'CREATE_MULTICAM_GROUP',
    name: 'Interview Sync',
    clipIds: ['cam1', 'cam2'],
  });
  assert.equal((state.project.multiCamGroups ?? []).length, 1);
  const mcId = state.project.multiCamGroups![0].id;
  const trk1 = state.project.tracks.find((t) => t.id === 'trk_video_1');
  const trk2 = state.project.tracks.find((t) => t.id === 'trk_overlay_1');

  // Before cut at 2.5s, cam1 is active and cam2 is muted
  assert.ok(computeClipGainAtTime(state.project, cam1, trk1, 1.0, false) > 0.9);
  assert.equal(computeClipGainAtTime(state.project, cam2, trk2, 1.0, false), 0);

  // Switch angle to cam2 (index 1) at t = 2.5s
  state = editorReducer(state, {
    type: 'SWITCH_MULTICAM_ANGLE',
    groupId: mcId,
    angleIndex: 1,
    time: 2.5,
  });
  assert.equal(computeClipGainAtTime(state.project, cam1, trk1, 3.0, false), 0);
  assert.ok(computeClipGainAtTime(state.project, cam2, trk2, 3.0, false) > 0.9);

  // Nest both into a compound clip, then decompose back
  state = editorReducer(state, {
    type: 'CREATE_COMPOUND_CLIP',
    clipIds: ['cam1', 'cam2'],
    name: 'Nested Interview',
  });
  const compound = state.project.clips.find((c) => c.type === 'compound');
  assert.ok(compound);

  state = editorReducer(state, {
    type: 'DECOMPOSE_COMPOUND_CLIP',
    clipId: compound.id,
  });
  assert.equal(state.project.clips.some((c) => c.type === 'compound'), false);
  assert.equal(state.project.clips.length, 2);

  // Bezier keyframe evaluation for blur
  const blurVal = evaluateKeyframeProperty(
    [
      { id: 'b1', time: 0, property: 'blur', value: 0, easing: 'bezier', bezier: [0.22, 1, 0.36, 1] },
      { id: 'b2', time: 2, property: 'blur', value: 16, easing: 'linear' },
    ],
    'blur',
    1.0,
    0
  );
  assert.ok(blurVal > 8 && blurVal <= 16);
});

test('Stage 4: AI Command Registry supports kinetic animations, new transitions, and set_clip_keyframes', () => {
  const proj = createDefaultProject('AI V2');
  const clip = makeVideoClip('v_main', 0, 5);
  proj.clips.push(clip);
  const assets: MediaAsset[] = [];

  const validation = validateAICommands(
    [
      {
        action: 'add_text_clip',
        startTime: 0.5,
        duration: 2.5,
        text: 'Hinglish Caption',
        style: 'subtitle',
        animation: 'kinetic-pop',
      },
      {
        action: 'update_clip_transition',
        clipId: 'v_main',
        inType: 'whip-pan',
        outType: 'flash-cut',
      },
      {
        action: 'set_clip_keyframes',
        clipId: 'v_main',
        replaceExisting: true,
        keyframes: [
          { time: 0, property: 'scale', value: 1.0, easing: 'ease-in-out' },
          { time: 4, property: 'scale', value: 1.25, easing: 'ease-in-out' },
          { time: 4, property: 'vignette', value: 45 },
        ],
      },
    ],
    proj,
    assets
  );

  assert.equal(validation.rejected.length, 0);
  assert.equal(validation.validCommands.length, 3);

  const { nextProject } = executeValidatedAICommands(proj, assets, validation.validCommands);
  const updatedVideo = nextProject.clips.find((c) => c.id === 'v_main')!;
  const addedText = nextProject.clips.find((c) => c.type === 'text')!;
  assert.equal(updatedVideo.transition.inType, 'whip-pan');
  assert.equal(updatedVideo.transition.outType, 'flash-cut');
  assert.equal(updatedVideo.keyframes?.length, 3);
  assert.equal(addedText.textStyle?.animation, 'kinetic-pop');
});

test('Stage 5: SFX generator outputs valid RIFF WAVs and audio sync finds exact transient lag', () => {
  for (const preset of SFX_PRESETS) {
    const { wavBytes } = synthesizeSfxWavBytes(preset.id, 44100);
    assert.equal(isValidWavBuffer(wavBytes), true, `SFX ${preset.id} must produce valid RIFF WAV`);
  }

  // Create two 16kHz PCM signals with a clap impulse at 0.5s in ref and 1.25s in target
  const sr = 16000;
  const len = sr * 3;
  const ref = new Float32Array(len);
  const target = new Float32Array(len);
  for (let i = 0; i < 400; i++) {
    const env = Math.sin((i / 400) * Math.PI);
    ref[Math.floor(0.5 * sr) + i] = env;
    target[Math.floor(1.25 * sr) + i] = env;
  }

  const sync = computeAudioSyncOffset(ref, target, sr, 4);
  // Clap in ref is at 0.5s and in target at 1.25s -> target should shift -0.75s relative to ref
  assert.ok(Math.abs(sync.offsetSeconds - -0.75) < 0.03, `Expected ~ -0.75s, got ${sync.offsetSeconds}`);
  assert.ok(sync.confidence > 0.75);
});

test('Stage 7: CloudStore enforces per-user isolation, deduplicated asset ownership, share links & comments', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipforge-cloud-test-'));
  try {
    const store = createCloudStore(tmpDir);
    const alice = await store.registerUser({ email: 'alice@example.com', password: 'ClipForgePass9!', name: 'Alice' });
    const bob = await store.registerUser({ email: 'bob@example.com', password: 'ClipForgePass9!', name: 'Bob' });

    assert.ok(store.verifyToken(alice.token)?.id === alice.user.id);
    assert.equal(store.verifyToken('tampered.token.value'), null);

    const proj = createDefaultProject('Alice Cut');
    proj.clips.push(createTextClip('trk_text_1', 0, proj.canvas, 'heading', 'Hello'));
    await store.saveProject(alice.user.id, proj, []);

    // Bob cannot see, read, or delete Alice's project
    const bobList = await store.listProjects(bob.user.id);
    assert.equal(bobList.length, 0);
    assert.equal(await store.getProject(bob.user.id, proj.id), null);
    assert.equal(await store.deleteProject(bob.user.id, proj.id), false);

    // Alice can read her project
    const aliceProj = await store.getProject(alice.user.id, proj.id);
    assert.equal(aliceProj?.project.title, 'Alice Cut');

    // Asset deduplication + ownership guard
    const blobBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const realHash = `${crypto.createHash('sha256').update(blobBytes).digest('hex')}_${blobBytes.byteLength}`;
    const put1 = await store.putAsset(alice.user.id, realHash, blobBytes, {
      name: 'clip.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(put1.deduplicated, false);
    assert.ok((await store.getAsset(alice.user.id, realHash)) !== null);
    assert.equal(await store.getAsset(bob.user.id, realHash), null);

    // Share link + comments
    const share = await store.createShareLink(alice.user.id, proj.id);
    const guestComment = await store.addCommentByShareToken(share.token, {
      authorName: 'Director',
      time: 1.5,
      text: 'Tighten intro cut',
    });
    assert.equal(guestComment.authorName, 'Director');

    const review = await store.getShareReview(share.token);
    assert.equal(review?.projectSummary.title, 'Alice Cut');
    assert.equal(review?.comments.length, 1);

    const toggled = await store.toggleCommentResolved(alice.user.id, proj.id, guestComment.id);
    assert.equal(toggled[0].resolved, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
