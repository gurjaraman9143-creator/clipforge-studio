import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject } from '../src/state/editorReducer';
import { buildSaveCloudProjectBody } from '../src/utils/cloudSync';
import {
  isValidWavBuffer,
  normalizeTtsAudioPayload,
  parseAudioMimeType,
  wrapPcmAsWav,
} from '../src/utils/wavUtils';
import { AI_MODELS, classifyGeminiError, safeParseAiJson } from '../server/aiConfig';

test('Cloud Sync request contract wraps ProjectData under { project } consistently', () => {
  const project = createDefaultProject('Contract Regression');
  const body = buildSaveCloudProjectBody(project);
  assert.ok(body && typeof body === 'object' && 'project' in body);
  assert.equal(body.project.id, project.id);
  assert.equal(body.project.title, 'Contract Regression');
  assert.ok(Array.isArray(body.project.tracks));
  assert.ok(Array.isArray(body.project.clips));
});

test('WAV validator and PCM-to-WAV converter normalize headerless L16 PCM and respect native MIME types', () => {
  const rawPcm = new Uint8Array(4800); // 2400 samples @ 16-bit mono
  assert.equal(isValidWavBuffer(rawPcm), false);

  const info = parseAudioMimeType('audio/L16;codec=pcm;rate=24000');
  assert.equal(info.isPcm, true);
  assert.equal(info.sampleRate, 24000);
  assert.equal(info.channels, 1);

  const normalizedPcm = normalizeTtsAudioPayload(rawPcm, 'audio/L16;rate=24000');
  assert.equal(normalizedPcm.mimeType, 'audio/wav');
  assert.equal(normalizedPcm.extension, 'wav');
  assert.equal(normalizedPcm.wasWrappedPcm, true);
  assert.equal(normalizedPcm.bytes.length, 44 + rawPcm.length);
  assert.equal(isValidWavBuffer(normalizedPcm.bytes), true);

  // Already-valid WAV must NOT be double-wrapped
  const preValidWav = wrapPcmAsWav(rawPcm, 24000, 1, 16);
  const renormalized = normalizeTtsAudioPayload(preValidWav, 'audio/wav');
  assert.equal(renormalized.wasWrappedPcm, false);
  assert.equal(renormalized.bytes.length, preValidWav.length);

  // Compressed MP3 bytes preserve audio/mpeg MIME type & .mp3 extension
  const mp3Stub = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x10, 0x20]);
  const normalizedMp3 = normalizeTtsAudioPayload(mp3Stub, 'audio/mpeg');
  assert.equal(normalizedMp3.mimeType, 'audio/mpeg');
  assert.equal(normalizedMp3.extension, 'mp3');
  assert.equal(normalizedMp3.wasWrappedPcm, false);
});

test('AI model config, error classification, and safeParseAiJson handle malformed outputs safely', () => {
  assert.equal(AI_MODELS.assistant, 'gemini-4-hydrogen');
  assert.equal(AI_MODELS.transcribe, 'gemini-3.5-transcribe');
  assert.equal(AI_MODELS.ttsFast, 'gemini-3.8-flash-lite-tts');
  assert.equal(AI_MODELS.ttsStudio, 'gemini-3.8-flash-tts');

  assert.deepEqual(
    safeParseAiJson<{ reply: string }>('```json\n{"reply":"hello"}\n```'),
    { reply: 'hello' }
  );
  assert.equal(safeParseAiJson('not json at all'), null);
  assert.equal(safeParseAiJson(''), null);

  const quotaErr = classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED quota exceeded'));
  assert.equal(quotaErr.status, 429);
  assert.equal(quotaErr.retryable, true);
});
