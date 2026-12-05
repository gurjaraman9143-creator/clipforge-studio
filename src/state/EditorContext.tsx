import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type {
  ActiveLeftTab,
  MediaAsset,
  ProjectData,
  ProjectSummary,
  RendererBackendPreference,
  ShapeKind,
  TimelineClip,
  TimelineToolMode,
} from '../types/editor';
import {
  createClipFromAsset,
  createDefaultProject,
  createShapeClip,
  createTextClip,
  editorReducer,
  findNonOverlappingTime,
  type EditorAction,
} from './editorReducer';
import {
  deleteAssetFromDB,
  deleteProjectFromDB,
  detectMissingProjectAssets,
  formatStorageError,
  getStorageQuotaStatus,
  isStorageQuotaError,
  listProjectsFromDB,
  loadAllAssetsFromDB,
  loadProjectFromDB,
  parseImportedProjectJson,
  saveAssetToDB,
  saveProjectToDB,
  type StorageQuotaStatus,
} from '../utils/storage';
import {
  exportProjectZipBackup,
  importProjectZipBackup,
} from '../utils/zipBackup';
import {
  computeBlobHash,
  generateProxyForAsset,
  processImportedFile,
  relinkMediaAsset,
} from '../utils/mediaProcessor';
import { generateId } from '../utils/timecode';
import {
  sharedHybridCompositor,
  type MediaSourceMap,
} from '../engine/renderer/hybridCompositor';
import type { ActiveRendererBackend, GpuCapabilities } from '../engine/renderer/types';
import {
  executeValidatedAICommands,
  validateAICommands,
  type AICommand,
  type CommandExecutionLog,
} from '../ai/commandRegistry';
import { evaluateClipSourceTime } from '../utils/keyframes';
import { base64ToUint8Array, normalizeTtsAudioPayload } from '../utils/wavUtils';
import {
  downloadCloudAssetBlob,
  type CloudAssetManifestEntry,
  type CloudAuthSession,
} from '../utils/cloudSync';

const LAST_PROJECT_KEY = 'clipforge_last_project_id';
const RENDERER_PREF_KEY = 'clipforge_renderer_pref';

interface EditorContextValue {
  project: ProjectData;
  assets: MediaAsset[];
  selectedClip: TimelineClip | null;
  selectedClipId: string | null;
  multiSelectedClipIds: string[];
  setMultiSelectedClipIds: React.Dispatch<React.SetStateAction<string[]>>;
  canUndo: boolean;
  canRedo: boolean;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  timelineZoom: number;
  snapEnabled: boolean;
  rippleDelete: boolean;
  masterMuted: boolean;
  activeLeftTab: ActiveLeftTab;
  timelineToolMode: TimelineToolMode;
  setTimelineToolMode: (mode: TimelineToolMode) => void;
  useProxies: boolean;
  setUseProxies: (v: boolean) => void;
  rendererPreference: RendererBackendPreference;
  setRendererPreference: (pref: RendererBackendPreference) => void;
  gpuCapabilities: GpuCapabilities;
  activeRendererBackend: ActiveRendererBackend;
  setActiveRendererBackend: (b: ActiveRendererBackend) => void;
  editingSequenceId: string | null;
  setEditingSequenceId: (seqId: string | null) => void;
  aiCommandLogs: CommandExecutionLog[];
  isSaving: boolean;
  lastSavedAt: number | null;
  isBooting: boolean;
  storageQuota: StorageQuotaStatus | null;
  missingAssetIds: string[];
  refreshStorageQuota: () => Promise<StorageQuotaStatus | null>;
  toastMessage: { text: string; tone: 'info' | 'error' | 'success' } | null;
  projectsList: ProjectSummary[];
  dispatch: React.Dispatch<EditorAction>;
  setPlayhead: (time: number) => void;
  togglePlay: () => void;
  pausePlayback: () => void;
  setTimelineZoom: (pxPerSec: number | ((prev: number) => number)) => void;
  setSnapEnabled: (v: boolean) => void;
  setRippleDelete: (v: boolean) => void;
  setMasterMuted: (v: boolean) => void;
  setActiveLeftTab: (tab: ActiveLeftTab) => void;
  importFiles: (files: FileList | File[], signal?: AbortSignal) => Promise<MediaAsset[]>;
  relinkAsset: (assetId: string, file: File) => Promise<void>;
  generateProxy: (assetId: string) => Promise<void>;
  deleteAsset: (assetId: string) => Promise<void>;
  addAssetToTimeline: (asset: MediaAsset, targetTrackId?: string, startTime?: number) => void;
  addTextPreset: (
    preset: 'heading' | 'body' | 'subtitle' | 'lower-third',
    customText?: string,
    startTime?: number,
    duration?: number
  ) => void;
  addShapePreset: (kind: ShapeKind, fillColor?: string) => void;
  createAudioAssetFromBase64: (
    base64: string,
    filename: string,
    mimeType?: string,
    addToTimeline?: boolean,
    startTime?: number
  ) => Promise<MediaAsset>;
  createAudioAssetFromWavBase64: (base64: string, filename: string, addToTimeline?: boolean, startTime?: number) => Promise<MediaAsset>;
  executeAICommands: (rawCommands: unknown[]) => { appliedCount: number; rejectedCount: number; summaries: string[] };
  captureTimelineFrameSamples: (maxFrames?: number) => Promise<{ time: number; jpegBase64: string }[]>;
  saveCurrentProject: (silent?: boolean) => Promise<void>;
  createNewProject: (title?: string) => Promise<void>;
  openProjectById: (projectId: string) => Promise<void>;
  duplicateProjectById: (projectId: string) => Promise<void>;
  deleteProjectById: (projectId: string) => Promise<void>;
  exportProjectZip: () => Promise<void>;
  importProjectZip: (file: File) => Promise<void>;
  importProjectJsonFile: (file: File) => Promise<void>;
  refreshProjectsList: () => Promise<void>;
  cloudAuthSession: CloudAuthSession | null;
  setCloudAuthSession: React.Dispatch<React.SetStateAction<CloudAuthSession | null>>;
  restoreCloudProjectAssets: (manifest: CloudAssetManifestEntry[], token: string) => Promise<number>;
  showToast: (text: string, tone?: 'info' | 'error' | 'success') => void;
}

const EditorContext = createContext<EditorContextValue | null>(null);

export const EditorProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [history, dispatch] = useReducer(editorReducer, undefined, () => ({
    project: createDefaultProject('Untitled Project'),
    past: [],
    future: [],
    selectedClipId: null,
  }));

  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [projectsList, setProjectsList] = useState<ProjectSummary[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [timelineZoom, setTimelineZoom] = useState(64);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [rippleDelete, setRippleDelete] = useState(false);
  const [masterMuted, setMasterMuted] = useState(false);
  const [activeLeftTab, setActiveLeftTab] = useState<ActiveLeftTab>('media');
  const [timelineToolMode, setTimelineToolMode] = useState<TimelineToolMode>('select');
  const [useProxies, setUseProxies] = useState(false);
  const [rendererPreference, setRendererPreferenceState] = useState<RendererBackendPreference>(() => {
    const saved = localStorage.getItem(RENDERER_PREF_KEY) as RendererBackendPreference | null;
    return saved && ['auto', 'webgpu', 'webgl2', 'canvas2d'].includes(saved) ? saved : 'auto';
  });
  const [gpuCapabilities, setGpuCapabilities] = useState<GpuCapabilities>({
    webgpu: false,
    webgl2: false,
    canvas2d: true,
    preferred: 'canvas2d',
  });
  const [activeRendererBackend, setActiveRendererBackend] = useState<ActiveRendererBackend>('canvas2d');
  const [editingSequenceId, setEditingSequenceId] = useState<string | null>(null);
  const [multiSelectedClipIds, setMultiSelectedClipIds] = useState<string[]>([]);
  const [aiCommandLogs, setAiCommandLogs] = useState<CommandExecutionLog[]>([]);
  // Security: Auth token held strictly in memory (React state), never localStorage/sessionStorage
  const [cloudAuthSession, setCloudAuthSession] = useState<CloudAuthSession | null>(null);

  const [isSaving, setIsSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [isBooting, setIsBooting] = useState(true);
  const [storageQuota, setStorageQuota] = useState<StorageQuotaStatus | null>(null);
  const [toastMessage, setToastMessage] = useState<{ text: string; tone: 'info' | 'error' | 'success' } | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const quotaWarnedRef = useRef(false);
  const currentTimeRef = useRef(0);
  currentTimeRef.current = currentTime;

  const projectRef = useRef(history.project);
  projectRef.current = history.project;

  const assetsRef = useRef(assets);
  assetsRef.current = assets;

  const showToast = useCallback((text: string, tone: 'info' | 'error' | 'success' = 'info') => {
    setToastMessage({ text, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMessage(null), 4200);
  }, []);

  const refreshStorageQuota = useCallback(async (): Promise<StorageQuotaStatus | null> => {
    const status = await getStorageQuotaStatus();
    setStorageQuota(status);
    if (status && status.level === 'critical' && !quotaWarnedRef.current) {
      quotaWarnedRef.current = true;
      showToast(
        `Local storage is ${status.percentUsed}% full (${status.usedMB}/${status.quotaMB} MB). Export a .zip backup to avoid data loss.`,
        'error'
      );
    }
    return status;
  }, [showToast]);

  const missingAssetIds = useMemo(
    () => detectMissingProjectAssets(history.project, assets).missingAssetIds,
    [history.project, assets]
  );

  const reconcileMissingAssetsForProject = useCallback(
    (proj: ProjectData, currentAssets: MediaAsset[]): { mergedAssets: MediaAsset[]; missingCount: number } => {
      const { missingAssets } = detectMissingProjectAssets(proj, currentAssets);
      if (missingAssets.length === 0) {
        return { mergedAssets: currentAssets, missingCount: 0 };
      }
      const existingIds = new Set(currentAssets.map((a) => a.id));
      const newPlaceholders = missingAssets.filter((m) => !existingIds.has(m.id));
      return {
        mergedAssets: newPlaceholders.length > 0 ? [...currentAssets, ...newPlaceholders] : currentAssets,
        missingCount: missingAssets.length,
      };
    },
    []
  );

  const setRendererPreference = useCallback((pref: RendererBackendPreference) => {
    setRendererPreferenceState(pref);
    localStorage.setItem(RENDERER_PREF_KEY, pref);
  }, []);

  const duration = useMemo(() => {
    const activeClips = editingSequenceId
      ? (history.project.sequences ?? []).find((s) => s.id === editingSequenceId)?.clips ?? history.project.clips
      : history.project.clips;
    if (activeClips.length === 0) return 0;
    return Math.max(...activeClips.map((c) => c.startTime + c.duration));
  }, [history.project.clips, history.project.sequences, editingSequenceId]);

  const durationRef = useRef(duration);
  durationRef.current = duration;

  const refreshProjectsList = useCallback(async () => {
    try {
      const list = await listProjectsFromDB();
      setProjectsList(list);
    } catch {
      // ignore
    }
  }, []);

  // Boot GPU capabilities + IndexedDB
  useEffect(() => {
    let cancelled = false;
    sharedHybridCompositor.initCapabilities().then((caps) => {
      if (!cancelled) {
        setGpuCapabilities(caps);
        setActiveRendererBackend(caps.preferred);
      }
    });

    (async () => {
      try {
        const [allAssets, allProjects, quota] = await Promise.all([
          loadAllAssetsFromDB(),
          listProjectsFromDB(),
          getStorageQuotaStatus(),
        ]);
        if (cancelled) return;
        setStorageQuota(quota);
        setProjectsList(allProjects);

        const lastId = localStorage.getItem(LAST_PROJECT_KEY);
        const targetId =
          (lastId && allProjects.some((p) => p.id === lastId) ? lastId : null) ??
          allProjects[0]?.id;

        if (targetId) {
          const loaded = await loadProjectFromDB(targetId);
          if (loaded && !cancelled) {
            const { mergedAssets, missingCount } = reconcileMissingAssetsForProject(loaded, allAssets);
            setAssets(mergedAssets);
            dispatch({ type: 'LOAD_PROJECT', project: loaded });
            setLastSavedAt(loaded.updatedAt);
            if (missingCount > 0) {
              showToast(
                `${missingCount} project media ${missingCount === 1 ? 'file is' : 'files are'} offline — relink in Media Library or import a .zip backup.`,
                'error'
              );
            }
          } else {
            setAssets(allAssets);
          }
        } else {
          setAssets(allAssets);
        }
      } catch {
        // Fallback to clean project
      } finally {
        if (!cancelled) setIsBooting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [reconcileMissingAssetsForProject, showToast]);

  // Revoke object URLs and clear pending timers on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      for (const a of assetsRef.current) {
        if (a.objectUrl) URL.revokeObjectURL(a.objectUrl);
        if (a.proxyObjectUrl) URL.revokeObjectURL(a.proxyObjectUrl);
      }
    };
  }, []);

  // Auto-save debounced to IndexedDB when project changes
  useEffect(() => {
    if (isBooting) return;
    const timer = window.setTimeout(async () => {
      try {
        await saveProjectToDB(projectRef.current);
        localStorage.setItem(LAST_PROJECT_KEY, projectRef.current.id);
        setLastSavedAt(Date.now());
        refreshProjectsList();
      } catch (err) {
        if (isStorageQuotaError(err)) {
          showToast(formatStorageError(err), 'error');
        }
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [history.project, isBooting, refreshProjectsList, showToast]);

  // Master playback loop
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastTick = performance.now();

    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - lastTick) / 1000);
      lastTick = now;
      const total = durationRef.current;
      const next = currentTimeRef.current + dt;

      if (total > 0 && next >= total) {
        setCurrentTime(total);
        currentTimeRef.current = total;
        setIsPlaying(false);
        return;
      }
      setCurrentTime(next);
      currentTimeRef.current = next;
      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying]);

  const setPlayhead = useCallback((time: number) => {
    const safe = Math.max(0, time);
    setCurrentTime(safe);
    currentTimeRef.current = safe;
  }, []);

  const togglePlay = useCallback(() => {
    if (durationRef.current <= 0) {
      showToast('Add a clip to the timeline to preview playback', 'info');
      return;
    }
    setIsPlaying((prev) => {
      if (!prev && currentTimeRef.current >= durationRef.current - 0.03) {
        setCurrentTime(0);
        currentTimeRef.current = 0;
      }
      return !prev;
    });
  }, [showToast]);

  const pausePlayback = useCallback(() => setIsPlaying(false), []);

  const importFiles = useCallback(
    async (fileList: FileList | File[], signal?: AbortSignal): Promise<MediaAsset[]> => {
      const files = Array.from(fileList);
      if (files.length === 0) return [];

      const imported: MediaAsset[] = [];
      let dedupedCount = 0;

      for (const file of files) {
        if (signal?.aborted) break;
        try {
          const hash = await computeBlobHash(file, signal);
          const duplicate = assetsRef.current.find((a) => !a.missing && a.hash && a.hash === hash);
          if (duplicate) {
            dedupedCount += 1;
            imported.push(duplicate);
            dispatch({ type: 'REGISTER_ASSET_ID', assetId: duplicate.id });
            continue;
          }

          const asset = await processImportedFile(file, signal);
          await saveAssetToDB(asset);
          imported.push(asset);
          dispatch({ type: 'REGISTER_ASSET_ID', assetId: asset.id });
        } catch (err) {
          const msg = isStorageQuotaError(err)
            ? formatStorageError(err, `save ${file.name}`)
            : err instanceof Error
            ? err.message
            : `Failed to import ${file.name}`;
          if (msg === 'Import cancelled') {
            showToast('Media import cancelled', 'info');
            break;
          }
          showToast(msg, 'error');
        }
      }

      const newlyAdded = imported.filter(
        (cand) => !assetsRef.current.some((existing) => existing.id === cand.id)
      );
      if (newlyAdded.length > 0) {
        setAssets((prev) => [...newlyAdded, ...prev]);
      }

      const quotaStatus = await refreshStorageQuota();

      if (newlyAdded.length > 0) {
        if (quotaStatus && quotaStatus.level !== 'ok') {
          showToast(
            `Imported ${newlyAdded.length} file(s). Storage ${quotaStatus.percentUsed}% full (${quotaStatus.usedMB}/${quotaStatus.quotaMB} MB).`,
            quotaStatus.level === 'critical' ? 'error' : 'info'
          );
        } else {
          showToast(
            `Imported ${newlyAdded.length} ${newlyAdded.length === 1 ? 'file' : 'files'}${
              dedupedCount > 0 ? ` (${dedupedCount} duplicate reused)` : ''
            }`,
            'success'
          );
        }
      } else if (dedupedCount > 0) {
        showToast(`Reused ${dedupedCount} existing library ${dedupedCount === 1 ? 'asset' : 'assets'}`, 'info');
      }

      return imported;
    },
    [refreshStorageQuota, showToast]
  );

  const relinkAsset = useCallback(
    async (assetId: string, file: File) => {
      const existing = assetsRef.current.find((a) => a.id === assetId);
      if (!existing) return;
      try {
        const updated = await relinkMediaAsset(existing, file);
        await saveAssetToDB(updated);
        setAssets((prev) => prev.map((a) => (a.id === assetId ? updated : a)));
        await refreshStorageQuota();
        showToast(`Relinked "${updated.name}"`, 'success');
      } catch (err) {
        showToast(formatStorageError(err, 'relink asset'), 'error');
      }
    },
    [refreshStorageQuota, showToast]
  );

  const generateProxy = useCallback(
    async (assetId: string) => {
      const target = assetsRef.current.find((a) => a.id === assetId);
      if (!target) return;
      showToast(`Generating 640p editing proxy for "${target.name}"...`, 'info');
      try {
        const proxy = await generateProxyForAsset(target, 640);
        if (!proxy) {
          showToast('Proxy generation unavailable for this asset', 'error');
          return;
        }
        if (target.proxyObjectUrl) URL.revokeObjectURL(target.proxyObjectUrl);
        const updated: MediaAsset = {
          ...target,
          proxyBlob: proxy.proxyBlob,
          proxyObjectUrl: proxy.proxyObjectUrl,
          proxyWidth: proxy.proxyWidth,
          proxyHeight: proxy.proxyHeight,
        };
        await saveAssetToDB(updated);
        setAssets((prev) => prev.map((a) => (a.id === assetId ? updated : a)));
        setUseProxies(true);
        await refreshStorageQuota();
        showToast(`Proxy ready (${proxy.proxyWidth}×${proxy.proxyHeight})`, 'success');
      } catch (err) {
        showToast(formatStorageError(err, 'generate proxy'), 'error');
      }
    },
    [refreshStorageQuota, showToast]
  );

  const deleteAsset = useCallback(
    async (assetId: string) => {
      const target = assetsRef.current.find((a) => a.id === assetId);
      if (target) {
        if (target.objectUrl) URL.revokeObjectURL(target.objectUrl);
        if (target.proxyObjectUrl) URL.revokeObjectURL(target.proxyObjectUrl);
      }
      setAssets((prev) => prev.filter((a) => a.id !== assetId));
      dispatch({ type: 'REMOVE_ASSET_FROM_PROJECT', assetId });
      await deleteAssetFromDB(assetId).catch(() => undefined);
      await refreshStorageQuota();
      showToast('Media removed from library', 'info');
    },
    [refreshStorageQuota, showToast]
  );

  const addAssetToTimeline = useCallback(
    (asset: MediaAsset, targetTrackId?: string, startTime?: number) => {
      if (asset.missing) {
        showToast(`"${asset.name}" is missing binary data — relink it in Media Library first`, 'error');
        return;
      }
      const proj = projectRef.current;
      let track = targetTrackId ? proj.tracks.find((t) => t.id === targetTrackId) : undefined;
      if (!track) {
        if (asset.type === 'audio') {
          track = proj.tracks.find((t) => t.type === 'audio' && !t.locked) || proj.tracks.find((t) => t.type === 'audio');
        } else {
          track = proj.tracks.find((t) => t.type === 'video' && !t.locked) || proj.tracks.find((t) => t.type === 'overlay' && !t.locked);
        }
      }
      if (!track) {
        showToast('No compatible unlocked track available', 'error');
        return;
      }

      const desired = startTime ?? currentTimeRef.current;
      const estimatedDuration = asset.type === 'image' ? 5 : Math.max(0.5, asset.duration || 5);
      const placedStart = findNonOverlappingTime(proj.clips, track.id, desired, estimatedDuration);
      const clip = createClipFromAsset(asset, track.id, placedStart, proj.canvas);
      dispatch({ type: 'ADD_CLIP', clip });
      showToast(`Added "${asset.name}" to ${track.name}`, 'success');
    },
    [showToast]
  );

  const addTextPreset = useCallback(
    (
      preset: 'heading' | 'body' | 'subtitle' | 'lower-third',
      customText?: string,
      startTime?: number,
      customDuration?: number
    ) => {
      const proj = projectRef.current;
      const track =
        proj.tracks.find((t) => t.type === 'text' && !t.locked) ||
        proj.tracks.find((t) => t.type === 'overlay' && !t.locked);
      if (!track) {
        showToast('Add or unlock a Text track first', 'error');
        return;
      }
      const desired = startTime ?? currentTimeRef.current;
      const dur = customDuration ?? 4;
      const placedStart = findNonOverlappingTime(proj.clips, track.id, desired, dur);
      const clip = createTextClip(track.id, placedStart, proj.canvas, preset, customText, dur);
      dispatch({ type: 'ADD_CLIP', clip });
    },
    [showToast]
  );

  const addShapePreset = useCallback(
    (kind: ShapeKind, fillColor = '#3B82F6') => {
      const proj = projectRef.current;
      const track =
        proj.tracks.find((t) => t.type === 'overlay' && !t.locked) ||
        proj.tracks.find((t) => t.type === 'video' && !t.locked);
      if (!track) {
        showToast('Add or unlock an Overlay track first', 'error');
        return;
      }
      const placedStart = findNonOverlappingTime(proj.clips, track.id, currentTimeRef.current, 4);
      const clip = createShapeClip(track.id, placedStart, kind, fillColor);
      dispatch({ type: 'ADD_CLIP', clip });
    },
    [showToast]
  );

  const createAudioAssetFromBase64 = useCallback(
    async (
      base64: string,
      filename: string,
      mimeType = 'audio/wav',
      addToTimelineFlag = true,
      startTime?: number
    ): Promise<MediaAsset> => {
      const rawBytes = base64ToUint8Array(base64);
      const normalized = normalizeTtsAudioPayload(rawBytes, mimeType);
      const safeName = filename.includes('.')
        ? filename.replace(/\.[^.]+$/, `.${normalized.extension}`)
        : `${filename}.${normalized.extension}`;
      const ab = normalized.bytes.slice().buffer;
      const file = new File([ab], safeName, { type: normalized.mimeType });
      const asset = await processImportedFile(file);
      await saveAssetToDB(asset);
      setAssets((prev) => [asset, ...prev]);
      dispatch({ type: 'REGISTER_ASSET_ID', assetId: asset.id });
      if (addToTimelineFlag) {
        addAssetToTimeline(asset, undefined, startTime ?? currentTimeRef.current);
      }
      return asset;
    },
    [addAssetToTimeline]
  );

  const createAudioAssetFromWavBase64 = useCallback(
    async (base64: string, filename: string, addToTimelineFlag = true, startTime?: number): Promise<MediaAsset> => {
      return createAudioAssetFromBase64(base64, filename, 'audio/wav', addToTimelineFlag, startTime);
    },
    [createAudioAssetFromBase64]
  );

  const executeAICommands = useCallback(
    (rawCommands: unknown[]) => {
      const validation = validateAICommands(rawCommands, projectRef.current, assetsRef.current);
      if (validation.validCommands.length === 0) {
        const msg = validation.rejected[0]?.reason || 'No valid AI commands to apply';
        showToast(msg, 'error');
        return { appliedCount: 0, rejectedCount: validation.rejected.length, summaries: [] };
      }

      const { nextProject, appliedSummaries } = executeValidatedAICommands(
        projectRef.current,
        assetsRef.current,
        validation.validCommands as AICommand[]
      );
      dispatch({ type: 'REPLACE_PROJECT', project: nextProject });

      const log: CommandExecutionLog = {
        id: generateId('ailog'),
        timestamp: Date.now(),
        appliedCount: appliedSummaries.length,
        rejectedCount: validation.rejected.length,
        summaries: appliedSummaries,
      };
      setAiCommandLogs((prev) => [log, ...prev].slice(0, 25));
      showToast(
        `Applied ${appliedSummaries.length} AI ${appliedSummaries.length === 1 ? 'action' : 'actions'} (Ctrl+Z to undo)`,
        'success'
      );
      return {
        appliedCount: appliedSummaries.length,
        rejectedCount: validation.rejected.length,
        summaries: appliedSummaries,
      };
    },
    [showToast]
  );

  const captureTimelineFrameSamples = useCallback(async (maxFrames = 6) => {
    const proj = projectRef.current;
    const dur = durationRef.current;
    if (dur <= 0.05) return [];

    const w = 480;
    const h = Math.max(180, Math.round((proj.canvas.height / Math.max(1, proj.canvas.width)) * w));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    const mediaMap: MediaSourceMap = new Map();
    const assetMap = new Map(assetsRef.current.map((a) => [a.id, a]));
    const usedIds = new Set<string>();
    for (const c of proj.clips) {
      if ((c.type === 'video' || c.type === 'image') && c.assetId) usedIds.add(c.assetId);
    }

    const videos: HTMLVideoElement[] = [];
    await Promise.all(
      Array.from(usedIds).map(async (id) => {
        const asset = assetMap.get(id);
        if (!asset || asset.missing) return;
        const url = asset.proxyObjectUrl || asset.objectUrl;
        if (asset.type === 'image') {
          await new Promise<void>((res) => {
            const img = new Image();
            img.onload = () => {
              mediaMap.set(id, img);
              res();
            };
            img.onerror = () => res();
            img.src = url;
          });
        } else if (asset.type === 'video') {
          await new Promise<void>((res) => {
            const vid = document.createElement('video');
            vid.muted = true;
            vid.playsInline = true;
            vid.src = url;
            vid.onloadeddata = () => {
              mediaMap.set(id, vid);
              videos.push(vid);
              res();
            };
            vid.onerror = () => res();
            setTimeout(() => res(), 4000);
          });
        }
      })
    );

    const samples: { time: number; jpegBase64: string }[] = [];
    const count = Math.min(maxFrames, Math.max(2, Math.ceil(dur / 3)));

    try {
      for (let i = 0; i < count; i++) {
        const t = count === 1 ? 0 : (i / (count - 1)) * Math.max(0.1, dur - 0.1);
        for (const clip of proj.clips) {
          if (clip.type !== 'video' || !clip.assetId) continue;
          if (t >= clip.startTime && t <= clip.startTime + clip.duration) {
            const vid = mediaMap.get(clip.assetId);
            if (vid instanceof HTMLVideoElement) {
              const target = evaluateClipSourceTime(clip, t - clip.startTime);
              await new Promise<void>((res) => {
                const done = () => {
                  vid.removeEventListener('seeked', done);
                  res();
                };
                vid.addEventListener('seeked', done);
                try {
                  vid.currentTime = Math.min(vid.duration || target, Math.max(0, target));
                } catch {
                  done();
                }
                setTimeout(done, 300);
              });
            }
          }
        }
        sharedHybridCompositor.renderFrame(ctx, proj, t, mediaMap, w, h, 'canvas2d');
        const dataUrl = canvas.toDataURL('image/jpeg', 0.68);
        samples.push({
          time: Math.round(t * 100) / 100,
          jpegBase64: dataUrl.split(',')[1] || '',
        });
      }
    } finally {
      for (const v of videos) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    }

    return samples.filter((s) => Boolean(s.jpegBase64));
  }, []);

  const saveCurrentProject = useCallback(
    async (silent = false) => {
      setIsSaving(true);
      try {
        await saveProjectToDB(projectRef.current);
        localStorage.setItem(LAST_PROJECT_KEY, projectRef.current.id);
        setLastSavedAt(Date.now());
        await refreshProjectsList();
        await refreshStorageQuota();
        if (!silent) showToast('Project saved locally', 'success');
      } catch (err) {
        showToast(formatStorageError(err, 'save project to browser storage'), 'error');
      } finally {
        setIsSaving(false);
      }
    },
    [refreshProjectsList, refreshStorageQuota, showToast]
  );

  const createNewProject = useCallback(
    async (title = 'Untitled Project') => {
      setIsPlaying(false);
      setEditingSequenceId(null);
      const next = createDefaultProject(title);
      await saveProjectToDB(next);
      localStorage.setItem(LAST_PROJECT_KEY, next.id);
      dispatch({ type: 'LOAD_PROJECT', project: next });
      setCurrentTime(0);
      setLastSavedAt(Date.now());
      await refreshProjectsList();
      await refreshStorageQuota();
      showToast(`Created "${next.title}"`, 'success');
    },
    [refreshProjectsList, refreshStorageQuota, showToast]
  );

  const openProjectById = useCallback(
    async (projectId: string) => {
      setIsPlaying(false);
      setEditingSequenceId(null);
      const loaded = await loadProjectFromDB(projectId);
      if (!loaded) {
        showToast('Project not found in local storage', 'error');
        return;
      }
      localStorage.setItem(LAST_PROJECT_KEY, loaded.id);
      const { mergedAssets, missingCount } = reconcileMissingAssetsForProject(loaded, assetsRef.current);
      setAssets(mergedAssets);
      dispatch({ type: 'LOAD_PROJECT', project: loaded });
      setCurrentTime(0);
      setLastSavedAt(loaded.updatedAt);
      if (missingCount > 0) {
        showToast(
          `Opened "${loaded.title}" (${missingCount} missing media ${missingCount === 1 ? 'file' : 'files'} detected — relink in Media Library)`,
          'error'
        );
      } else {
        showToast(`Opened "${loaded.title}"`, 'info');
      }
    },
    [reconcileMissingAssetsForProject, showToast]
  );

  const duplicateProjectById = useCallback(
    async (projectId: string) => {
      const loaded = await loadProjectFromDB(projectId);
      if (!loaded) return;
      const now = Date.now();
      const copy: ProjectData = {
        ...structuredClone(loaded),
        id: generateId('proj'),
        title: `${loaded.title} (Copy)`,
        createdAt: now,
        updatedAt: now,
      };
      await saveProjectToDB(copy);
      await refreshProjectsList();
      showToast(`Duplicated "${loaded.title}"`, 'success');
    },
    [refreshProjectsList, showToast]
  );

  const deleteProjectById = useCallback(
    async (projectId: string) => {
      await deleteProjectFromDB(projectId);
      const updatedList = await listProjectsFromDB();
      setProjectsList(updatedList);
      await refreshStorageQuota();
      if (projectRef.current.id === projectId) {
        if (updatedList.length > 0) {
          await openProjectById(updatedList[0].id);
        } else {
          await createNewProject('Untitled Project');
        }
      }
      showToast('Project deleted', 'info');
    },
    [createNewProject, openProjectById, refreshStorageQuota, showToast]
  );

  const exportProjectZip = useCallback(async () => {
    try {
      showToast('Packaging .zip project backup with original media...', 'info');
      const result = await exportProjectZipBackup(projectRef.current, assetsRef.current);
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (result.missingAssetIds.length > 0) {
        showToast(
          `Exported ZIP (${result.bundledAssetCount} media files; ${result.missingAssetIds.length} missing files skipped)`,
          'info'
        );
      } else {
        showToast(
          `Exported ZIP backup (${result.bundledAssetCount} original media file${result.bundledAssetCount === 1 ? '' : 's'})`,
          'success'
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to export ZIP backup', 'error');
    }
  }, [showToast]);

  const importProjectJsonFile = useCallback(
    async (file: File) => {
      try {
        const imported = await parseImportedProjectJson(file);
        await saveProjectToDB(imported);
        localStorage.setItem(LAST_PROJECT_KEY, imported.id);
        const { mergedAssets, missingCount } = reconcileMissingAssetsForProject(imported, assetsRef.current);
        setAssets(mergedAssets);
        dispatch({ type: 'LOAD_PROJECT', project: imported });
        setCurrentTime(0);
        setLastSavedAt(imported.updatedAt);
        await refreshProjectsList();
        await refreshStorageQuota();
        if (missingCount > 0) {
          showToast(
            `Imported "${imported.title}". ${missingCount} media ${missingCount === 1 ? 'file is' : 'files are'} offline — relink in Media Library or import a .zip backup.`,
            'error'
          );
        } else {
          showToast(`Imported "${imported.title}"`, 'success');
        }
      } catch (err) {
        showToast(formatStorageError(err, 'import project file'), 'error');
      }
    },
    [reconcileMissingAssetsForProject, refreshProjectsList, refreshStorageQuota, showToast]
  );

  const importProjectZip = useCallback(
    async (file: File) => {
      try {
        showToast('Restoring project & original media from ZIP backup...', 'info');
        const restored = await importProjectZipBackup(file);

        for (const asset of restored.restoredAssets) {
          await saveAssetToDB(asset);
        }
        await saveProjectToDB(restored.project);
        localStorage.setItem(LAST_PROJECT_KEY, restored.project.id);

        setAssets((prev) => {
          const map = new Map(prev.map((a) => [a.id, a]));
          for (const asset of restored.restoredAssets) {
            const old = map.get(asset.id);
            if (old?.objectUrl) URL.revokeObjectURL(old.objectUrl);
            if (old?.proxyObjectUrl) URL.revokeObjectURL(old.proxyObjectUrl);
            map.set(asset.id, asset);
          }
          for (const missingPlaceholder of restored.missingAssets) {
            const existing = map.get(missingPlaceholder.id);
            if (!existing || existing.missing) {
              map.set(missingPlaceholder.id, missingPlaceholder);
            }
          }
          return Array.from(map.values());
        });

        dispatch({ type: 'LOAD_PROJECT', project: restored.project });
        setCurrentTime(0);
        setLastSavedAt(Date.now());
        await refreshProjectsList();
        await refreshStorageQuota();

        if (restored.missingAssetIds.length > 0) {
          showToast(
            `Restored "${restored.project.title}" + ${restored.restoredAssets.length} media files (${restored.missingAssetIds.length} missing — relink in Media Library).`,
            'info'
          );
        } else {
          showToast(
            `Restored "${restored.project.title}" with ${restored.restoredAssets.length} original media file${restored.restoredAssets.length === 1 ? '' : 's'}`,
            'success'
          );
        }
      } catch (err) {
        showToast(formatStorageError(err, 'restore ZIP backup'), 'error');
      }
    },
    [refreshProjectsList, refreshStorageQuota, showToast]
  );

  const restoreCloudProjectAssets = useCallback(
    async (manifest: CloudAssetManifestEntry[], token: string): Promise<number> => {
      if (!manifest || manifest.length === 0) return 0;
      let restoredCount = 0;
      const addedOrUpdated: MediaAsset[] = [];

      for (const entry of manifest) {
        const existing = assetsRef.current.find((a) => a.id === entry.assetId && !a.missing);
        if (existing) continue;

        const dl = await downloadCloudAssetBlob(entry.hash, token);
        if (!dl.ok || !dl.data) continue;

        const file = new File([dl.data.blob], entry.name || dl.data.name || 'cloud_media', {
          type: entry.mimeType || dl.data.mimeType || 'application/octet-stream',
        });
        try {
          const processed = await processImportedFile(file);
          const restored: MediaAsset = {
            ...processed,
            id: entry.assetId,
            hash: entry.hash,
          };
          await saveAssetToDB(restored);
          addedOrUpdated.push(restored);
          restoredCount += 1;
        } catch {
          // skip unreadable media payload
        }
      }

      if (addedOrUpdated.length > 0) {
        setAssets((prev) => {
          const map = new Map(prev.map((a) => [a.id, a]));
          for (const a of addedOrUpdated) map.set(a.id, a);
          return Array.from(map.values());
        });
      }

      return restoredCount;
    },
    []
  );

  const selectedClip = useMemo(
    () => history.project.clips.find((c) => c.id === history.selectedClipId) || null,
    [history.project.clips, history.selectedClipId]
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isInput) return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) dispatch({ type: 'REDO' });
        else dispatch({ type: 'UNDO' });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        dispatch({ type: 'REDO' });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentProject();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && history.selectedClipId) {
        e.preventDefault();
        dispatch({ type: 'DUPLICATE_CLIP', clipId: history.selectedClipId });
      } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && history.selectedClipId) {
        e.preventDefault();
        dispatch({ type: 'SPLIT_CLIP', clipId: history.selectedClipId, splitTime: currentTimeRef.current });
      } else if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        dispatch({ type: 'ADD_MARKER', time: currentTimeRef.current, label: `Marker ${(projectRef.current.markers?.length ?? 0) + 1}` });
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && history.selectedClipId) {
        e.preventDefault();
        dispatch({ type: 'DELETE_CLIP', clipId: history.selectedClipId, ripple: rippleDelete });
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlayhead(Math.max(0, currentTimeRef.current - (e.shiftKey ? 1 : 1 / history.project.canvas.fps)));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlayhead(currentTimeRef.current + (e.shiftKey ? 1 : 1 / history.project.canvas.fps));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [history.selectedClipId, history.project.canvas.fps, rippleDelete, saveCurrentProject, setPlayhead, togglePlay]);

  const value: EditorContextValue = {
    project: history.project,
    assets,
    selectedClip,
    selectedClipId: history.selectedClipId,
    multiSelectedClipIds,
    setMultiSelectedClipIds,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    isPlaying,
    currentTime,
    duration,
    timelineZoom,
    snapEnabled,
    rippleDelete,
    masterMuted,
    activeLeftTab,
    timelineToolMode,
    setTimelineToolMode,
    useProxies,
    setUseProxies,
    rendererPreference,
    setRendererPreference,
    gpuCapabilities,
    activeRendererBackend,
    setActiveRendererBackend,
    editingSequenceId,
    setEditingSequenceId,
    aiCommandLogs,
    isSaving,
    lastSavedAt,
    isBooting,
    storageQuota,
    missingAssetIds,
    refreshStorageQuota,
    toastMessage,
    projectsList,
    dispatch,
    setPlayhead,
    togglePlay,
    pausePlayback,
    setTimelineZoom,
    setSnapEnabled,
    setRippleDelete,
    setMasterMuted,
    setActiveLeftTab,
    importFiles,
    relinkAsset,
    generateProxy,
    deleteAsset,
    addAssetToTimeline,
    addTextPreset,
    addShapePreset,
    createAudioAssetFromBase64,
    createAudioAssetFromWavBase64,
    executeAICommands,
    captureTimelineFrameSamples,
    saveCurrentProject,
    createNewProject,
    openProjectById,
    duplicateProjectById,
    deleteProjectById,
    exportProjectZip,
    importProjectZip,
    importProjectJsonFile,
    refreshProjectsList,
    cloudAuthSession,
    setCloudAuthSession,
    restoreCloudProjectAssets,
    showToast,
  };

  return <EditorContext.Provider value={value}>{children}</EditorContext.Provider>;
};

export function useEditor(): EditorContextValue {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error('useEditor must be used within EditorProvider');
  return ctx;
}
