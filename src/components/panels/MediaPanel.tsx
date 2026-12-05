import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Film,
  Image as ImageIcon,
  Layers,
  Link2,
  Music,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import type { MediaAsset, MediaType } from '../../types/editor';
import {
  generateSampleImageFile,
  generateSampleVideoFile,
  generateSynthesizedAudioFile,
} from '../../utils/mediaProcessor';
import { formatFileSize, formatTimecode } from '../../utils/timecode';

export const MediaPanel: React.FC = () => {
  const {
    assets,
    storageQuota,
    missingAssetIds,
    importFiles,
    relinkAsset,
    generateProxy,
    deleteAsset,
    addAssetToTimeline,
    showToast,
  } = useEditor();

  const [filter, setFilter] = useState<'all' | MediaType>('all');
  const [isDragging, setIsDragging] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [proxyingAssetId, setProxyingAssetId] = useState<string | null>(null);
  const [relinkTargetId, setRelinkTargetId] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const relinkInputRef = useRef<HTMLInputElement>(null);
  const importAbortRef = useRef<AbortController | null>(null);

  const filteredAssets = useMemo(() => {
    if (filter === 'all') return assets;
    return assets.filter((a) => a.type === filter);
  }, [assets, filter]);

  const handleFiles = async (fileList: FileList | File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const controller = new AbortController();
    importAbortRef.current = controller;
    setIsImporting(true);
    try {
      await importFiles(fileList, controller.signal);
    } finally {
      setIsImporting(false);
      importAbortRef.current = null;
    }
  };

  const handleCancelImport = (e: React.MouseEvent) => {
    e.stopPropagation();
    importAbortRef.current?.abort();
  };

  const handleGenerateSamplePack = async () => {
    const controller = new AbortController();
    importAbortRef.current = controller;
    setIsImporting(true);
    try {
      const [videoFile, imageFile, audioFile] = await Promise.all([
        generateSampleVideoFile(),
        generateSampleImageFile(),
        generateSynthesizedAudioFile('ambient', 6),
      ]);
      if (!controller.signal.aborted) {
        await importFiles([videoFile, imageFile, audioFile], controller.signal);
      }
    } catch {
      showToast('Failed to generate sample media in this browser', 'error');
    } finally {
      setIsImporting(false);
      importAbortRef.current = null;
    }
  };

  const handleDragStart = (e: React.DragEvent, asset: MediaAsset) => {
    if (asset.missing) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData('application/x-clipforge-asset', asset.id);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleTriggerRelink = (assetId: string) => {
    setRelinkTargetId(assetId);
    relinkInputRef.current?.click();
  };

  const handleMakeProxy = async (assetId: string) => {
    setProxyingAssetId(assetId);
    try {
      await generateProxy(assetId);
    } finally {
      setProxyingAssetId(null);
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Media Library</h2>
        <span className="text-xs text-[#94A3B8] font-mono tabular-nums">{assets.length}</span>
      </div>

      {/* Hidden relink file picker */}
      <input
        ref={relinkInputRef}
        type="file"
        accept="video/*,image/*,audio/*"
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (file && relinkTargetId) {
            await relinkAsset(relinkTargetId, file);
          }
          setRelinkTargetId(null);
          e.target.value = '';
        }}
      />

      {/* Upload Dropzone */}
      <div className="p-3 border-b border-white/[0.08]">
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="video/*,image/*,audio/*"
          className="hidden"
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            if (!isImporting) inputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if (!isImporting && (e.key === 'Enter' || e.key === ' ')) inputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            handleFiles(e.dataTransfer.files);
          }}
          className={`rounded-lg border border-dashed p-3.5 text-center cursor-pointer transition-colors ${
            isDragging
              ? 'border-blue-500 bg-blue-500/10'
              : 'border-white/15 bg-[#0B0D11]/60 hover:border-white/30 hover:bg-[#181C25]/70'
          }`}
        >
          <Upload className="w-5 h-5 mx-auto mb-1.5 text-blue-400" />
          <p className="text-xs font-medium text-[#F1F3F5]">
            {isImporting ? 'Hashing & indexing media...' : 'Drop video, image, or audio'}
          </p>
          <p className="text-[11px] text-[#94A3B8] mt-0.5">
            MP4, WebM, MOV, PNG, JPG, MP3, WAV
          </p>
          {isImporting && (
            <button
              type="button"
              onClick={handleCancelImport}
              className="mt-2 inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-[11px] font-medium text-red-200"
            >
              <X className="w-3 h-3" />
              <span>Cancel Import</span>
            </button>
          )}
        </div>
      </div>

      {/* Filter Segmented Control */}
      <div className="px-3 pt-2.5 pb-2 flex items-center gap-1">
        {(['all', 'video', 'image', 'audio'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setFilter(tab)}
            className={`flex-1 py-1.5 rounded text-xs font-medium capitalize transition-colors whitespace-nowrap ${
              filter === tab
                ? 'bg-[#181C25] text-[#F1F3F5] border border-white/10'
                : 'text-[#94A3B8] hover:text-[#F1F3F5]'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Missing Asset Alert */}
      {missingAssetIds.length > 0 && (
        <div className="mx-3 mb-2 p-2 rounded bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          <span>
            {missingAssetIds.length} offline project file{missingAssetIds.length === 1 ? '' : 's'} detected — click Relink below or restore a ZIP backup.
          </span>
        </div>
      )}

      {/* Assets Grid */}
      <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-2">
        {filteredAssets.length === 0 ? (
          <div className="py-8 px-3 text-center">
            <p className="text-xs font-medium text-[#CBD5E1]">
              {assets.length === 0 ? 'No media imported yet' : `No ${filter} files in library`}
            </p>
            <p className="text-[11px] text-[#94A3B8] mt-1 leading-relaxed">
              Import files from your device or generate a local sample pack to test editing right away.
            </p>
            {assets.length === 0 && (
              <button
                type="button"
                onClick={handleGenerateSamplePack}
                disabled={isImporting}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#F1F3F5] transition-colors disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5 text-blue-400" />
                <span>{isImporting ? 'Generating...' : 'Create Sample Pack'}</span>
              </button>
            )}
          </div>
        ) : (
          filteredAssets.map((asset) => {
            const isProxying = proxyingAssetId === asset.id;
            return (
              <div
                key={asset.id}
                draggable={!asset.missing}
                onDragStart={(e) => handleDragStart(e, asset)}
                className={`group rounded-md border p-2 flex items-center gap-2.5 transition-colors ${
                  asset.missing
                    ? 'bg-red-950/20 border-red-500/35'
                    : 'bg-[#181C25] border-white/[0.07] hover:border-white/20 cursor-grab active:cursor-grabbing'
                }`}
              >
                {/* Thumbnail */}
                <div className="w-16 h-11 rounded bg-[#0B0D11] border border-white/[0.06] overflow-hidden shrink-0 flex items-center justify-center relative">
                  {asset.thumbnailUrl && !asset.missing ? (
                    <img
                      src={asset.thumbnailUrl}
                      alt={asset.name}
                      className="w-full h-full object-cover"
                      referrerPolicy="no-referrer"
                    />
                  ) : asset.missing ? (
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                  ) : asset.type === 'audio' ? (
                    <Music className="w-4 h-4 text-emerald-400" />
                  ) : asset.type === 'video' ? (
                    <Film className="w-4 h-4 text-indigo-400" />
                  ) : (
                    <ImageIcon className="w-4 h-4 text-sky-400" />
                  )}
                  {asset.proxyWidth && !asset.missing && (
                    <span className="absolute bottom-0.5 right-0.5 px-1 py-px rounded bg-blue-600/90 text-[9px] font-mono text-white leading-none">
                      PXY
                    </span>
                  )}
                </div>

                {/* Metadata */}
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-[#F1F3F5] truncate" title={asset.name}>
                    {asset.name}
                  </p>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#94A3B8] font-mono mt-0.5 truncate">
                    {asset.missing ? (
                      <span className="text-amber-300 font-sans">Media offline · relink</span>
                    ) : (
                      <>
                        {asset.type !== 'image' && <span>{formatTimecode(asset.duration)}</span>}
                        {asset.width > 0 && (
                          <>
                            {asset.type !== 'image' && <span aria-hidden="true">·</span>}
                            <span>{asset.width}×{asset.height}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>{formatFileSize(asset.size)}</span>
                      </>
                    )}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-1 shrink-0">
                  {asset.missing ? (
                    <button
                      type="button"
                      onClick={() => handleTriggerRelink(asset.id)}
                      title="Relink missing media file"
                      aria-label={`Relink ${asset.name}`}
                      className="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500 text-amber-200 hover:text-black text-[11px] font-medium inline-flex items-center gap-1 transition-colors"
                    >
                      <Link2 className="w-3 h-3" />
                      <span>Relink</span>
                    </button>
                  ) : (
                    <>
                      {(asset.type === 'video' || asset.type === 'image') && !asset.proxyWidth && (
                        <button
                          type="button"
                          disabled={isProxying}
                          onClick={() => handleMakeProxy(asset.id)}
                          title="Generate 640p editing proxy"
                          aria-label={`Generate proxy for ${asset.name}`}
                          className="p-1.5 rounded text-[#94A3B8] hover:text-blue-300 hover:bg-blue-500/15 disabled:opacity-40 transition-colors"
                        >
                          <Layers className={`w-3.5 h-3.5 ${isProxying ? 'animate-pulse text-blue-400' : ''}`} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => addAssetToTimeline(asset)}
                        title="Add to timeline"
                        aria-label={`Add ${asset.name} to timeline`}
                        className="p-1.5 rounded bg-blue-600/20 hover:bg-blue-600 text-blue-300 hover:text-white transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => deleteAsset(asset.id)}
                    title="Remove from library"
                    aria-label={`Delete ${asset.name}`}
                    className="p-1.5 rounded text-[#94A3B8] hover:text-red-400 hover:bg-red-500/10 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer Quota Strip */}
      {storageQuota && (
        <div
          className={`px-3 py-2 border-t border-white/[0.08] flex items-center justify-between text-[11px] font-mono ${
            storageQuota.level === 'critical'
              ? 'bg-red-950/40 text-red-300'
              : storageQuota.level === 'warning'
              ? 'bg-amber-950/30 text-amber-300'
              : 'bg-[#0B0D11]/70 text-[#94A3B8]'
          }`}
          title={
            storageQuota.level !== 'ok'
              ? 'Local browser storage is nearly full — export a .zip backup and remove unused media'
              : 'Local IndexedDB storage usage'
          }
        >
          <span>
            {storageQuota.level === 'critical'
              ? 'Storage Critical'
              : storageQuota.level === 'warning'
              ? 'Storage Warning'
              : 'Local Storage'}
          </span>
          <span>
            {storageQuota.usedMB} / {storageQuota.quotaMB} MB ({storageQuota.percentUsed}%)
          </span>
        </div>
      )}
    </div>
  );
};
