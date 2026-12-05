/**
 * Pure audio header validation and PCM-to-WAV normalization helpers.
 * Safe in Browser, Web Worker, Node.js server, and unit test environments.
 */

export interface PcmMimeInfo {
  isPcm: boolean;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  bigEndian: boolean;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.split(',').pop() || '' : base64;
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export function parseAudioMimeType(mimeType: string): PcmMimeInfo {
  const lower = (mimeType || '').toLowerCase();
  const isPcm =
    lower.includes('audio/l16') ||
    lower.includes('audio/pcm') ||
    lower.includes('audio/raw') ||
    lower.includes('codec=pcm');

  let sampleRate = 24000;
  const rateMatch = lower.match(/(?:rate|samplerate)=(\d+)/);
  if (rateMatch) {
    const parsed = Number(rateMatch[1]);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 192000) {
      sampleRate = parsed;
    }
  }

  let channels = 1;
  const chMatch = lower.match(/(?:channels|ch)=(\d+)/);
  if (chMatch) {
    const parsed = Number(chMatch[1]);
    if (parsed === 1 || parsed === 2) channels = parsed;
  }

  let bitsPerSample = 16;
  if (lower.includes('l24') || lower.includes('bits=24')) bitsPerSample = 24;
  else if (lower.includes('l8') || lower.includes('bits=8')) bitsPerSample = 8;

  const bigEndian = lower.includes('endianness=big') || lower.includes('l16be');

  return { isPcm, sampleRate, channels, bitsPerSample, bigEndian };
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && start + i < bytes.length; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

/**
 * Validates that bytes represent a structurally valid RIFF/WAVE PCM or IEEE-float WAV file.
 */
export function isValidWavBuffer(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 44) return false;
  if (readAscii(bytes, 0, 4) !== 'RIFF') return false;
  if (readAscii(bytes, 8, 4) !== 'WAVE') return false;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let hasFmt = false;
  let hasData = false;

  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);

    if (chunkId === 'fmt ') {
      if (offset + 8 + 16 > bytes.length || chunkSize < 16) return false;
      const audioFormat = view.getUint16(offset + 8, true);
      const numChannels = view.getUint16(offset + 10, true);
      const sampleRate = view.getUint32(offset + 12, true);
      const bitsPerSample = view.getUint16(offset + 22, true);
      if ((audioFormat !== 1 && audioFormat !== 3 && audioFormat !== 65534) || numChannels < 1 || numChannels > 8) {
        return false;
      }
      if (sampleRate < 8000 || sampleRate > 384000 || bitsPerSample === 0) {
        return false;
      }
      hasFmt = true;
    } else if (chunkId === 'data') {
      if (chunkSize > 0 && offset + 8 <= bytes.length) {
        hasData = true;
      }
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (offset + 8 + paddedSize <= offset) break;
    offset += 8 + paddedSize;
  }

  return hasFmt && hasData;
}

function hasKnownNonWavContainer(bytes: Uint8Array, mimeType: string): boolean {
  if (bytes.length < 4) return false;
  const lower = (mimeType || '').toLowerCase();
  const h3 = readAscii(bytes, 0, 3);
  const h4 = readAscii(bytes, 0, 4);

  if (h3 === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) || lower.includes('mpeg') || lower.includes('mp3')) {
    return true;
  }
  if (h4 === 'OggS' || lower.includes('ogg') || lower.includes('opus')) return true;
  if (h4 === 'fLaC' || lower.includes('flac')) return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true; // webm/matroska
  if (readAscii(bytes, 4, 4) === 'ftyp' || lower.includes('mp4') || lower.includes('aac')) return true;
  return false;
}

/**
 * Wraps headerless 16-bit PCM bytes into a standard 44-byte RIFF/WAVE buffer.
 */
export function wrapPcmAsWav(
  pcmBytes: Uint8Array,
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16,
  bigEndianInput = false
): Uint8Array {
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const alignedLen = pcmBytes.length - (pcmBytes.length % (channels * bytesPerSample));
  const out = new Uint8Array(44 + alignedLen);
  const view = new DataView(out.buffer);

  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) out[off + i] = str.charCodeAt(i);
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + alignedLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, alignedLen, true);

  if (bigEndianInput && bitsPerSample === 16) {
    for (let i = 0; i < alignedLen; i += 2) {
      out[44 + i] = pcmBytes[i + 1];
      out[44 + i + 1] = pcmBytes[i];
    }
  } else {
    out.set(pcmBytes.subarray(0, alignedLen), 44);
  }

  return out;
}

export function extensionFromMimeType(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('aac') || lower.includes('mp4')) return 'm4a';
  if (lower.includes('flac')) return 'flac';
  return 'wav';
}

/**
 * Inspects returned TTS audio bytes + MIME type:
 * - Valid WAV payloads stay untouched as audio/wav.
 * - Headerless PCM (audio/l16, audio/pcm, or raw bytes without container magic) is wrapped in a valid RIFF WAV header.
 * - Compressed formats (MP3, OGG, FLAC, WebM, AAC) preserve their actual MIME type and file extension.
 */
export function normalizeTtsAudioPayload(
  bytes: Uint8Array,
  returnedMimeType = 'audio/wav'
): {
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
  wasWrappedPcm: boolean;
} {
  if (isValidWavBuffer(bytes)) {
    return {
      bytes,
      mimeType: 'audio/wav',
      extension: 'wav',
      wasWrappedPcm: false,
    };
  }

  const pcmInfo = parseAudioMimeType(returnedMimeType);
  if (pcmInfo.isPcm || !hasKnownNonWavContainer(bytes, returnedMimeType)) {
    const wrapped = wrapPcmAsWav(
      bytes,
      pcmInfo.sampleRate,
      pcmInfo.channels,
      pcmInfo.bitsPerSample,
      pcmInfo.bigEndian
    );
    return {
      bytes: wrapped,
      mimeType: 'audio/wav',
      extension: 'wav',
      wasWrappedPcm: true,
    };
  }

  const cleanMime = returnedMimeType.split(';')[0].trim() || 'audio/mpeg';
  return {
    bytes,
    mimeType: cleanMime,
    extension: extensionFromMimeType(cleanMime),
    wasWrappedPcm: false,
  };
}
