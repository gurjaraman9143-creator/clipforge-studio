import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createClipForgeApp } from '../server.ts';
import { AI_MODELS, classifyGeminiError, isFreeTierCompatibleModel } from '../server/aiConfig.ts';
import {
  LocalStorageProvider,
  S3StorageProvider,
  createObjectStorageFromEnv,
  hasValidS3EnvConfig,
} from '../server/objectStorage.ts';
import { createDefaultProject } from '../src/state/editorReducer';
import { createDefaultColorGrading, createDefaultMask } from '../src/utils/migrations';
import {
  classifyStorageQuota,
  detectMissingProjectAssets,
  formatStorageError,
  isStorageQuotaError,
} from '../src/utils/storage';
import {
  createZipBytes,
  exportProjectZipBackup,
  importProjectZipBackup,
  parseZipArchive,
} from '../src/utils/zipBackup';
import type { MediaAsset, TimelineClip } from '../src/types/editor';

function makeTestAsset(id: string, name: string, type: 'video' | 'image' | 'audio', bytes: Uint8Array): MediaAsset {
  const mimeType =
    type === 'video' ? 'video/mp4' : type === 'image' ? 'image/png' : 'audio/wav';
  const blob = new Blob([bytes.slice().buffer], { type: mimeType });
  return {
    id,
    name,
    type,
    mimeType,
    size: bytes.byteLength,
    duration: type === 'image' ? 5 : 4.2,
    width: type === 'audio' ? 0 : 1280,
    height: type === 'audio' ? 0 : 720,
    objectUrl: '',
    blob,
    createdAt: 1700000000000,
    hash: `sha_${id}_${bytes.byteLength}`,
    waveformPeaks: type === 'audio' ? [0.2, 0.7, 0.4] : undefined,
    missing: false,
  };
}

function makeClip(id: string, assetId: string, type: 'video' | 'image' | 'audio', trackId: string): TimelineClip {
  return {
    id,
    trackId,
    assetId,
    type,
    name: `${id}_clip`,
    startTime: 0,
    duration: 4,
    trimStart: 0,
    sourceDuration: 10,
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
    colorGrading: createDefaultColorGrading(),
    mask: createDefaultMask(),
    blendMode: 'normal',
  };
}

test('Zero-Budget 1: StorageProvider defaults to LocalStorageProvider when S3 credentials are absent, partial, placeholder, or invalid', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-zb-storage-'));
  try {
    // 1. Completely unset env -> LocalStorageProvider
    const defaultProvider = createObjectStorageFromEnv(tmpDir, {} as NodeJS.ProcessEnv);
    assert.equal(defaultProvider.backendName, 'local-fs');
    assert.ok(defaultProvider instanceof LocalStorageProvider);

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    await defaultProvider.putObject('assets/sample.bin', payload);
    const loaded = await defaultProvider.getObject('assets/sample.bin');
    assert.deepEqual(Array.from(loaded?.bytes ?? []), Array.from(payload));
    assert.equal((await defaultProvider.headObject('assets/sample.bin'))?.size, 5);
    assert.equal(await defaultProvider.deleteObject('assets/sample.bin'), true);

    // 2. Partial credentials -> LocalStorageProvider
    const partialProvider = createObjectStorageFromEnv(tmpDir, {
      S3_BUCKET: 'my-bucket',
    } as NodeJS.ProcessEnv);
    assert.equal(partialProvider.backendName, 'local-fs');

    // 3. Placeholder credentials -> LocalStorageProvider
    assert.equal(
      hasValidS3EnvConfig({
        S3_BUCKET: 'your-bucket',
        S3_ACCESS_KEY_ID: 'your-key',
        S3_SECRET_ACCESS_KEY: 'changeme',
      } as NodeJS.ProcessEnv),
      false
    );

    // 4. Malformed S3_ENDPOINT -> gracefully falls back to LocalStorageProvider without throwing
    const badEndpointProvider = createObjectStorageFromEnv(tmpDir, {
      S3_BUCKET: 'valid-bucket',
      S3_ACCESS_KEY_ID: 'AKIAREALKEY123456',
      S3_SECRET_ACCESS_KEY: 'realsecretvalue1234567890',
      S3_ENDPOINT: 'not-a-valid-url',
    } as NodeJS.ProcessEnv);
    assert.equal(badEndpointProvider.backendName, 'local-fs');

    // 5. Full valid S3 config -> activates S3StorageProvider
    const s3Provider = createObjectStorageFromEnv(tmpDir, {
      S3_BUCKET: 'valid-bucket',
      S3_ACCESS_KEY_ID: 'AKIAREALKEY123456',
      S3_SECRET_ACCESS_KEY: 'realsecretvalue1234567890',
      S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
      S3_REGION: 'us-east-1',
    } as NodeJS.ProcessEnv);
    assert.equal(s3Provider.backendName, 's3');
    assert.ok(s3Provider instanceof S3StorageProvider);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Zero-Budget 2: ZIP project backup preserves original media bytes bit-for-bit and detects missing assets', async () => {
  const videoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const vid = makeTestAsset('asset_v1', 'camera_cut.mp4', 'video', videoBytes);
  const aud = makeTestAsset('asset_a1', 'voiceover.wav', 'audio', audioBytes);
  const img = makeTestAsset('asset_i1', 'title_card.png', 'image', imageBytes);

  const project = createDefaultProject('Zero Budget Film');
  project.assetIds = [vid.id, aud.id, img.id, 'asset_missing_1'];
  project.clips = [
    makeClip('c_vid', vid.id, 'video', 'trk_video_1'),
    makeClip('c_aud', aud.id, 'audio', 'trk_audio_1'),
    makeClip('c_img', img.id, 'image', 'trk_overlay_1'),
    makeClip('c_miss', 'asset_missing_1', 'video', 'trk_video_1'),
  ];

  const exported = await exportProjectZipBackup(project, [vid, aud, img]);
  assert.equal(exported.bundledAssetCount, 3);
  assert.deepEqual(exported.missingAssetIds, ['asset_missing_1']);
  assert.ok(exported.filename.endsWith('_backup.zip'));

  const restored = await importProjectZipBackup(exported.blob);
  assert.equal(restored.project.id, project.id);
  assert.equal(restored.project.title, 'Zero Budget Film');
  assert.equal(restored.restoredAssets.length, 3);
  assert.deepEqual(restored.missingAssetIds, ['asset_missing_1']);
  assert.equal(restored.missingAssets[0]?.missing, true);

  const restoredVid = restored.restoredAssets.find((a) => a.id === vid.id);
  const restoredAud = restored.restoredAssets.find((a) => a.id === aud.id);
  const restoredImg = restored.restoredAssets.find((a) => a.id === img.id);

  assert.deepEqual(Array.from(new Uint8Array(await restoredVid!.blob.arrayBuffer())), Array.from(videoBytes));
  assert.deepEqual(Array.from(new Uint8Array(await restoredAud!.blob.arrayBuffer())), Array.from(audioBytes));
  assert.deepEqual(Array.from(new Uint8Array(await restoredImg!.blob.arrayBuffer())), Array.from(imageBytes));
  assert.deepEqual(restoredAud?.waveformPeaks, [0.2, 0.7, 0.4]);

  // Verify ZIP integrity checks catch corruption and reject path traversal
  const rawArchive = createZipBytes([{ path: 'hello.txt', data: new TextEncoder().encode('hello') }]);
  const parsedOk = await parseZipArchive(rawArchive);
  assert.equal(new TextDecoder().decode(parsedOk[0].data), 'hello');

  const tampered = rawArchive.slice();
  // Offset 30 is local header filename ('hello.txt', 9 bytes), so offset 39 is the first payload byte ('h')
  tampered[30 + 'hello.txt'.length] = 0x58;
  await assert.rejects(parseZipArchive(tampered), /CRC-32/i);
  assert.throws(() => createZipBytes([{ path: '../escape.txt', data: new Uint8Array([1]) }]), /Unsafe ZIP/);
});

test('Zero-Budget 3: Storage quota classification, QuotaExceededError handling, and missing asset detection work reliably', () => {
  assert.equal(classifyStorageQuota(10 * 1024 * 1024, 100 * 1024 * 1024).level, 'ok');
  const warn = classifyStorageQuota(80 * 1024 * 1024, 100 * 1024 * 1024);
  assert.equal(warn.level, 'warning');
  assert.equal(warn.percentUsed, 80);

  const crit = classifyStorageQuota(95 * 1024 * 1024, 100 * 1024 * 1024);
  assert.equal(crit.level, 'critical');
  assert.equal(crit.percentUsed, 95);

  const quotaErr = Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
  assert.equal(isStorageQuotaError(quotaErr), true);
  assert.match(formatStorageError(quotaErr), /zip project backup/i);

  const proj = createDefaultProject('Relink Test');
  proj.clips = [makeClip('c1', 'missing_clip_asset', 'video', 'trk_video_1')];
  const detected = detectMissingProjectAssets(proj, []);
  assert.deepEqual(detected.missingAssetIds, ['missing_clip_asset']);
  assert.equal(detected.missingAssets[0]?.missing, true);
});

test('Zero-Budget 4: Gemini models are strictly free-tier compatible and server starts cleanly with zero S3 or Gemini env vars', async () => {
  for (const model of Object.values(AI_MODELS)) {
    assert.equal(isFreeTierCompatibleModel(model), true, `Model ${model} must be free-tier compatible`);
  }
  assert.equal(isFreeTierCompatibleModel('gemini-4-carbon'), false);
  assert.equal(isFreeTierCompatibleModel('gemini-omni-1.2-flash'), false);

  const prevGemini = process.env.GEMINI_API_KEY;
  const s3Keys = [
    'S3_ENDPOINT',
    'S3_REGION',
    'S3_BUCKET',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_FORCE_PATH_STYLE',
    'S3_PREFIX',
  ];
  const prevS3: Record<string, string | undefined> = {};
  for (const k of s3Keys) {
    prevS3[k] = process.env[k];
    delete process.env[k];
  }
  delete process.env.GEMINI_API_KEY;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-zb-app-'));
  let server: http.Server | null = null;

  try {
    // Check free-tier quota classification wording when a key is present
    process.env.GEMINI_API_KEY = 'temporary-test-value';
    const quotaErr = classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED: free tier quota limit'));
    assert.equal(quotaErr.status, 429);
    assert.equal(quotaErr.code, 'QUOTA_EXCEEDED');
    assert.doesNotMatch(quotaErr.message, /billing tier/i);
    assert.match(quotaErr.message, /local timeline editing/i);
    delete process.env.GEMINI_API_KEY;

    // Boot Express app with zero S3 env vars and zero GEMINI_API_KEY
    const { app, cloudStore } = createClipForgeApp({ cloudBaseDir: tmpDir });
    assert.equal(cloudStore.storageBackend, 'local-fs');

    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const statusRes = await fetch(`${baseUrl}/api/ai/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      configured: boolean;
      freeTierCompatible: boolean;
      storageBackend: string;
    };
    assert.equal(statusJson.configured, false);
    assert.equal(statusJson.freeTierCompatible, true);
    assert.equal(statusJson.storageBackend, 'local-fs');

    const aiRes = await fetch(`${baseUrl}/api/ai/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Trim clip' }),
    });
    assert.equal(aiRes.status, 503);
    const aiErr = (await aiRes.json()) as { code: string; error: string };
    assert.equal(aiErr.code, 'API_KEY_MISSING');
    assert.match(aiErr.error, /offline/i);
  } finally {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
    }
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    for (const k of s3Keys) {
      if (prevS3[k] === undefined) delete process.env[k];
      else process.env[k] = prevS3[k];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
