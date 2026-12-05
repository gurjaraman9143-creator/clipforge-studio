import React, { useEffect, useState } from 'react';
import { Cpu, HardDrive, Keyboard, Layers, X } from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import type { RendererBackendPreference } from '../../types/editor';
import { estimateStorageUsage } from '../../utils/storage';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS = [
  { keys: 'Space', action: 'Play / Pause preview' },
  { keys: 'S', action: 'Split clip at playhead' },
  { keys: 'M', action: 'Add timeline marker at playhead' },
  { keys: 'Del / Backspace', action: 'Delete selected clip' },
  { keys: 'Ctrl / Cmd + D', action: 'Duplicate selected clip' },
  { keys: 'Ctrl / Cmd + Z', action: 'Undo edit' },
  { keys: 'Ctrl / Cmd + Shift + Z', action: 'Redo edit' },
  { keys: 'Ctrl / Cmd + S', action: 'Save project to IndexedDB' },
  { keys: 'Left / Right Arrow', action: 'Step 1 frame (Shift: 1 second)' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose }) => {
  const {
    rendererPreference,
    setRendererPreference,
    gpuCapabilities,
    activeRendererBackend,
    useProxies,
    setUseProxies,
  } = useEditor();

  const [storage, setStorage] = useState<{ usedMB: number; quotaMB: number } | null>(null);

  useEffect(() => {
    if (open) {
      estimateStorageUsage().then(setStorage);
    }
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-lg rounded-lg bg-[#12151C] border border-white/15 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <h2 id="settings-modal-title" className="text-sm font-semibold text-[#F1F3F5]">
            Studio Settings & Shortcuts
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings modal"
            className="p-1 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.08]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[80vh] overflow-y-auto">
          {/* Hybrid GPU Rendering Engine */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#F1F3F5]">
                <Cpu className="w-4 h-4 text-blue-400" />
                <span>Hybrid Rendering Engine</span>
              </div>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-blue-600/15 border border-blue-500/30 text-blue-300 uppercase">
                Active: {activeRendererBackend}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
              <div className="px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/[0.07] flex items-center justify-between">
                <span className="text-[#94A3B8]">WebGPU</span>
                <span className={gpuCapabilities.webgpu ? 'text-emerald-400' : 'text-[#64748B]'}>
                  {gpuCapabilities.webgpu ? 'Ready' : 'N/A'}
                </span>
              </div>
              <div className="px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/[0.07] flex items-center justify-between">
                <span className="text-[#94A3B8]">WebGL2</span>
                <span className={gpuCapabilities.webgl2 ? 'text-emerald-400' : 'text-[#64748B]'}>
                  {gpuCapabilities.webgl2 ? 'Ready' : 'N/A'}
                </span>
              </div>
              <div className="px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/[0.07] flex items-center justify-between">
                <span className="text-[#94A3B8]">Canvas2D</span>
                <span className="text-emerald-400">Ready</span>
              </div>
            </div>

            {gpuCapabilities.adapterInfo && (
              <p className="text-[11px] font-mono text-[#64748B] truncate" title={gpuCapabilities.adapterInfo}>
                Adapter: {gpuCapabilities.adapterInfo}
              </p>
            )}

            <label className="block">
              <span className="text-[11px] text-[#94A3B8] block mb-1">Backend Preference</span>
              <select
                value={rendererPreference}
                onChange={(e) => setRendererPreference(e.target.value as RendererBackendPreference)}
                className="w-full rounded-md bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
              >
                <option value="auto">Auto (WebGPU → WebGL2 → Canvas 2D)</option>
                <option value="webgpu" disabled={!gpuCapabilities.webgpu}>
                  WebGPU {!gpuCapabilities.webgpu ? '(Unavailable)' : ''}
                </option>
                <option value="webgl2" disabled={!gpuCapabilities.webgl2}>
                  WebGL2 {!gpuCapabilities.webgl2 ? '(Unavailable)' : ''}
                </option>
                <option value="canvas2d">Canvas 2D (Compatibility)</option>
              </select>
            </label>
          </section>

          {/* Proxy Editing */}
          <section className="space-y-2 pt-3 border-t border-white/[0.08]">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#F1F3F5]">
                <Layers className="w-4 h-4 text-blue-400" />
                <span>Proxy Playback Mode</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={useProxies}
                onClick={() => setUseProxies(!useProxies)}
                className={`px-2.5 py-1 rounded text-[11px] font-medium border transition-colors ${
                  useProxies
                    ? 'bg-blue-600/20 border-blue-500/50 text-blue-200'
                    : 'bg-[#0B0D11] border-white/10 text-[#94A3B8]'
                }`}
              >
                {useProxies ? 'Proxies On' : 'Original Media'}
              </button>
            </div>
            <p className="text-[11px] text-[#94A3B8] leading-relaxed">
              Uses 640p proxy clips during timeline scrubbing when generated in Media Library. Final exports always render from full-resolution originals.
            </p>
          </section>

          {/* Local Processing & Storage */}
          <section className="space-y-2 pt-3 border-t border-white/[0.08]">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#F1F3F5]">
              <HardDrive className="w-4 h-4 text-blue-400" />
              <span>Local Browser Storage</span>
            </div>
            <p className="text-[11px] text-[#94A3B8] leading-relaxed">
              Projects, versions, and imported media persist locally in IndexedDB. AI requests route through secure server APIs without exposing credentials in the browser.
            </p>
            {storage && (
              <div className="p-2.5 rounded bg-[#0B0D11] border border-white/[0.08] flex justify-between text-xs font-mono">
                <span className="text-[#94A3B8]">Storage Used</span>
                <span className="text-[#F1F3F5]">
                  {storage.usedMB} MB / {storage.quotaMB} MB
                </span>
              </div>
            )}
          </section>

          {/* Keyboard Shortcuts */}
          <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#F1F3F5]">
              <Keyboard className="w-4 h-4 text-blue-400" />
              <span>Keyboard Shortcuts</span>
            </div>
            <div className="space-y-1.5">
              {SHORTCUTS.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center justify-between text-xs py-1 border-b border-white/[0.04] last:border-0"
                >
                  <span className="text-[#CBD5E1]">{item.action}</span>
                  <kbd className="px-2 py-0.5 rounded bg-[#181C25] border border-white/10 font-mono text-[11px] text-[#94A3B8]">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
