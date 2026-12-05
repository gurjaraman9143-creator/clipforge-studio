import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import { createClipForgeApp } from '../server.ts';
import { setAiClientOverrideForTesting } from '../server/aiConfig.ts';
import { createCloudStore, validatePasswordStrength } from '../server/cloudStore.ts';
import { createS3CompatibleObjectStorage } from '../server/objectStorage.ts';
import { createDefaultProject, createShapeClip, createTextClip } from '../src/state/editorReducer';
import { createDefaultColorGrading, createDefaultMask } from '../src/utils/migrations';
import { validateAICommands, executeValidatedAICommands } from '../src/ai/commandRegistry';
import { extractTemplateGray, matchTemplatePatch, trackSequenceFrames } from '../src/utils/motionTracker';
import { HybridCompositor } from '../src/engine/renderer/hybridCompositor';
import { collectActiveVideoSeeks } from '../src/utils/exporter';
import { isValidWavBuffer } from '../src/utils/wavUtils';
import type { MediaAsset, TimelineClip } from '../src/types/editor';

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function makeVideoClip(id: string, assetId: string, startTime: number, duration: number, trimStart = 0): TimelineClip {
  return {
    id,
    trackId: 'trk_video_1',
    assetId,
    type: 'video',
    name: `${id}.mp4`,
    startTime,
    duration,
    trimStart,
    sourceDuration: 30,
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
    colorGrading: createDefaultColorGrading(),
    mask: createDefaultMask(),
    blendMode: 'normal',
  };
}

async function startTestAppServer(
  tmpDir: string,
  opts: Parameters<typeof createClipForgeApp>[0] = {}
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { app } = createClipForgeApp({
    cloudBaseDir: tmpDir,
    cloudStoreOptions: {
      sessionSecret: 'clipforge_stage8_test_secret_with_at_least_32_bytes!',
      requireStableSecret: true,
      ...(opts.cloudStoreOptions ?? {}),
    },
    ...opts,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test HTTP server.');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('Stage 8 Priority 1: Production CloudStore requires >=32-char SESSION_SECRET and preserves tokens across restarts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-secret-'));
  const prevSecret = process.env.SESSION_SECRET;
  delete process.env.SESSION_SECRET;

  try {
    assert.throws(
      () => createCloudStore(tmpDir, { requireStableSecret: true }),
      /SESSION_SECRET/i
    );
    assert.throws(
      () => createCloudStore(tmpDir, { requireStableSecret: true, sessionSecret: 'too-short-secret' }),
      /32 characters/i
    );

    const stableSecret = 'stable_prod_session_secret_value_0123456789abcdef';
    const store1 = createCloudStore(tmpDir, { requireStableSecret: true, sessionSecret: stableSecret });
    const reg = await store1.registerUser({
      email: 'prod@clipforge.studio',
      password: 'ClipForgeProd9!',
      name: 'Producer',
    });

    // Simulate server restart with a brand new store instance using the same secret
    const store2 = createCloudStore(tmpDir, { requireStableSecret: true, sessionSecret: stableSecret });
    const verified = store2.verifyToken(reg.token);
    assert.equal(verified?.id, reg.user.id);
    assert.equal(verified?.email, 'prod@clipforge.studio');
  } finally {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 8 Priority 2: Asset uploads enforce real SHA-256 content & byte-length integrity', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-sha-'));
  try {
    const store = createCloudStore(tmpDir);
    const alice = await store.registerUser({
      email: 'integrity@clipforge.studio',
      password: 'StrongPassword8!',
      name: 'Alice',
    });

    const payload = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const digest = sha256Hex(payload);
    const sizedDigest = `${digest}_${payload.byteLength}`;

    // Reject forged/incorrect hash or mismatched length
    await assert.rejects(
      store.putAsset(alice.user.id, '0'.repeat(64), payload, { name: 'bad.mp4', mimeType: 'video/mp4' }),
      /SHA-256/i
    );
    await assert.rejects(
      store.putAsset(alice.user.id, `${digest}_9999`, payload, { name: 'badlen.mp4', mimeType: 'video/mp4' }),
      /SHA-256/i
    );

    // Accept exact SHA-256 + byte-length key and raw 64-hex SHA-256 key
    const ok1 = await store.putAsset(alice.user.id, sizedDigest, payload, {
      name: 'good1.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(ok1.hash, sizedDigest);
    assert.equal(ok1.deduplicated, false);

    const ok2 = await store.putAsset(alice.user.id, digest, payload, {
      name: 'good2.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(ok2.hash, digest);
    const fetched = await store.getAsset(alice.user.id, sizedDigest);
    assert.deepEqual(Array.from(fetched?.bytes ?? []), Array.from(payload));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 8 Priority 4: Password strength policy and brute-force login lockout protect user accounts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-auth-'));
  try {
    assert.throws(() => validatePasswordStrength('short1'), /8 characters/i);
    assert.throws(() => validatePasswordStrength('onlylettersonly'), /number or symbol/i);
    assert.throws(() => validatePasswordStrength('password123'), /stronger/i);
    assert.throws(() => validatePasswordStrength('alice1234', 'alice1234@example.com'), /identical/i);

    const store = createCloudStore(tmpDir, { maxFailedLogins: 3, lockoutDurationMs: 120 });
    await store.registerUser({
      email: 'lock@clipforge.studio',
      password: 'ValidUserPass9!',
      name: 'LockUser',
    });

    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        store.loginUser({ email: 'lock@clipforge.studio', password: 'WrongPassword1!' }),
        /(Invalid email or password|locked)/i
      );
    }

    // Immediate valid password is blocked by temporary lockout
    await assert.rejects(
      store.loginUser({ email: 'lock@clipforge.studio', password: 'ValidUserPass9!' }),
      /locked/i
    );

    // Wait for 1s minimum test lockout window to expire, then verify clean login resets counter
    await new Promise((r) => setTimeout(r, 1100));
    const loggedIn = await store.loginUser({
      email: 'lock@clipforge.studio',
      password: 'ValidUserPass9!',
    });
    assert.ok(loggedIn.token);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 8 Priority 5: Atomic JSON storage & async per-key locks prevent lost updates under concurrency', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-conc-'));
  try {
    const store = createCloudStore(tmpDir);

    // 8 parallel user registrations -> zero dropped users
    const users = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        store.registerUser({
          email: `concurrent_${idx}@clipforge.studio`,
          password: 'ConcurrentPass9!',
          name: `User ${idx}`,
        })
      )
    );
    assert.equal(new Set(users.map((u) => u.user.id)).size, 8);

    const proj = createDefaultProject('Concurrency Cut');
    await store.saveProject(users[0].user.id, proj, []);

    // 12 parallel review comments on the same project -> all 12 preserved
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.addComment(users[0].user.id, proj.id, {
          authorName: `Reviewer ${idx}`,
          time: idx * 0.5,
          text: `Note ${idx}`,
        })
      )
    );
    const comments = await store.listComments(users[0].user.id, proj.id);
    assert.equal(comments.length, 12);

    // Simultaneous asset uploads of identical bytes by two different users merge ownership cleanly
    const sharedBytes = new Uint8Array([4, 8, 15, 16, 23, 42]);
    const sharedHash = `${sha256Hex(sharedBytes)}_${sharedBytes.byteLength}`;
    await Promise.all([
      store.putAsset(users[0].user.id, sharedHash, sharedBytes, { name: 's1.bin', mimeType: 'application/octet-stream' }),
      store.putAsset(users[1].user.id, sharedHash, sharedBytes, { name: 's2.bin', mimeType: 'application/octet-stream' }),
    ]);
    assert.ok(await store.getAsset(users[0].user.id, sharedHash));
    assert.ok(await store.getAsset(users[1].user.id, sharedHash));
    assert.equal(await store.getAsset(users[2].user.id, sharedHash), null);

    // Confirm zero leftover .tmp files anywhere inside tmpDir
    const walk = async (dir: string): Promise<string[]> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const found: string[] = [];
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) found.push(...(await walk(p)));
        else if (e.name.endsWith('.tmp')) found.push(p);
      }
      return found;
    };
    const tmpLeftovers = await walk(tmpDir);
    assert.equal(tmpLeftovers.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 8 Priority 6: S3-compatible ObjectStorageAdapter signs SigV4 requests and powers CloudStore', async () => {
  const bucketStore = new Map<string, { body: Uint8Array; contentType: string }>();
  const signedAuthHeaders: string[] = [];

  const mockS3Server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    const shaHdr = String(req.headers['x-amz-content-sha256'] || '');
    if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=') || !shaHdr) {
      res.statusCode = 403;
      res.end('Missing SigV4 auth');
      return;
    }
    signedAuthHeaders.push(`${req.method}:${auth}`);

    const key = (req.url || '/').replace(/^\/+/, '');
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        bucketStore.set(key, {
          body: new Uint8Array(Buffer.concat(chunks)),
          contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        });
        res.statusCode = 200;
        res.end();
      });
      return;
    }
    const item = bucketStore.get(key);
    if (!item) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      res.statusCode = 200;
      res.setHeader('Content-Length', String(item.body.byteLength));
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.statusCode = 200;
      res.setHeader('Content-Type', item.contentType);
      res.end(Buffer.from(item.body));
      return;
    }
    if (req.method === 'DELETE') {
      bucketStore.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => mockS3Server.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockS3Server.address() as { port: number };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-s3-'));

  try {
    const s3 = createS3CompatibleObjectStorage({
      endpoint: `http://127.0.0.1:${addr.port}`,
      region: 'us-east-1',
      bucket: 'clipforge-assets',
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SECRET_TEST_KEY_123456',
      forcePathStyle: true,
      prefix: 'stage8',
    });

    const store = createCloudStore(tmpDir, { objectStorage: s3 });
    assert.equal(store.storageBackend, 's3');

    const user = await store.registerUser({
      email: 's3user@clipforge.studio',
      password: 'S3StoragePass9!',
      name: 'S3 User',
    });

    const mediaBytes = new Uint8Array([99, 88, 77, 66, 55, 44, 33]);
    const digest = `${sha256Hex(mediaBytes)}_${mediaBytes.byteLength}`;
    await store.putAsset(user.user.id, digest, mediaBytes, {
      name: 'shot.mp4',
      mimeType: 'video/mp4',
    });

    const headMeta = await s3.headObject(`assets/${digest}.bin`);
    assert.equal(headMeta?.size, mediaBytes.byteLength);
    const loaded = await store.getAsset(user.user.id, digest);
    assert.deepEqual(Array.from(loaded?.bytes ?? []), Array.from(mediaBytes));
    assert.ok(signedAuthHeaders.some((h) => h.startsWith('PUT:AWS4-HMAC-SHA256')));
    assert.ok(signedAuthHeaders.some((h) => h.startsWith('GET:AWS4-HMAC-SHA256')));

    await s3.deleteObject(`assets/${digest}.bin`);
    assert.equal(await s3.headObject(`assets/${digest}.bin`), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => mockS3Server.close(() => resolve()));
  }
});

test('Stage 8 Priorities 3, 7 & 11: Full HTTP integration tests for Auth, Rate Limiting, Uploads, Project Restore, Share Revocation/Expiry & AI Workflows', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-s8-http-'));
  const fakePcm = new Uint8Array(4800); // 100ms 16-bit PCM sample
  for (let i = 0; i < fakePcm.length; i += 2) {
    fakePcm[i] = 0;
    fakePcm[i + 1] = 16;
  }

  const fakeGenAi = {
    models: {
      generateContent: async (args: { model: string; config?: { responseModalities?: string[] } }) => {
        if (args.config?.responseModalities?.includes('AUDIO')) {
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/L16;rate=24000',
                        data: Buffer.from(fakePcm).toString('base64'),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        if (args.model.includes('transcribe')) {
          return {
            text: JSON.stringify({
              detectedLanguage: 'hinglish',
              cues: [
                {
                  startTime: 0.1,
                  endTime: 1.8,
                  text: 'Aaj hum edit fast banayenge',
                  language: 'hinglish',
                  words: [
                    { word: 'Aaj', startTime: 0.1, endTime: 0.4 },
                    { word: 'hum', startTime: 0.45, endTime: 0.7 },
                  ],
                },
              ],
            }),
          };
        }
        // Distinguish assistant vs auto-reframe vs object-detect heuristically via schema or prompt
        const contentsStr = JSON.stringify(args);
        if (contentsStr.includes('Auto Reframe') || contentsStr.includes('reframe for')) {
          return {
            text: JSON.stringify({
              subjectSummary: 'Centered speaker',
              focalPoints: [{ time: 0, normX: 0.35, normY: 0.45, zoomScale: 1.15 }],
            }),
          };
        }
        if (contentsStr.includes('Locate the visual object')) {
          return {
            text: JSON.stringify({
              found: true,
              label: 'red mug',
              cx: 0.42,
              cy: 0.61,
              width: 0.14,
              height: 0.18,
              confidenceNote: 'Clear foreground match',
            }),
          };
        }
        return {
          text: JSON.stringify({
            reply: 'Applied warm grade and lower-third title.',
            planSummary: 'Color + Title',
            commands: [
              { action: 'update_clip_color', clipId: 'clip_v1', lutPreset: 'kodak-warm', vignette: 18 },
              { action: 'add_text_clip', startTime: 0.2, duration: 2.5, text: 'Stage 8 Verified', style: 'lower-third' },
            ],
          }),
        };
      },
    },
  } as unknown as GoogleGenAI;

  setAiClientOverrideForTesting(fakeGenAi);
  const srv = await startTestAppServer(tmpDir, {
    authRateLimitMax: 4,
    aiRateLimitMax: 5,
    shareCommentRateLimitMax: 3,
    rateLimitWindowMs: 60_000,
  });

  try {
    // 1. Register + Me + Wrong Auth Guard
    const unauthRes = await fetch(`${srv.baseUrl}/api/cloud/projects`);
    assert.equal(unauthRes.status, 401);

    const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'editor@clipforge.studio', password: 'EditorPass9!', name: 'Editor' }),
    });
    assert.equal(regRes.status, 201);
    const regJson = (await regRes.json()) as { token: string; user: { id: string } };
    assert.ok(regJson.token);

    const meRes = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    assert.equal(meRes.status, 200);

    // 2. Upload Asset with SHA-256 verification + Save Project + Cross-session Restore
    const bytes = new Uint8Array([1, 3, 5, 7, 9, 11, 13, 15]);
    const hash = `${sha256Hex(bytes)}_${bytes.byteLength}`;
    const badPut = await fetch(`${srv.baseUrl}/api/cloud/assets/${encodeURIComponent('a'.repeat(64))}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${regJson.token}`,
        'Content-Type': 'application/octet-stream',
      },
      body: bytes,
    });
    assert.equal(badPut.status, 400);

    const goodPut = await fetch(`${srv.baseUrl}/api/cloud/assets/${encodeURIComponent(hash)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${regJson.token}`,
        'Content-Type': 'application/octet-stream',
        'X-Asset-Name': 'take1.mp4',
        'X-Asset-Mime': 'video/mp4',
      },
      body: bytes,
    });
    assert.equal(goodPut.status, 200);

    const project = createDefaultProject('Cloud Restore Cut');
    const clip = makeVideoClip('clip_v1', 'asset_take1', 0, 5);
    project.clips.push(clip);
    const assetEntry: MediaAsset = {
      id: 'asset_take1',
      name: 'take1.mp4',
      type: 'video',
      mimeType: 'video/mp4',
      size: bytes.byteLength,
      duration: 5,
      width: 1280,
      height: 720,
      blob: new Blob([bytes], { type: 'video/mp4' }),
      objectUrl: 'blob:local',
      hash,
      createdAt: Date.now(),
    };

    const saveRes = await fetch(`${srv.baseUrl}/api/cloud/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        project,
        assetManifest: [
          {
            assetId: assetEntry.id,
            hash,
            name: assetEntry.name,
            type: assetEntry.type,
            mimeType: assetEntry.mimeType,
            size: assetEntry.size,
            duration: assetEntry.duration,
            width: assetEntry.width,
            height: assetEntry.height,
          },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);

    const restoreRes = await fetch(`${srv.baseUrl}/api/cloud/projects/${project.id}`, {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    assert.equal(restoreRes.status, 200);
    const restored = (await restoreRes.json()) as {
      project: { title: string; clips: TimelineClip[] };
      assetManifest: Array<{ hash: string }>;
    };
    assert.equal(restored.project.title, 'Cloud Restore Cut');
    assert.equal(restored.assetManifest[0].hash, hash);

    const dlRes = await fetch(`${srv.baseUrl}/api/cloud/assets/${encodeURIComponent(hash)}`, {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Array.from(new Uint8Array(await dlRes.arrayBuffer())), Array.from(bytes));

    // 3. Share Links: Expiration + Listing + Revocation
    const shortShareRes = await fetch(`${srv.baseUrl}/api/cloud/projects/${project.id}/share`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresInHours: 1, label: 'Quick Review' }),
    });
    assert.equal(shortShareRes.status, 201);
    const shortShare = (await shortShareRes.json()) as { shareToken: string; expiresAt: number | null };
    assert.ok(shortShare.expiresAt && shortShare.expiresAt > Date.now());
    // Fast-forward stored expiration timestamp in share record to simulate elapsed deadline
    const shareRecordPath = path.join(tmpDir, 'shares', `${shortShare.shareToken}.json`);
    const shareRecord = JSON.parse(await fs.readFile(shareRecordPath, 'utf8')) as { expiresAt: number | null };
    shareRecord.expiresAt = Date.now() - 1000;
    await fs.writeFile(shareRecordPath, JSON.stringify(shareRecord, null, 2));
    const expiredReview = await fetch(`${srv.baseUrl}/api/cloud/share/${shortShare.shareToken}`);
    assert.equal(expiredReview.status, 404);

    const activeShareRes = await fetch(`${srv.baseUrl}/api/cloud/projects/${project.id}/share`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regJson.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresInHours: 24, label: 'Client Pass' }),
    });
    const activeShare = (await activeShareRes.json()) as { shareToken: string };
    const listSharesRes = await fetch(`${srv.baseUrl}/api/cloud/projects/${project.id}/shares`, {
      headers: { Authorization: `Bearer ${regJson.token}` },
    });
    const sharesList = (await listSharesRes.json()) as { shares: Array<{ token: string; active: boolean }> };
    assert.ok(sharesList.shares.some((s) => s.token === activeShare.shareToken && s.active));

    const revokeRes = await fetch(
      `${srv.baseUrl}/api/cloud/projects/${project.id}/shares/${activeShare.shareToken}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${regJson.token}` },
      }
    );
    assert.equal(revokeRes.status, 200);
    const revokedGet = await fetch(`${srv.baseUrl}/api/cloud/share/${activeShare.shareToken}`);
    assert.equal(revokedGet.status, 404);
    const revokedComment = await fetch(`${srv.baseUrl}/api/cloud/share/${activeShare.shareToken}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authorName: 'Late Guest', time: 1, text: 'After revoke' }),
    });
    assert.equal(revokedComment.status, 410);

    // 4. AI Workflows + Command Registry Execution + TTS PCM->WAV Normalization
    const statusRes = await fetch(`${srv.baseUrl}/api/ai/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { configured: boolean };
    assert.equal(statusJson.configured, true);

    const assistRes = await fetch(`${srv.baseUrl}/api/ai/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Grade warm and add lower-third', projectContext: { clips: [{ id: 'clip_v1' }] } }),
    });
    assert.equal(assistRes.status, 200);
    const assistJson = (await assistRes.json()) as { commands: unknown[] };
    const validation = validateAICommands(assistJson.commands, project, [assetEntry]);
    assert.equal(validation.validCommands.length, 2);
    const { nextProject } = executeValidatedAICommands(project, [assetEntry], validation.validCommands);
    assert.equal(nextProject.clips.find((c) => c.id === 'clip_v1')?.colorGrading?.lutPreset, 'kodak-warm');
    assert.ok(nextProject.clips.some((c) => c.type === 'text' && c.textStyle?.content === 'Stage 8 Verified'));

    const transRes = await fetch(`${srv.baseUrl}/api/ai/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioBase64: Buffer.from(fakePcm).toString('base64'),
        mimeType: 'audio/wav',
        language: 'hinglish',
      }),
    });
    assert.equal(transRes.status, 200);
    const transJson = (await transRes.json()) as { detectedLanguage: string; cues: Array<{ text: string }> };
    assert.equal(transJson.detectedLanguage, 'hinglish');
    assert.equal(transJson.cues[0].text, 'Aaj hum edit fast banayenge');

    const reframeRes = await fetch(`${srv.baseUrl}/api/ai/auto-reframe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAspect: '9:16', frames: [{ time: 0, jpegBase64: 'A'.repeat(40) }] }),
    });
    assert.equal(reframeRes.status, 200);
    const reframeJson = (await reframeRes.json()) as { focalPoints: Array<{ normX: number }> };
    assert.equal(reframeJson.focalPoints[0].normX, 0.35);

    const objRes = await fetch(`${srv.baseUrl}/api/ai/object-detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'red mug', frame: { time: 0, jpegBase64: 'A'.repeat(40) } }),
    });
    assert.equal(objRes.status, 200);
    const objJson = (await objRes.json()) as { found: boolean; label: string };
    assert.equal(objJson.found, true);
    assert.equal(objJson.label, 'red mug');

    const ttsRes = await fetch(`${srv.baseUrl}/api/ai/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Welcome to ClipForge Studio', voiceName: 'Kore' }),
    });
    assert.equal(ttsRes.status, 200);
    const ttsJson = (await ttsRes.json()) as { audioBase64: string; mimeType: string; wasWrappedPcm: boolean };
    assert.equal(ttsJson.mimeType, 'audio/wav');
    assert.equal(ttsJson.wasWrappedPcm, true);
    const wavBytes = new Uint8Array(Buffer.from(ttsJson.audioBase64, 'base64'));
    assert.equal(isValidWavBuffer(wavBytes), true);

    // 5. Rate Limiting on AI and Auth endpoints (aiRateLimitMax = 5, already ran 5 AI requests above)
    const aiRateLimited = await fetch(`${srv.baseUrl}/api/ai/assistant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Over limit' }),
    });
    assert.equal(aiRateLimited.status, 429);
    assert.ok(aiRateLimited.headers.get('retry-after'));
    const aiErrBody = (await aiRateLimited.json()) as { code: string };
    assert.equal(aiErrBody.code, 'RATE_LIMITED');

    // Hit /api/auth/login past authRateLimitMax=4
    for (let i = 0; i < 4; i++) {
      await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@clipforge.studio', password: 'SomePassword9!' }),
      });
    }
    const authLimited = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@clipforge.studio', password: 'SomePassword9!' }),
    });
    assert.equal(authLimited.status, 429);
    assert.ok(authLimited.headers.get('x-ratelimit-remaining') === '0');
  } finally {
    setAiClientOverrideForTesting(null);
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 8 Priority 8: Motion tracker handles strong lighting/contrast shifts and re-acquires after full occlusion', () => {
  const w = 112;
  const h = 72;

  const renderTexturedTargetFrame = (
    cx: number,
    cy: number,
    gain = 1,
    bias = 0,
    occluderRect?: { x0: number; x1: number; y0: number; y1: number; val: number }
  ): Uint8ClampedArray => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        let base = 35 + ((x * 3 + y * 5) % 15);
        const dx = x - cx;
        const dy = y - cy;
        if (Math.abs(dx) <= 6 && Math.abs(dy) <= 6) {
          // Asymmetric multi-tone target so ZNCC locks sharply
          base = dx < 0 ? 200 : dy < 0 ? 120 : 230;
          if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2) base = 40;
        }
        let shifted = Math.max(0, Math.min(255, Math.round(base * gain + bias)));
        if (occluderRect && x >= occluderRect.x0 && x <= occluderRect.x1 && y >= occluderRect.y0 && y <= occluderRect.y1) {
          shifted = occluderRect.val;
        }
        buf[idx] = shifted;
        buf[idx + 1] = shifted;
        buf[idx + 2] = shifted;
        buf[idx + 3] = 255;
      }
    }
    return buf;
  };

  // Lighting shift test (+50 brightness, 1.35x contrast, target shifted +8px X, +4px Y)
  const f0 = renderTexturedTargetFrame(30, 28, 1, 0);
  const fLit = renderTexturedTargetFrame(38, 32, 1.35, 50);
  const tpl = extractTemplateGray(f0, w, 30 - 7, 28 - 7, 14, 14);
  const litMatch = matchTemplatePatch(tpl, 14, 14, fLit, w, h, 30, 28, 18);
  assert.ok(Math.abs(litMatch.cxPx - 38) <= 1, `Expected lit cx ~38, got ${litMatch.cxPx}`);
  assert.ok(Math.abs(litMatch.cyPx - 32) <= 1, `Expected lit cy ~32, got ${litMatch.cyPx}`);
  assert.ok(litMatch.confidence > 0.85, `Expected ZNCC confidence >0.85 under lighting change, got ${litMatch.confidence}`);

  // Multi-frame occlusion test: target moves +6px/frame rightward, occluded by wide foreground panel on frames 2 & 3, re-appears on frame 4 at x=54
  const occluder = { x0: 10, x1: 96, y0: 8, y1: 60, val: 95 };
  const seqFrames = [
    renderTexturedTargetFrame(30, 30, 1, 0),
    renderTexturedTargetFrame(36, 30, 1.15, 15),
    renderTexturedTargetFrame(42, 30, 1, 0, occluder),
    renderTexturedTargetFrame(48, 30, 1, 0, occluder),
    renderTexturedTargetFrame(54, 30, 0.85, 35),
  ];
  const { samples, occlusionCount } = trackSequenceFrames(
    seqFrames,
    w,
    h,
    { cx: 30 / w, cy: 30 / h, w: 14 / w, h: 14 / h },
    [0, 0.25, 0.5, 0.75, 1.0]
  );

  assert.equal(occlusionCount, 2);
  assert.equal(samples[2].occluded, true);
  assert.equal(samples[3].occluded, true);
  assert.equal(samples[4].occluded, false);
  const finalCxPx = samples[4].cx * w;
  assert.ok(Math.abs(finalCxPx - 54) <= 2, `Expected re-acquired cx ~54, got ${finalCxPx}`);
  assert.ok(samples[4].confidence > 0.8);
});

test('Stage 8 Priorities 9 & 10: HybridCompositor GPU integration (WebGPU, WebGL2, Canvas2D) & Preview/Export parity', async () => {
  const g = globalThis as Record<string, unknown>;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDoc = g.document;
  const origCanvasClass = g.HTMLCanvasElement;
  const origVideoClass = g.HTMLVideoElement;
  const origImgClass = g.HTMLImageElement;

  class MockVideoElement {
    videoWidth = 1280;
    videoHeight = 720;
    duration = 30;
    currentTime = 0;
  }
  class MockImageElement {
    naturalWidth = 1280;
    naturalHeight = 720;
  }

  const canvas2dLog: Array<{ op: string; args?: unknown[] }> = [];
  const webgpuLog: {
    renderPasses: number;
    drawCalls: number;
    lut3dUploads: number[][];
    writtenBuffers: Float32Array[];
  } = { renderPasses: 0, drawCalls: 0, lut3dUploads: [], writtenBuffers: [] };
  const webgl2Log: {
    tex3dSizes: number[][];
    fboBinds: number;
    drawStripCalls: number;
    flashUniforms: number[];
    blendModeUniforms: number[];
  } = { tex3dSizes: [], fboBinds: 0, drawStripCalls: 0, flashUniforms: [], blendModeUniforms: [] };

  const make2dCtx = () => {
    let globalCompositeOperation = 'source-over';
    let fillStyle = '#000000';
    return {
      filter: 'none',
      globalAlpha: 1,
      font: '600 40px Inter, sans-serif',
      textBaseline: 'middle',
      textAlign: 'center',
      shadowColor: 'transparent',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      strokeStyle: '#ffffff',
      lineWidth: 2,
      lineCap: 'round',
      lineJoin: 'round',
      get globalCompositeOperation() {
        return globalCompositeOperation;
      },
      set globalCompositeOperation(v: string) {
        globalCompositeOperation = v;
        canvas2dLog.push({ op: 'composite', args: [v] });
      },
      get fillStyle() {
        return fillStyle;
      },
      set fillStyle(v: string) {
        fillStyle = v;
      },
      save() {},
      restore() {},
      clearRect() {},
      fillRect(x: number, y: number, w: number, h: number) {
        canvas2dLog.push({ op: 'fillRect', args: [globalCompositeOperation, fillStyle, x, y, w, h] });
      },
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {},
      rect() {},
      roundRect() {},
      arc() {},
      ellipse() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      clip() {},
      fill() {},
      stroke() {},
      fillText() {},
      measureText(txt: string) {
        return { width: txt.length * 14 };
      },
      drawImage() {
        canvas2dLog.push({ op: 'drawImage' });
      },
      getImageData(_x: number, _y: number, w: number, h: number) {
        return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
      },
      putImageData() {},
    };
  };

  const makeMockWebGL2 = () => {
    let uniformSeq = 0;
    const locMap = new Map<object, string>();
    return {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TEXTURE_2D: 0x0de1,
      TEXTURE_3D: 0x806f,
      TEXTURE0: 0x84c0,
      TEXTURE1: 0x84c1,
      TEXTURE2: 0x84c2,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_WRAP_R: 0x8072,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      RGBA8: 0x8058,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      FRAMEBUFFER: 0x8d40,
      COLOR_ATTACHMENT0: 0x8ce0,
      FRAMEBUFFER_COMPLETE: 0x8cd5,
      BLEND: 0x0be2,
      COLOR_BUFFER_BIT: 0x4000,
      TRIANGLE_STRIP: 0x0005,
      UNMASKED_RENDERER_WEBGL: 0x9246,
      getExtension() {
        return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      },
      getParameter() {
        return 'Mock WebGL2 GPU';
      },
      createShader() {
        return {};
      },
      shaderSource() {},
      compileShader() {},
      getShaderParameter() {
        return true;
      },
      deleteShader() {},
      createProgram() {
        return { id: ++uniformSeq };
      },
      attachShader() {},
      linkProgram() {},
      getProgramParameter() {
        return true;
      },
      deleteProgram() {},
      getUniformLocation(_prog: unknown, name: string) {
        const tok = { name };
        locMap.set(tok, name);
        return tok;
      },
      getAttribLocation() {
        return 0;
      },
      createVertexArray() {
        return {};
      },
      bindVertexArray() {},
      deleteVertexArray() {},
      createBuffer() {
        return {};
      },
      bindBuffer() {},
      bufferData() {},
      deleteBuffer() {},
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      createTexture() {
        return {};
      },
      bindTexture() {},
      deleteTexture() {},
      texParameteri() {},
      texImage2D() {},
      texImage3D(_target: number, _level: number, _intFmt: number, w: number, h: number, d: number) {
        webgl2Log.tex3dSizes.push([w, h, d]);
      },
      createFramebuffer() {
        return {};
      },
      deleteFramebuffer() {},
      bindFramebuffer() {
        webgl2Log.fboBinds += 1;
      },
      framebufferTexture2D() {},
      checkFramebufferStatus() {
        return 0x8cd5;
      },
      activeTexture() {},
      useProgram() {},
      viewport() {},
      disable() {},
      clearColor() {},
      clear() {},
      uniform1i(loc: object | null, val: number) {
        const name = loc ? locMap.get(loc) : undefined;
        if (name === 'u_blendMode') webgl2Log.blendModeUniforms.push(val);
      },
      uniform1f(loc: object | null, val: number) {
        const name = loc ? locMap.get(loc) : undefined;
        if (name === 'u_flashWhite') webgl2Log.flashUniforms.push(val);
      },
      uniform2f() {},
      uniform4f() {},
      drawArrays() {
        webgl2Log.drawStripCalls += 1;
      },
    };
  };

  class MockCanvasElement {
    width = 300;
    height = 150;
    addEventListener() {}
    getContext(kind: string) {
      if (kind === '2d') return make2dCtx();
      if (kind === 'webgl2') return makeMockWebGL2();
      if (kind === 'webgpu') {
        return {
          configure() {},
          getCurrentTexture: () => ({ createView: () => ({}) }),
        };
      }
      return null;
    }
  }

  g.HTMLCanvasElement = MockCanvasElement;
  g.HTMLVideoElement = MockVideoElement;
  g.HTMLImageElement = MockImageElement;
  g.document = {
    createElement: (tag: string) => {
      if (tag === 'canvas') return new MockCanvasElement();
      if (tag === 'video') return new MockVideoElement();
      if (tag === 'img') return new MockImageElement();
      return {};
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          info: { vendor: 'ClipForge', architecture: 'MockWebGPU' },
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            createShaderModule: () => ({}),
            createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
            createSampler: () => ({}),
            createTexture: () => ({ createView: () => ({}), destroy() {} }),
            createBuffer: () => ({ destroy() {} }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginRenderPass: () => {
                webgpuLog.renderPasses += 1;
                return {
                  setPipeline() {},
                  setBindGroup() {},
                  draw() {
                    webgpuLog.drawCalls += 1;
                  },
                  end() {},
                };
              },
              finish: () => ({}),
            }),
            queue: {
              writeTexture: (_dst: unknown, _data: unknown, _layout: unknown, size: number[]) => {
                if (size[2] && size[2] > 1) webgpuLog.lut3dUploads.push(size);
              },
              writeBuffer: (_buf: unknown, _offset: number, data: Float32Array) => {
                webgpuLog.writtenBuffers.push(new Float32Array(data));
              },
              copyExternalImageToTexture() {},
              submit() {},
            },
            destroy() {},
          }),
        }),
      },
    },
  });

  try {
    const compositor = new HybridCompositor();
    const caps = await compositor.initCapabilities();
    assert.equal(caps.webgpu, true);
    assert.equal(caps.webgl2, true);

    const project = createDefaultProject('Parity & GPU Test');
    const clip = makeVideoClip('vid_main', 'asset_shared', 0, 5, 1.5);
    clip.transition = { inType: 'none', inDuration: 0.4, outType: 'flash-cut', outDuration: 0.5 };
    clip.blendMode = 'screen';
    clip.mask = { shape: 'ellipse', x: 5, y: -5, width: 80, height: 80, feather: 20, inverted: false, applyTo: 'grade-only' };
    clip.colorGrading = {
      ...createDefaultColorGrading(),
      lutPreset: 'custom',
      customLutName: 'Test2x2x2',
      customLutSize: 2,
      customLutData: new Array<number>(2 * 2 * 2 * 3).fill(0.5),
    };
    const shapeOverlay = createShapeClip('trk_overlay_1', 0, 'circle', '#3B82F6');
    shapeOverlay.id = 'shape_1';
    shapeOverlay.duration = 6;
    shapeOverlay.mask = { shape: 'rect', x: 0, y: 0, width: 70, height: 70, feather: 10, inverted: false, applyTo: 'clip' };
    const textOverlay = createTextClip('trk_text_1', 0, project.canvas, 'heading', 'GPU Parity');
    textOverlay.id = 'text_1';
    textOverlay.duration = 6;

    project.clips.push(clip, shapeOverlay, textOverlay);

    const videoEl1 = new MockVideoElement() as unknown as HTMLVideoElement;
    const videoEl2 = new MockVideoElement() as unknown as HTMLVideoElement;
    const splitOverlayClip = makeVideoClip('vid_pip', 'asset_shared', 0, 5, 8.0);
    const projectWithSplit = { ...project, clips: [...project.clips, splitOverlayClip] };

    const mediaMap = new Map<string, HTMLVideoElement | HTMLImageElement>([
      ['vid_main', videoEl1],
      ['vid_pip', videoEl2],
    ]);

    // Priority 10: Independent per-clip video seeking when two clips share the same assetId
    const seeks = collectActiveVideoSeeks(projectWithSplit, 4.75, mediaMap);
    assert.equal(seeks.length, 2);
    assert.notEqual(seeks[0].videoEl, seeks[1].videoEl);
    assert.equal(seeks[0].clipId, 'vid_main');
    assert.equal(seeks[1].clipId, 'vid_pip');
    assert.ok(Math.abs(seeks[0].sourceTime - (1.5 + 4.75)) < 1e-4);
    assert.ok(Math.abs(seeks[1].sourceTime - (8.0 + 4.75)) < 1e-4);

    // Priority 10: Preview (800x450) vs Export (1920x1080) layer geometry parity
    const evalTime = 4.75; // Inside flash-cut out transition (duration 5, outDuration 0.5 -> flashWhite > 0)
    const previewLayers = compositor.computeRenderLayers(project, evalTime, mediaMap, 800, 450, 'auto');
    const exportLayers = compositor.computeRenderLayers(project, evalTime, mediaMap, 1920, 1080, 'auto');
    assert.equal(previewLayers.length, 3);
    assert.equal(exportLayers.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(previewLayers[i].cx / 800 - exportLayers[i].cx / 1920) < 1e-4);
      assert.ok(Math.abs(previewLayers[i].cy / 450 - exportLayers[i].cy / 1080) < 1e-4);
      assert.equal(previewLayers[i].flashWhite, exportLayers[i].flashWhite);
      assert.equal(previewLayers[i].blendMode, exportLayers[i].blendMode);
      assert.equal(previewLayers[i].maskApplyTo, exportLayers[i].maskApplyTo);
    }
    assert.ok((previewLayers[0].flashWhite ?? 0) > 0.1, 'flash-cut transition must yield positive flashWhite');

    // Priority 9: WebGPU multi-layer compositor path
    const outCanvas = new MockCanvasElement() as unknown as HTMLCanvasElement;
    const outCtx = outCanvas.getContext('2d') as unknown as CanvasRenderingContext2D;
    compositor.renderFrame(outCtx, project, evalTime, mediaMap, 1280, 720, 'webgpu');
    assert.equal(compositor.getLastBackendUsed(), 'webgpu');
    assert.ok(webgpuLog.drawCalls >= 7); // 3 layers * (layer + blend) + 1 blit
    assert.ok(webgpuLog.lut3dUploads.some((sz) => sz[0] === 2 && sz[1] === 2 && sz[2] === 2));
    assert.ok(webgpuLog.writtenBuffers.some((b) => b.length === 4 && b[1] === 2)); // blendMode 'screen' == 2

    // Priority 9: WebGL2 multi-layer compositor path
    compositor.renderFrame(outCtx, project, evalTime, mediaMap, 1280, 720, 'webgl2');
    assert.equal(compositor.getLastBackendUsed(), 'webgl2');
    assert.ok(webgl2Log.drawStripCalls >= 7);
    assert.ok(webgl2Log.tex3dSizes.some((sz) => sz[0] === 2 && sz[1] === 2 && sz[2] === 2));
    assert.ok(webgl2Log.flashUniforms.some((fw) => fw > 0.1));
    assert.ok(webgl2Log.blendModeUniforms.includes(2));

    // Priority 10: Canvas2D fallback also executes flash-cut white overlay
    canvas2dLog.length = 0;
    compositor.renderFrame(outCtx, project, evalTime, mediaMap, 1280, 720, 'canvas2d');
    assert.equal(compositor.getLastBackendUsed(), 'canvas2d');
    assert.ok(
      canvas2dLog.some(
        (entry) =>
          entry.op === 'fillRect' &&
          entry.args?.[0] === 'source-atop' &&
          typeof entry.args?.[1] === 'string' &&
          entry.args[1].startsWith('rgba(255, 255, 255,')
      ),
      'Canvas2D fallback must render flash-cut white overlay with source-atop isolation'
    );

    compositor.dispose();
  } finally {
    if (origNavDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavDesc);
    }
    g.document = origDoc;
    g.HTMLCanvasElement = origCanvasClass;
    g.HTMLVideoElement = origVideoClass;
    g.HTMLImageElement = origImgClass;
  }
});
