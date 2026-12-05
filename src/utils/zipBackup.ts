import type { MediaAsset, MediaType, ProjectData } from '../types/editor';
import { migrateProject } from './migrations';
import { detectMissingProjectAssets } from './storage';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array, initial = 0): number {
  let crc = (initial ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function computeBlobCrc32AndSize(data: Uint8Array | Blob): Promise<{ crc32: number; size: number }> {
  if (data instanceof Uint8Array) {
    return { crc32: computeCrc32(data), size: data.byteLength };
  }
  if (typeof data.stream === 'function') {
    const reader = data.stream().getReader();
    let crc = 0;
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        crc = computeCrc32(value, crc);
        size += value.byteLength;
      }
    }
    return { crc32: crc >>> 0, size };
  }
  const buf = new Uint8Array(await data.arrayBuffer());
  return { crc32: computeCrc32(buf), size: buf.byteLength };
}

function sanitizeZipEntryPath(rawPath: string): string {
  const cleaned = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const segments = cleaned.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Unsafe ZIP entry path: ${rawPath}`);
  }
  return segments.join('/');
}

function sanitizeFilename(name: string): string {
  const base = String(name || 'media.bin').split(/[/\\]/).pop() || 'media.bin';
  const safe = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+/, '');
  return safe || 'media.bin';
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export interface ZipWriteEntry {
  path: string;
  data: Uint8Array | Blob;
}

export interface ZipReadEntry {
  path: string;
  data: Uint8Array;
  compressionMethod: number;
  crc32: number;
}

interface CentralRecord {
  nameBytes: Uint8Array;
  crc32: number;
  size: number;
  localOffset: number;
}

function writeLocalFileHeader(nameBytes: Uint8Array, crc32: number, size: number): Uint8Array {
  const header = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true); // Version needed to extract (2.0)
  view.setUint16(6, 0x0800, true); // UTF-8 filename flag
  view.setUint16(8, 0, true); // Compression method 0 (Store - preserves original bytes bit-for-bit)
  view.setUint16(10, 0, true); // Mod time
  view.setUint16(12, 0x5421, true); // Mod date
  view.setUint32(14, crc32 >>> 0, true);
  view.setUint32(18, size >>> 0, true);
  view.setUint32(22, size >>> 0, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true); // Extra field length
  header.set(nameBytes, 30);
  return header;
}

function buildCentralDirectory(records: CentralRecord[], cdOffset: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let cdSize = 0;

  for (const rec of records) {
    const cd = new Uint8Array(46 + rec.nameBytes.length);
    const view = new DataView(cd.buffer);
    view.setUint32(0, 0x02014b50, true); // Central directory file header signature
    view.setUint16(4, 20, true); // Version made by
    view.setUint16(6, 20, true); // Version needed
    view.setUint16(8, 0x0800, true); // UTF-8 flag
    view.setUint16(10, 0, true); // Compression method 0 (Store)
    view.setUint16(12, 0, true);
    view.setUint16(14, 0x5421, true);
    view.setUint32(16, rec.crc32 >>> 0, true);
    view.setUint32(20, rec.size >>> 0, true);
    view.setUint32(24, rec.size >>> 0, true);
    view.setUint16(28, rec.nameBytes.length, true);
    view.setUint16(30, 0, true); // Extra len
    view.setUint16(32, 0, true); // Comment len
    view.setUint16(34, 0, true); // Disk number start
    view.setUint16(36, 0, true); // Internal attrs
    view.setUint32(38, 0, true); // External attrs
    view.setUint32(42, rec.localOffset >>> 0, true);
    cd.set(rec.nameBytes, 46);
    parts.push(cd);
    cdSize += cd.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true); // End of central directory signature
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, records.length, true);
  eocdView.setUint16(10, records.length, true);
  eocdView.setUint32(12, cdSize >>> 0, true);
  eocdView.setUint32(16, cdOffset >>> 0, true);
  eocdView.setUint16(20, 0, true);
  parts.push(eocd);

  return parts;
}

/**
 * Creates a standard PKZIP archive byte array (Store method 0, zero external dependencies).
 */
export function createZipBytes(entries: Array<{ path: string; data: Uint8Array }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const records: CentralRecord[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = sanitizeZipEntryPath(entry.path);
    const nameBytes = textEncoder.encode(cleanPath);
    const crc32 = computeCrc32(entry.data);
    const size = entry.data.byteLength;
    const localHeader = writeLocalFileHeader(nameBytes, crc32, size);

    records.push({ nameBytes, crc32, size, localOffset: offset });
    chunks.push(localHeader, entry.data);
    offset += localHeader.byteLength + size;
  }

  chunks.push(...buildCentralDirectory(records, offset));
  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.byteLength;
  }
  return out;
}

/**
 * Creates a standard PKZIP Blob directly from Uint8Arrays and original media Blobs without duplicating large media buffers.
 */
export async function createZipBlob(entries: ZipWriteEntry[]): Promise<Blob> {
  const blobParts: BlobPart[] = [];
  const records: CentralRecord[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = sanitizeZipEntryPath(entry.path);
    const nameBytes = textEncoder.encode(cleanPath);
    const { crc32, size } = await computeBlobCrc32AndSize(entry.data);
    const localHeader = writeLocalFileHeader(nameBytes, crc32, size);

    records.push({ nameBytes, crc32, size, localOffset: offset });
    blobParts.push(localHeader.slice().buffer);
    if (entry.data instanceof Uint8Array) {
      blobParts.push(entry.data.slice().buffer);
    } else {
      blobParts.push(entry.data);
    }
    offset += localHeader.byteLength + size;
  }

  for (const cdChunk of buildCentralDirectory(records, offset)) {
    blobParts.push(cdChunk.slice().buffer);
  }

  return new Blob(blobParts, { type: 'application/zip' });
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Deflate-compressed ZIP entries are not supported in this runtime without DecompressionStream.');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  await writer.write(compressed.slice());
  await writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Parses a standard PKZIP archive (supports Method 0 Store and Method 8 Deflate) with CRC-32 integrity checks.
 */
export async function parseZipArchive(input: ArrayBuffer | Uint8Array | Blob): Promise<ZipReadEntry[]> {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(await input.arrayBuffer());

  if (bytes.byteLength < 22) {
    throw new Error('Invalid ZIP backup: file is too small.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP backup: End of Central Directory record not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries: ZipReadEntry[] = [];

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > eocdOffset || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Corrupted ZIP backup: invalid central directory header.');
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const expectedCrc32 = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const rawName = textDecoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    // Skip directory entries cleanly
    if (rawName.endsWith('/')) continue;
    const cleanPath = sanitizeZipEntryPath(rawName);

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Corrupted ZIP backup: invalid local header for ${cleanPath}`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Corrupted ZIP backup: truncated payload for ${cleanPath}`);
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let payload: Uint8Array;
    if (compressionMethod === 0) {
      payload = compressedSlice.slice();
    } else if (compressionMethod === 8) {
      payload = await inflateRawBytes(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for ${cleanPath}`);
    }

    if (payload.byteLength !== uncompressedSize) {
      throw new Error(`Corrupted ZIP backup: size mismatch for ${cleanPath}`);
    }
    const actualCrc = computeCrc32(payload);
    if (actualCrc !== expectedCrc32) {
      throw new Error(`Corrupted ZIP backup: CRC-32 checksum mismatch for ${cleanPath}`);
    }

    entries.push({
      path: cleanPath,
      data: payload,
      compressionMethod,
      crc32: actualCrc,
    });
  }

  return entries;
}

export interface ZipBackupManifestAsset {
  id: string;
  zipPath: string;
  name: string;
  type: MediaType;
  mimeType: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  createdAt: number;
  hash?: string;
  waveformPeaks?: number[];
  thumbnailUrl?: string;
}

export interface ZipBackupManifest {
  format: 'clipforge-zip-backup';
  version: 1;
  exportedAt: number;
  projectId: string;
  projectTitle: string;
  assets: ZipBackupManifestAsset[];
  missingAssetIds: string[];
}

export interface ZipBackupExportResult {
  blob: Blob;
  filename: string;
  bundledAssetCount: number;
  missingAssetIds: string[];
  totalBytes: number;
}

export interface ZipBackupImportResult {
  project: ProjectData;
  restoredAssets: MediaAsset[];
  missingAssets: MediaAsset[];
  missingAssetIds: string[];
}

function collectReferencedAssetIds(project: ProjectData): Set<string> {
  const ids = new Set<string>(project.assetIds ?? []);
  for (const clip of project.clips ?? []) {
    if (clip.assetId && (clip.type === 'video' || clip.type === 'image' || clip.type === 'audio')) {
      ids.add(clip.assetId);
    }
  }
  for (const seq of project.sequences ?? []) {
    for (const clip of seq.clips ?? []) {
      if (clip.assetId && (clip.type === 'video' || clip.type === 'image' || clip.type === 'audio')) {
        ids.add(clip.assetId);
      }
    }
  }
  return ids;
}

/**
 * Exports a self-contained ZIP backup containing project.json, manifest.json,
 * and original unmodified video, audio, and image blobs.
 */
export async function exportProjectZipBackup(
  project: ProjectData,
  assets: MediaAsset[],
  options: { includeUnusedLibraryAssets?: boolean } = {}
): Promise<ZipBackupExportResult> {
  const referencedIds = collectReferencedAssetIds(project);
  const assetsToBundle = options.includeUnusedLibraryAssets
    ? assets
    : assets.filter((a) => referencedIds.has(a.id));

  const manifestAssets: ZipBackupManifestAsset[] = [];
  const missingAssetIds: string[] = [];
  const entries: ZipWriteEntry[] = [];

  const assetMap = new Map(assetsToBundle.map((a) => [a.id, a]));
  for (const id of referencedIds) {
    const found = assetMap.get(id) || assets.find((a) => a.id === id);
    if (!found || found.missing || !found.blob || found.blob.size === 0) {
      missingAssetIds.push(id);
    }
  }

  for (const asset of assetsToBundle) {
    if (asset.missing || !asset.blob || asset.blob.size === 0) {
      if (!missingAssetIds.includes(asset.id)) missingAssetIds.push(asset.id);
      continue;
    }

    const safeFile = sanitizeFilename(asset.name);
    const zipPath = `media/${sanitizeFilename(asset.id)}/${safeFile}`;
    entries.push({ path: zipPath, data: asset.blob });

    manifestAssets.push({
      id: asset.id,
      zipPath,
      name: asset.name,
      type: asset.type,
      mimeType: asset.mimeType,
      size: asset.blob.size || asset.size,
      duration: asset.duration,
      width: asset.width,
      height: asset.height,
      createdAt: asset.createdAt,
      hash: asset.hash,
      waveformPeaks: asset.waveformPeaks,
      thumbnailUrl: asset.thumbnailUrl,
    });
  }

  const manifest: ZipBackupManifest = {
    format: 'clipforge-zip-backup',
    version: 1,
    exportedAt: Date.now(),
    projectId: project.id,
    projectTitle: project.title,
    assets: manifestAssets,
    missingAssetIds,
  };

  entries.unshift(
    { path: 'project.json', data: textEncoder.encode(JSON.stringify(project, null, 2)) },
    { path: 'manifest.json', data: textEncoder.encode(JSON.stringify(manifest, null, 2)) }
  );

  const blob = await createZipBlob(entries);
  const safeTitle = (project.title || 'clipforge_project').replace(/[^a-zA-Z0-9_-]+/g, '_');

  return {
    blob,
    filename: `${safeTitle}_backup.zip`,
    bundledAssetCount: manifestAssets.length,
    missingAssetIds,
    totalBytes: blob.size,
  };
}

function inferTypeFromZipPathOrMime(path: string, mimeType: string): MediaType {
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  const ext = path.split('.').pop()?.toLowerCase() || '';
  if (['mp3', 'wav', 'ogg', 'aac', 'm4a', 'flac', 'opus'].includes(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  return 'video';
}

function createObjectUrlSafe(blob: Blob): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      return URL.createObjectURL(blob);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Restores a project and its original unmodified media blobs from a ClipForge ZIP backup.
 */
export async function importProjectZipBackup(
  input: ArrayBuffer | Uint8Array | Blob
): Promise<ZipBackupImportResult> {
  const entries = await parseZipArchive(input);
  const entryMap = new Map(entries.map((e) => [e.path, e]));

  const projectEntry =
    entryMap.get('project.json') ||
    entries.find((e) => e.path.endsWith('.clipforge') || e.path === 'project.clipforge');
  if (!projectEntry) {
    throw new Error('ZIP backup does not contain project.json.');
  }

  let parsedProject: ProjectData;
  try {
    parsedProject = JSON.parse(textDecoder.decode(projectEntry.data)) as ProjectData;
  } catch {
    throw new Error('ZIP backup contains malformed project.json.');
  }

  if (
    !parsedProject ||
    typeof parsedProject !== 'object' ||
    !Array.isArray(parsedProject.tracks) ||
    !Array.isArray(parsedProject.clips)
  ) {
    throw new Error('Invalid ClipForge project schema inside ZIP backup.');
  }

  const project = migrateProject(parsedProject);

  let manifest: ZipBackupManifest | null = null;
  const manifestEntry = entryMap.get('manifest.json');
  if (manifestEntry) {
    try {
      manifest = JSON.parse(textDecoder.decode(manifestEntry.data)) as ZipBackupManifest;
    } catch {
      manifest = null;
    }
  }

  const restoredAssets: MediaAsset[] = [];
  const usedZipPaths = new Set<string>();

  if (manifest && Array.isArray(manifest.assets)) {
    for (const meta of manifest.assets) {
      const zipEntry = entryMap.get(meta.zipPath);
      if (!zipEntry || zipEntry.data.byteLength === 0) continue;
      usedZipPaths.add(meta.zipPath);

      const mimeType = meta.mimeType || 'application/octet-stream';
      const blob = new Blob([zipEntry.data.slice().buffer], { type: mimeType });
      restoredAssets.push({
        id: meta.id,
        name: meta.name,
        type: meta.type || inferTypeFromZipPathOrMime(meta.zipPath, mimeType),
        mimeType,
        size: zipEntry.data.byteLength,
        duration: meta.duration || 5,
        width: meta.width || 0,
        height: meta.height || 0,
        thumbnailUrl: meta.thumbnailUrl,
        waveformPeaks: meta.waveformPeaks,
        objectUrl: createObjectUrlSafe(blob),
        blob,
        createdAt: meta.createdAt || Date.now(),
        hash: meta.hash,
        missing: false,
      });
    }
  }

  // Fallback recovery for ZIP backups without manifest.json entries
  for (const entry of entries) {
    if (!entry.path.startsWith('media/') || usedZipPaths.has(entry.path)) continue;
    const parts = entry.path.split('/');
    const assetId = parts[1] || '';
    const fileName = parts.slice(2).join('/') || parts[1] || 'restored_media';
    if (!assetId || entry.data.byteLength === 0) continue;

    const type = inferTypeFromZipPathOrMime(entry.path, '');
    const mimeType =
      type === 'audio' ? 'audio/wav' : type === 'image' ? 'image/png' : 'video/mp4';
    const blob = new Blob([entry.data.slice().buffer], { type: mimeType });
    restoredAssets.push({
      id: assetId,
      name: fileName,
      type,
      mimeType,
      size: entry.data.byteLength,
      duration: 5,
      width: 0,
      height: 0,
      objectUrl: createObjectUrlSafe(blob),
      blob,
      createdAt: Date.now(),
      missing: false,
    });
  }

  const missingCheck = detectMissingProjectAssets(project, restoredAssets);

  return {
    project,
    restoredAssets,
    missingAssets: missingCheck.missingAssets,
    missingAssetIds: missingCheck.missingAssetIds,
  };
}
