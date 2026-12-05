import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Cpu, Download, Film, X } from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import {
  computeExportDimensions,
  detectExportCapabilities,
  exportProjectVideo,
  type ExportCapabilities,
  type ExportFormat,
  type ExportProgress,
  type ExportQuality,
  type ExportResolution,
  type ExportResult,
} from '../../utils/exporter';
import { formatFileSize, formatTimecode } from '../../utils/timecode';

interface ExportModalProps {
  open: boolean;
  onClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({ open, onClose }) => {
  const { project, assets, duration, pausePlayback, rendererPreference } = useEditor();

  const [format, setFormat] = useState<ExportFormat>('mp4');
  const [resolution, setResolution] = useState<ExportResolution>('native');
  const [fps, setFps] = useState<24 | 30 | 60>(project.canvas.fps);
  const [quality, setQuality] = useState<ExportQuality>('high');
  const [capabilities, setCapabilities] = useState<ExportCapabilities | null>(null);

  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const outDims = useMemo(
    () => computeExportDimensions(project, resolution),
    [project, resolution]
  );

  useEffect(() => {
    if (!open) return;
    setFps(project.canvas.fps);
    let cancelled = false;
    detectExportCapabilities(outDims.width, outDims.height, fps).then((caps) => {
      if (!cancelled) setCapabilities(caps);
    });
    return () => {
      cancelled = true;
    };
  }, [open, outDims.width, outDims.height, fps, project.canvas.fps]);

  useEffect(() => {
    return () => {
      if (resultUrl) URL.revokeObjectURL(resultUrl);
    };
  }, [resultUrl]);

  if (!open) return null;

  const handleStartExport = async () => {
    pausePlayback();
    setErrorMsg(null);
    if (resultUrl) {
      URL.revokeObjectURL(resultUrl);
      setResultUrl(null);
    }
    setResult(null);
    setIsExporting(true);
    setProgress({ phase: 'preparing', percent: 2, message: 'Initializing export engine...' });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await exportProjectVideo(
        project,
        assets,
        { format, resolution, fps, quality, rendererPreference },
        (p) => setProgress(p),
        controller.signal
      );
      const url = URL.createObjectURL(res.blob);
      setResult(res);
      setResultUrl(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Export failed';
      if (msg !== 'Export cancelled') {
        setErrorMsg(msg);
      }
      setProgress(null);
    } finally {
      setIsExporting(false);
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    if (isExporting && abortRef.current) {
      abortRef.current.abort();
      setIsExporting(false);
      setProgress(null);
    } else {
      onClose();
    }
  };

  const triggerDownload = () => {
    if (!resultUrl || !result) return;
    const a = document.createElement('a');
    a.href = resultUrl;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const formatEta = (sec?: number) => {
    if (sec === undefined || sec <= 0) return '';
    if (sec < 60) return `~${sec}s remaining`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `~${m}m ${s}s remaining`;
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-lg rounded-lg bg-[#12151C] border border-white/15 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Film className="w-4 h-4 text-blue-400" />
            <h2 id="export-modal-title" className="text-sm font-semibold text-[#F1F3F5]">
              Export Video
            </h2>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            aria-label="Close export modal"
            className="p-1 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.08]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {!result ? (
            <>
              {/* Project Summary Strip */}
              <div className="px-3.5 py-2.5 rounded-md bg-[#0B0D11] border border-white/[0.08] flex items-center justify-between text-xs">
                <span className="text-[#CBD5E1] font-medium truncate max-w-[200px]">
                  {project.title}
                </span>
                <span className="font-mono text-[#94A3B8]">
                  {outDims.width}×{outDims.height} · {formatTimecode(duration)}
                </span>
              </div>

              {/* Format & Resolution */}
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-xs font-medium text-[#94A3B8] block mb-1.5">Format</span>
                  <select
                    value={format}
                    disabled={isExporting}
                    onChange={(e) => setFormat(e.target.value as ExportFormat)}
                    className="w-full rounded-md bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                  >
                    <option value="mp4">MP4 (H.264 / AAC)</option>
                    <option value="webm">WebM (VP9 / Opus)</option>
                  </select>
                </label>

                <label className="block">
                  <span className="text-xs font-medium text-[#94A3B8] block mb-1.5">Resolution</span>
                  <select
                    value={resolution}
                    disabled={isExporting}
                    onChange={(e) => setResolution(e.target.value as ExportResolution)}
                    className="w-full rounded-md bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                  >
                    <option value="native">Project Native ({project.canvas.width}×{project.canvas.height})</option>
                    <option value="720p">720p HD (Fast)</option>
                    <option value="1080p">1080p Full HD</option>
                    <option value="1440p">1440p QHD</option>
                    <option value="4k">4K UHD (2160p)</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-xs font-medium text-[#94A3B8] block mb-1.5">Frame Rate</span>
                  <select
                    value={fps}
                    disabled={isExporting}
                    onChange={(e) => setFps(Number(e.target.value) as 24 | 30 | 60)}
                    className="w-full rounded-md bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs font-mono text-[#F1F3F5] outline-none"
                  >
                    <option value={24}>24 fps</option>
                    <option value={30}>30 fps</option>
                    <option value={60}>60 fps</option>
                  </select>
                </label>

                <label className="block">
                  <span className="text-xs font-medium text-[#94A3B8] block mb-1.5">Bitrate Quality</span>
                  <select
                    value={quality}
                    disabled={isExporting}
                    onChange={(e) => setQuality(e.target.value as ExportQuality)}
                    className="w-full rounded-md bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                  >
                    <option value="standard">Standard (Compact)</option>
                    <option value="high">High (Recommended)</option>
                    <option value="studio">Studio (Master)</option>
                  </select>
                </label>
              </div>

              {/* Hardware Capability Readout */}
              {capabilities && (
                <div className="px-3 py-2 rounded-md bg-[#0B0D11] border border-white/[0.08] flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1.5 text-[#94A3B8]">
                    <Cpu className="w-3.5 h-3.5 text-blue-400" />
                    <span>Encoder Pipeline</span>
                  </span>
                  <span className="font-mono text-[#CBD5E1]">
                    {format === 'mp4' && capabilities.webcodecsVideo
                      ? `WebCodecs (${capabilities.matchedH264Codec}${capabilities.webcodecsAudio ? ' + AAC' : ''})`
                      : capabilities.webmVp9
                        ? 'MediaRecorder VP9/Opus'
                        : capabilities.webmVp8
                          ? 'MediaRecorder VP8/Opus'
                          : 'Unavailable'}
                  </span>
                </div>
              )}

              {/* Honest Browser Capability Notice */}
              {format === 'mp4' && capabilities && !capabilities.webcodecsVideo && (
                <div className="p-3 rounded-md bg-amber-500/10 border border-amber-500/30 flex items-start gap-2.5 text-xs text-amber-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <p>
                    WebCodecs H.264 hardware encoding is unavailable for {outDims.width}×{outDims.height} @ {fps}fps in this browser. ClipForge Studio will fall back to local WebM encoding via MediaRecorder.
                  </p>
                </div>
              )}

              {/* Progress Bar */}
              {isExporting && progress && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#CBD5E1]">{progress.message}</span>
                    <div className="flex items-center gap-2">
                      {progress.etaSeconds !== undefined && progress.etaSeconds > 0 && (
                        <span className="font-mono text-[11px] text-[#94A3B8]">
                          {formatEta(progress.etaSeconds)}
                        </span>
                      )}
                      <span className="font-mono text-blue-400 font-medium">{progress.percent}%</span>
                    </div>
                  </div>
                  <div className="h-2 w-full rounded-full bg-[#0B0D11] overflow-hidden border border-white/[0.06]">
                    <div
                      className="h-full bg-blue-600 transition-all duration-150"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {errorMsg && (
                <div className="p-3 rounded-md bg-red-500/10 border border-red-500/30 flex items-start gap-2 text-xs text-red-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </>
          ) : (
            /* Completed Video Preview & Download */
            <div className="space-y-4">
              <div className="p-3 rounded-md bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>
                    Rendered {result.width}×{result.height} ({result.engine === 'webcodecs-mp4' ? 'MP4' : 'WebM'})
                  </span>
                </div>
                <span className="font-mono text-emerald-300">{formatFileSize(result.blob.size)}</span>
              </div>

              {resultUrl && (
                <div className="rounded-md overflow-hidden bg-black border border-white/10">
                  <video
                    src={resultUrl}
                    controls
                    className="w-full max-h-64 object-contain mx-auto"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-[#0E1117] border-t border-white/[0.08] flex items-center justify-end gap-2.5">
          {!result ? (
            <>
              <button
                type="button"
                onClick={handleCancel}
                className="px-3.5 py-2 rounded-md border border-white/10 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.06]"
              >
                {isExporting ? 'Cancel Render' : 'Close'}
              </button>
              <button
                type="button"
                disabled={isExporting || duration <= 0 || capabilities?.recommendedEngine === 'unsupported'}
                onClick={handleStartExport}
                className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isExporting ? 'Rendering...' : 'Render & Export'}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setResult(null)}
                className="px-3.5 py-2 rounded-md border border-white/10 text-xs font-medium text-[#CBD5E1] hover:bg-white/[0.06]"
              >
                Export Another
              </button>
              <button
                type="button"
                onClick={triggerDownload}
                className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download {result.filename}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
