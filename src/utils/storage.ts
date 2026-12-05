import type { MediaAsset, ProjectData, ProjectSummary } from '../types/editor';
import { migrateProject } from './migrations';

const DB_NAME = 'clipforge-studio-db';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_ASSETS = 'assets';

interface StoredAssetRecord {
  id: string;
  name: string;
  type: MediaAsset['type'];
  mimeType: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  thumbnailUrl?: string;
  waveformPeaks?: number[];
  blob: Blob;
  createdAt: number;
  hash?: string;
  proxyBlob?: Blob;
  proxyWidth?: number;
  proxyHeight?: number;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        db.createObjectStore(STORE_ASSETS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export async function saveAssetToDB(asset: MediaAsset): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    const store = tx.objectStore(STORE_ASSETS);
    const record: StoredAssetRecord = {
      id: asset.id,
      name: asset.name,
      type: asset.type,
      mimeType: asset.mimeType,
      size: asset.size,
      duration: asset.duration,
      width: asset.width,
      height: asset.height,
      thumbnailUrl: asset.thumbnailUrl,
      waveformPeaks: asset.waveformPeaks,
      blob: asset.blob,
      createdAt: asset.createdAt,
      hash: asset.hash,
      proxyBlob: asset.proxyBlob,
      proxyWidth: asset.proxyWidth,
      proxyHeight: asset.proxyHeight,
    };
    store.put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to save media asset'));
  });
}

function hydrateAssetRecord(rec: StoredAssetRecord): MediaAsset {
  return {
    ...rec,
    objectUrl: rec.blob ? URL.createObjectURL(rec.blob) : '',
    proxyObjectUrl: rec.proxyBlob ? URL.createObjectURL(rec.proxyBlob) : undefined,
    missing: !rec.blob || rec.blob.size === 0,
  };
}

export async function loadAssetsFromDB(assetIds: string[]): Promise<MediaAsset[]> {
  if (assetIds.length === 0) return [];
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readonly');
    const store = tx.objectStore(STORE_ASSETS);
    const results: MediaAsset[] = [];
    let pending = assetIds.length;

    for (const id of assetIds) {
      const req = store.get(id);
      req.onsuccess = () => {
        const rec = req.result as StoredAssetRecord | undefined;
        if (rec) {
          results.push(hydrateAssetRecord(rec));
        }
        pending -= 1;
        if (pending === 0) resolve(results);
      };
      req.onerror = () => {
        pending -= 1;
        if (pending === 0) resolve(results);
      };
    }

    tx.onerror = () => reject(tx.error || new Error('Failed to load assets'));
  });
}

export async function loadAllAssetsFromDB(): Promise<MediaAsset[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readonly');
    const store = tx.objectStore(STORE_ASSETS);
    const req = store.getAll();
    req.onsuccess = () => {
      const records = (req.result || []) as StoredAssetRecord[];
      resolve(records.map(hydrateAssetRecord));
    };
    req.onerror = () => reject(req.error || new Error('Failed to load assets'));
  });
}

export async function deleteAssetFromDB(assetId: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).delete(assetId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete asset'));
  });
}

export async function saveProjectToDB(project: ProjectData): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(project);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to save project'));
  });
}

export async function loadProjectFromDB(projectId: string): Promise<ProjectData | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).get(projectId);
    req.onsuccess = () => {
      const raw = req.result as ProjectData | undefined;
      resolve(raw ? migrateProject(raw) : null);
    };
    req.onerror = () => reject(req.error || new Error('Failed to load project'));
  });
}

export async function listProjectsFromDB(): Promise<ProjectSummary[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).getAll();
    req.onsuccess = () => {
      const list = ((req.result || []) as ProjectData[])
        .map((p) => ({
          id: p.id,
          title: p.title,
          updatedAt: p.updatedAt,
          createdAt: p.createdAt,
          canvas: p.canvas,
          clipCount: (p.clips ?? []).length,
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(list);
    };
    req.onerror = () => reject(req.error || new Error('Failed to list projects'));
  });
}

export async function deleteProjectFromDB(projectId: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).delete(projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete project'));
  });
}

export type StorageQuotaLevel = 'ok' | 'warning' | 'critical';

export interface StorageQuotaStatus {
  usedMB: number;
  quotaMB: number;
  percentUsed: number;
  level: StorageQuotaLevel;
}

export function classifyStorageQuota(usedBytes: number, quotaBytes: number): StorageQuotaStatus {
  const safeUsed = Math.max(0, Number.isFinite(usedBytes) ? usedBytes : 0);
  const safeQuota = Math.max(0, Number.isFinite(quotaBytes) ? quotaBytes : 0);
  const usedMB = Math.round((safeUsed / (1024 * 1024)) * 10) / 10;
  const quotaMB = Math.round((safeQuota / (1024 * 1024)) * 10) / 10;
  const percentUsed = safeQuota > 0 ? Math.min(100, Math.round((safeUsed / safeQuota) * 1000) / 10) : 0;
  const level: StorageQuotaLevel = percentUsed >= 90 ? 'critical' : percentUsed >= 75 ? 'warning' : 'ok';
  return { usedMB, quotaMB, percentUsed, level };
}

export async function getStorageQuotaStatus(): Promise<StorageQuotaStatus | null> {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      return classifyStorageQuota(est.usage || 0, est.quota || 0);
    } catch {
      return null;
    }
  }
  return null;
}

export async function estimateStorageUsage(): Promise<{ usedMB: number; quotaMB: number } | null> {
  const status = await getStorageQuotaStatus();
  if (!status) return null;
  return { usedMB: status.usedMB, quotaMB: status.quotaMB };
}

export function isStorageQuotaError(err: unknown): boolean {
  if (!err) return false;
  const name = err instanceof Error ? err.name : typeof (err as { name?: unknown }).name === 'string' ? String((err as { name?: unknown }).name) : '';
  const msg = err instanceof Error ? err.message : String(err);
  const combined = `${name} ${msg}`.toLowerCase();
  return (
    combined.includes('quotaexceeded') ||
    combined.includes('quota_exceeded') ||
    combined.includes('ns_error_dom_quota_reached') ||
    combined.includes('database or disk is full') ||
    combined.includes('storage quota')
  );
}

export function formatStorageError(err: unknown, action = 'save data locally'): string {
  if (isStorageQuotaError(err)) {
    return 'Browser storage quota reached. Export a .zip project backup and delete unused media assets to free local space.';
  }
  return err instanceof Error ? err.message : `Failed to ${action}`;
}

export function detectMissingProjectAssets(
  project: ProjectData,
  knownAssets: MediaAsset[]
): { missingAssetIds: string[]; missingAssets: MediaAsset[] } {
  const assetById = new Map(knownAssets.map((a) => [a.id, a]));
  const allClips = [
    ...(project.clips ?? []),
    ...(project.sequences ?? []).flatMap((seq) => seq.clips ?? []),
  ];

  const missingIds = new Set<string>();
  const placeholders: MediaAsset[] = [];

  for (const clip of allClips) {
    if (!clip.assetId) continue;
    if (clip.type !== 'video' && clip.type !== 'image' && clip.type !== 'audio') continue;

    const existing = assetById.get(clip.assetId);
    if (existing && !existing.missing) continue;

    if (missingIds.has(clip.assetId)) continue;
    missingIds.add(clip.assetId);

    if (existing && existing.missing) {
      placeholders.push(existing);
    } else {
      placeholders.push({
        id: clip.assetId,
        name: clip.name || `Missing ${clip.type} (${clip.assetId})`,
        type: clip.type,
        mimeType: '',
        size: 0,
        duration: clip.sourceDuration || clip.duration || 5,
        width: clip.type === 'audio' ? 0 : clip.transform?.width || 0,
        height: clip.type === 'audio' ? 0 : clip.transform?.height || 0,
        objectUrl: '',
        blob: new Blob([]),
        createdAt: Date.now(),
        missing: true,
      });
    }
  }

  for (const id of project.assetIds ?? []) {
    const existing = assetById.get(id);
    if (existing && existing.missing && !missingIds.has(id)) {
      missingIds.add(id);
      placeholders.push(existing);
    }
  }

  return {
    missingAssetIds: Array.from(missingIds),
    missingAssets: placeholders,
  };
}

export function exportProjectJsonBlob(project: ProjectData): Blob {
  return new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
}

export async function parseImportedProjectJson(file: File): Promise<ProjectData> {
  const text = await file.text();
  const parsed = JSON.parse(text) as ProjectData;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tracks) || !Array.isArray(parsed.clips)) {
    throw new Error('Invalid ClipForge project file format.');
  }
  return migrateProject(parsed);
}
