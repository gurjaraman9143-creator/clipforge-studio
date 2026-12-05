import React, { useRef, useState } from 'react';
import {
  Copy,
  Crosshair,
  FlipHorizontal,
  FlipVertical,
  Layers,
  RotateCcw,
  Sliders,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEditor } from '../state/EditorContext';
import { computeFitDimensions } from '../state/editorReducer';
import type {
  KeyframeEasing,
  KeyframeProperty,
  ShapeKind,
  SpeedRampPoint,
  TextAnimationPreset,
  TimelineClip,
  TransitionType,
} from '../types/editor';
import { createDefaultAudioChain, createDefaultMasterAudio } from '../utils/migrations';
import { remapTrackedKeyframesToOverlay, trackRegionAcrossVideo } from '../utils/motionTracker';
import { clamp, formatTimecode, generateId } from '../utils/timecode';
import { AudioFxSection } from './inspector/AudioFxSection';
import { ColorGradingSection } from './inspector/ColorGradingSection';
import { KeyframeControl } from './inspector/KeyframeControl';

const FONT_OPTIONS = [
  'Plus Jakarta Sans',
  'DM Sans',
  'JetBrains Mono',
  'Georgia',
  'Arial',
  'Impact',
];

const TRANSITION_OPTIONS: { value: TransitionType; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'fade', label: 'Fade' },
  { value: 'cross-dissolve', label: 'Cross Dissolve' },
  { value: 'dissolve-blur', label: 'Blur Dissolve' },
  { value: 'whip-pan', label: 'Whip Pan' },
  { value: 'flash-cut', label: 'Flash Cut' },
  { value: 'spin-in', label: 'Spin In' },
  { value: 'wipe-left', label: 'Wipe Left' },
  { value: 'wipe-up', label: 'Wipe Up' },
  { value: 'slide-left', label: 'Slide Horizontal' },
  { value: 'slide-up', label: 'Slide Vertical' },
  { value: 'zoom', label: 'Zoom' },
];

const TEXT_ANIMATION_OPTIONS: { value: TextAnimationPreset; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'typewriter', label: 'Typewriter Reveal' },
  { value: 'slide-reveal', label: 'Slide Up Reveal' },
  { value: 'kinetic-pop', label: 'Kinetic Pop' },
  { value: 'glitch-in', label: 'Glitch In' },
  { value: 'logo-spin', label: 'Spin & Scale' },
];

const SPEED_RAMP_PRESETS: { id: string; label: string; points: SpeedRampPoint[] }[] = [
  { id: 'flat', label: 'Constant', points: [] },
  {
    id: 'hero',
    label: 'Hero Slow-Mo',
    points: [
      { id: 'sr1', progress: 0, speed: 2.0 },
      { id: 'sr2', progress: 0.3, speed: 0.45 },
      { id: 'sr3', progress: 0.7, speed: 0.45 },
      { id: 'sr4', progress: 1.0, speed: 2.0 },
    ],
  },
  {
    id: 'ramp-in',
    label: 'Ease In',
    points: [
      { id: 'sr1', progress: 0, speed: 0.4 },
      { id: 'sr2', progress: 0.45, speed: 1.2 },
      { id: 'sr3', progress: 1.0, speed: 1.8 },
    ],
  },
  {
    id: 'flash-out',
    label: 'Speed Out',
    points: [
      { id: 'sr1', progress: 0, speed: 1.0 },
      { id: 'sr2', progress: 0.65, speed: 1.0 },
      { id: 'sr3', progress: 1.0, speed: 3.0 },
    ],
  },
];

interface InspectorPanelProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  mobileOpen = false,
  onCloseMobile,
}) => {
  const {
    project,
    selectedClip,
    assets,
    duration,
    currentTime,
    rippleDelete,
    dispatch,
    setActiveLeftTab,
    setPlayhead,
    setEditingSequenceId,
    showToast,
  } = useEditor();
  const [subTab, setSubTab] = useState<'main' | 'adjust' | 'timing'>('main');
  const [trackRoiX, setTrackRoiX] = useState(0.5);
  const [trackRoiY, setTrackRoiY] = useState(0.45);
  const [trackBusy, setTrackBusy] = useState(false);
  const [trackProgress, setTrackProgress] = useState(0);
  const [attachTargetId, setAttachTargetId] = useState('');
  const trackAbortRef = useRef<AbortController | null>(null);

  const asideCls = `${
    mobileOpen ? 'fixed inset-y-12 right-0 z-40 flex' : 'hidden lg:flex'
  } w-80 bg-[#12151C] border-l border-white/[0.08] flex-col shrink-0 overflow-hidden shadow-2xl lg:shadow-none`;

  const masterAudio = project.masterAudio ?? createDefaultMasterAudio();

  if (!selectedClip) {
    return (
      <aside className={`${asideCls} overflow-y-auto`}>
        <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#F1F3F5]">Inspector</h2>
          {mobileOpen && onCloseMobile && (
            <button type="button" onClick={onCloseMobile} className="lg:hidden text-xs text-[#94A3B8]">
              Close
            </button>
          )}
        </div>

        <div className="p-4 space-y-5">
          <div className="p-3.5 rounded-md bg-[#181C25] border border-white/[0.07] space-y-2.5">
            <h3 className="text-xs font-semibold text-[#F1F3F5]">Project Overview</h3>
            <dl className="space-y-1.5 text-xs">
              <div className="flex justify-between">
                <dt className="text-[#94A3B8]">Canvas</dt>
                <dd className="font-mono text-[#F1F3F5]">
                  {project.canvas.width}×{project.canvas.height} ({project.canvas.preset})
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-[#94A3B8]">Frame Rate</dt>
                <dd className="font-mono text-[#F1F3F5]">{project.canvas.fps} fps</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-[#94A3B8]">Duration</dt>
                <dd className="font-mono text-[#F1F3F5]">{formatTimecode(duration)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-[#94A3B8]">Timeline Clips</dt>
                <dd className="font-mono text-[#F1F3F5]">{project.clips.length}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-[#94A3B8]">Markers</dt>
                <dd className="font-mono text-[#F1F3F5]">{project.markers?.length ?? 0}</dd>
              </div>
            </dl>
            <button
              type="button"
              onClick={() => setActiveLeftTab('canvas')}
              className="w-full mt-2 py-1.5 rounded bg-[#0B0D11] hover:bg-white/[0.06] border border-white/10 text-xs font-medium text-[#CBD5E1] transition-colors"
            >
              Configure Canvas
            </button>
          </div>

          {/* Master Audio Bus Controls */}
          <div className="p-3.5 rounded-md bg-[#181C25] border border-white/[0.07] space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#F1F3F5]">Master Audio Bus</h3>
              <button
                type="button"
                onClick={() =>
                  dispatch({ type: 'UPDATE_MASTER_AUDIO', patch: { muted: !masterAudio.muted } })
                }
                className="text-[11px] text-[#CBD5E1] hover:text-white"
              >
                {masterAudio.muted ? 'Muted' : 'Active'}
              </button>
            </div>
            <label className="block">
              <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                <span>Master Output Gain</span>
                <span className="font-mono">{masterAudio.gain}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={200}
                value={masterAudio.gain}
                onChange={(e) =>
                  dispatch({ type: 'UPDATE_MASTER_AUDIO', patch: { gain: Number(e.target.value) } })
                }
                className="w-full studio-slider"
              />
            </label>
            <AudioFxSection
              title="Master Bus EQ & Dynamics"
              showDucking={false}
              config={{
                ...createDefaultAudioChain(),
                eqLow: masterAudio.eqLow,
                eqMid: masterAudio.eqMid,
                eqHigh: masterAudio.eqHigh,
                compressorEnabled: masterAudio.compressorEnabled,
                limiterEnabled: masterAudio.limiterEnabled,
              }}
              onChange={(patch) =>
                dispatch({
                  type: 'UPDATE_MASTER_AUDIO',
                  patch: {
                    eqLow: patch.eqLow ?? masterAudio.eqLow,
                    eqMid: patch.eqMid ?? masterAudio.eqMid,
                    eqHigh: patch.eqHigh ?? masterAudio.eqHigh,
                    compressorEnabled: patch.compressorEnabled ?? masterAudio.compressorEnabled,
                    limiterEnabled: patch.limiterEnabled ?? masterAudio.limiterEnabled,
                  },
                })
              }
            />
          </div>

          <div className="text-xs text-[#64748B] leading-relaxed flex items-start gap-2">
            <Sliders className="w-4 h-4 shrink-0 mt-0.5 text-[#475569]" />
            <p>
              Select any clip in the timeline or canvas to edit keyframes, RGB color wheels, tone curves, LUTs, chroma key, masks, speed ramps, and audio FX.
            </p>
          </div>
        </div>
      </aside>
    );
  }

  const asset = selectedClip.assetId ? assets.find((a) => a.id === selectedClip.assetId) : undefined;
  const clipTrack = project.tracks.find((t) => t.id === selectedClip.trackId);
  const isVisual = selectedClip.type !== 'audio';
  const hasAudio = selectedClip.type === 'audio' || selectedClip.type === 'video';
  const canCrop = selectedClip.type === 'video' || selectedClip.type === 'image';

  const updateClip = (patch: Partial<TimelineClip>, pushHistory = true) => {
    dispatch({ type: 'UPDATE_CLIP', clipId: selectedClip.id, patch, pushHistory });
  };

  const handleFitToCanvas = () => {
    const natW = asset?.width || selectedClip.transform.width;
    const natH = asset?.height || selectedClip.transform.height;
    const fit = computeFitDimensions(natW, natH, project.canvas.width, project.canvas.height);
    updateClip({
      transform: {
        ...selectedClip.transform,
        x: 0,
        y: 0,
        scale: 1,
        rotation: 0,
        width: fit.width,
        height: fit.height,
      },
    });
  };

  const handleSpeedChange = (newSpeed: number) => {
    const safeSpeed = clamp(newSpeed, 0.25, 4);
    if (selectedClip.type === 'video' || selectedClip.type === 'audio') {
      const sourceSpan = selectedClip.duration * (selectedClip.speed || 1);
      const maxSpan = Math.max(0.2, selectedClip.sourceDuration - selectedClip.trimStart);
      const clampedSpan = Math.min(sourceSpan, maxSpan);
      const newDuration = Math.max(0.2, Math.round((clampedSpan / safeSpeed) * 100) / 100);
      updateClip({ speed: safeSpeed, duration: newDuration });
    } else {
      updateClip({ speed: safeSpeed });
    }
  };

  const upsertKf = (
    property: KeyframeProperty,
    time: number,
    value: number,
    easing: KeyframeEasing,
    bezier?: [number, number, number, number]
  ) => {
    dispatch({
      type: 'UPSERT_KEYFRAME',
      clipId: selectedClip.id,
      property,
      time,
      value,
      easing,
      bezier,
    });
  };

  const overlayAttachCandidates = project.clips.filter(
    (c) => c.id !== selectedClip.id && (c.type === 'text' || c.type === 'shape' || c.type === 'image')
  );

  const handleRunMotionTrack = async () => {
    if (selectedClip.type !== 'video' || !asset?.objectUrl) {
      showToast('Select a loaded video clip to run local motion tracking', 'error');
      return;
    }
    trackAbortRef.current?.abort();
    const ctrl = new AbortController();
    trackAbortRef.current = ctrl;
    setTrackBusy(true);
    setTrackProgress(0);
    try {
      const result = await trackRegionAcrossVideo(
        asset.objectUrl,
        selectedClip,
        { cx: trackRoiX, cy: trackRoiY, w: 0.16, h: 0.16 },
        project,
        8,
        setTrackProgress,
        ctrl.signal
      );
      dispatch({
        type: 'APPLY_MOTION_TRACK_KEYFRAMES',
        clipId: selectedClip.id,
        keyframes: result.keyframes,
        sourceClipId: selectedClip.id,
      });
      showToast(
        `Tracked ${result.samples.length} frames (confidence ${Math.round(result.averageConfidence * 100)}%)`,
        'success'
      );
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        showToast(err instanceof Error ? err.message : 'Motion tracking failed', 'error');
      }
    } finally {
      setTrackBusy(false);
    }
  };

  const handleAttachTrackedPath = () => {
    const target = overlayAttachCandidates.find((c) => c.id === attachTargetId) ?? overlayAttachCandidates[0];
    if (!target) {
      showToast('Add a text, shape, or image overlay clip first to attach tracking', 'info');
      return;
    }
    const mapped = remapTrackedKeyframesToOverlay(selectedClip, target);
    if (mapped.length === 0) {
      showToast('Run Track Motion first or ensure overlay overlaps this clip', 'info');
      return;
    }
    dispatch({
      type: 'APPLY_MOTION_TRACK_KEYFRAMES',
      clipId: target.id,
      keyframes: mapped,
      sourceClipId: selectedClip.id,
    });
    showToast(`Attached motion path to "${target.name}"`, 'success');
  };

  const deleteKf = (keyframeId: string) => {
    dispatch({ type: 'DELETE_KEYFRAME', clipId: selectedClip.id, keyframeId });
  };

  return (
    <aside className={asideCls}>
      {/* Header */}
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[#F1F3F5] truncate">{selectedClip.name}</h2>
          <p className="text-[11px] text-[#94A3B8] capitalize">
            {selectedClip.type} clip · {formatTimecode(selectedClip.duration)}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => dispatch({ type: 'DUPLICATE_CLIP', clipId: selectedClip.id })}
            title="Duplicate clip (Ctrl+D)"
            aria-label="Duplicate clip"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.07] transition-colors"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => dispatch({ type: 'DELETE_CLIP', clipId: selectedClip.id, ripple: rippleDelete })}
            title="Delete clip (Del)"
            aria-label="Delete clip"
            className="p-1.5 rounded text-[#94A3B8] hover:text-red-400 hover:bg-red-500/10 transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Sub-navigation tabs */}
      <div className="px-3 py-2 border-b border-white/[0.08] flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={() => setSubTab('main')}
          className={`flex-1 py-1.5 rounded text-xs font-medium transition-colors ${
            subTab === 'main' ? 'bg-[#181C25] text-white border border-white/10' : 'text-[#94A3B8] hover:text-white'
          }`}
        >
          {selectedClip.type === 'text' ? 'Text' : selectedClip.type === 'audio' ? 'Audio' : 'Transform'}
        </button>
        {isVisual && (
          <button
            type="button"
            onClick={() => setSubTab('adjust')}
            className={`flex-1 py-1.5 rounded text-xs font-medium transition-colors ${
              subTab === 'adjust' ? 'bg-[#181C25] text-white border border-white/10' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            Color & FX
          </button>
        )}
        <button
          type="button"
          onClick={() => setSubTab('timing')}
          className={`flex-1 py-1.5 rounded text-xs font-medium transition-colors ${
            subTab === 'timing' ? 'bg-[#181C25] text-white border border-white/10' : 'text-[#94A3B8] hover:text-white'
          }`}
        >
          Timing
        </button>
      </div>

      {/* Scrollable Properties Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-5">
        {subTab === 'main' && (
          <>
            {selectedClip.type === 'text' && selectedClip.textStyle && (
              <section className="space-y-3">
                <label className="block">
                  <span className="text-xs font-medium text-[#94A3B8] block mb-1">Text Content</span>
                  <textarea
                    rows={3}
                    value={selectedClip.textStyle.content}
                    onChange={(e) =>
                      updateClip({
                        name: e.target.value.slice(0, 22) || 'Text',
                        textStyle: { ...selectedClip.textStyle!, content: e.target.value },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 focus:border-blue-500 px-2.5 py-2 text-xs text-[#F1F3F5] outline-none resize-y"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Font</span>
                    <select
                      value={selectedClip.textStyle.fontFamily}
                      onChange={(e) =>
                        updateClip({ textStyle: { ...selectedClip.textStyle!, fontFamily: e.target.value } })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                    >
                      {FONT_OPTIONS.map((f) => (
                        <option key={f} value={f}>{f}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Size (px)</span>
                    <input
                      type="number"
                      min={14}
                      max={240}
                      value={selectedClip.textStyle.fontSize}
                      onChange={(e) =>
                        updateClip({
                          textStyle: {
                            ...selectedClip.textStyle!,
                            fontSize: clamp(Number(e.target.value) || 42, 14, 240),
                          },
                        })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Weight</span>
                    <select
                      value={selectedClip.textStyle.fontWeight}
                      onChange={(e) =>
                        updateClip({
                          textStyle: { ...selectedClip.textStyle!, fontWeight: e.target.value as '400' | '600' | '700' },
                        })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                    >
                      <option value="400">Regular</option>
                      <option value="600">SemiBold</option>
                      <option value="700">Bold</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Alignment</span>
                    <div className="flex rounded bg-[#0B0D11] border border-white/10 overflow-hidden">
                      {(['left', 'center', 'right'] as const).map((al) => (
                        <button
                          key={al}
                          type="button"
                          onClick={() => updateClip({ textStyle: { ...selectedClip.textStyle!, align: al } })}
                          className={`flex-1 py-1.5 text-[11px] capitalize ${
                            selectedClip.textStyle!.align === al
                              ? 'bg-blue-600 text-white font-medium'
                              : 'text-[#94A3B8] hover:text-white'
                          }`}
                        >
                          {al}
                        </button>
                      ))}
                    </div>
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/10">
                    <span className="text-[11px] text-[#94A3B8]">Text Color</span>
                    <input
                      type="color"
                      value={selectedClip.textStyle.color}
                      onChange={(e) => updateClip({ textStyle: { ...selectedClip.textStyle!, color: e.target.value } })}
                      className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                    />
                  </label>
                  <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/10">
                    <span className="text-[11px] text-[#94A3B8]">Box Color</span>
                    <input
                      type="color"
                      value={selectedClip.textStyle.backgroundColor}
                      onChange={(e) =>
                        updateClip({ textStyle: { ...selectedClip.textStyle!, backgroundColor: e.target.value } })
                      }
                      className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                    />
                  </label>
                </div>

                <label className="block">
                  <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                    <span>Background Opacity</span>
                    <span className="font-mono">{selectedClip.textStyle.backgroundOpacity}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={selectedClip.textStyle.backgroundOpacity}
                    onChange={(e) =>
                      updateClip({
                        textStyle: { ...selectedClip.textStyle!, backgroundOpacity: Number(e.target.value) },
                      })
                    }
                    className="w-full studio-slider"
                  />
                </label>

                <label className="flex items-center justify-between text-xs text-[#CBD5E1] pt-1">
                  <span>Text Shadow</span>
                  <input
                    type="checkbox"
                    checked={selectedClip.textStyle.shadow}
                    onChange={(e) => updateClip({ textStyle: { ...selectedClip.textStyle!, shadow: e.target.checked } })}
                    className="accent-blue-600"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2 pt-2 border-t border-white/[0.06]">
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Kinetic Animation</span>
                    <select
                      value={selectedClip.textStyle.animation ?? 'none'}
                      onChange={(e) =>
                        updateClip({
                          textStyle: {
                            ...selectedClip.textStyle!,
                            animation: e.target.value as TextAnimationPreset,
                          },
                        })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                    >
                      {TEXT_ANIMATION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-[#94A3B8] block mb-1">Anim Duration (s)</span>
                    <input
                      type="number"
                      min={0.15}
                      max={3}
                      step={0.05}
                      value={selectedClip.textStyle.animationDuration ?? 0.65}
                      onChange={(e) =>
                        updateClip({
                          textStyle: {
                            ...selectedClip.textStyle!,
                            animationDuration: clamp(Number(e.target.value) || 0.65, 0.15, 3),
                          },
                        })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                    />
                  </label>
                </div>
              </section>
            )}

            {selectedClip.type === 'shape' && selectedClip.shapeStyle && (
              <section className="space-y-3 pb-4 border-b border-white/[0.08]">
                <h3 className="text-xs font-medium text-[#94A3B8]">Element Style</h3>
                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">Shape Type</span>
                  <select
                    value={selectedClip.shapeStyle.kind}
                    onChange={(e) =>
                      updateClip({ shapeStyle: { ...selectedClip.shapeStyle!, kind: e.target.value as ShapeKind } })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                  >
                    <option value="rectangle">Rectangle</option>
                    <option value="rounded-rect">Card Box</option>
                    <option value="circle">Circle</option>
                    <option value="triangle">Triangle</option>
                    <option value="star">Star</option>
                    <option value="arrow">Arrow</option>
                    <option value="badge-play">Play Badge</option>
                    <option value="badge-check">Check Badge</option>
                    <option value="badge-pin">Location Pin</option>
                  </select>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/10">
                    <span className="text-[11px] text-[#94A3B8]">Fill</span>
                    <input
                      type="color"
                      value={selectedClip.shapeStyle.fillColor}
                      onChange={(e) =>
                        updateClip({ shapeStyle: { ...selectedClip.shapeStyle!, fillColor: e.target.value } })
                      }
                      className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                    />
                  </label>
                  <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/10">
                    <span className="text-[11px] text-[#94A3B8]">Stroke</span>
                    <input
                      type="color"
                      value={selectedClip.shapeStyle.strokeColor}
                      onChange={(e) =>
                        updateClip({ shapeStyle: { ...selectedClip.shapeStyle!, strokeColor: e.target.value } })
                      }
                      className="w-6 h-5 bg-transparent border-0 cursor-pointer"
                    />
                  </label>
                </div>
                <label className="block">
                  <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                    <span>Stroke Width</span>
                    <span className="font-mono">{selectedClip.shapeStyle.strokeWidth}px</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={24}
                    value={selectedClip.shapeStyle.strokeWidth}
                    onChange={(e) =>
                      updateClip({
                        shapeStyle: { ...selectedClip.shapeStyle!, strokeWidth: Number(e.target.value) },
                      })
                    }
                    className="w-full studio-slider"
                  />
                </label>

                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">Logo / Shape Animation</span>
                  <select
                    value={selectedClip.shapeStyle.animation ?? 'none'}
                    onChange={(e) =>
                      updateClip({
                        shapeStyle: {
                          ...selectedClip.shapeStyle!,
                          animation: e.target.value as TextAnimationPreset,
                        },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                  >
                    {TEXT_ANIMATION_OPTIONS.filter((o) => o.value !== 'typewriter').map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>
              </section>
            )}

            {selectedClip.type === 'compound' && selectedClip.sequenceId && (
              <section className="p-3 rounded-md bg-violet-500/10 border border-violet-500/30 space-y-2">
                <div className="flex items-center gap-2 text-xs font-medium text-violet-200">
                  <Layers className="w-3.5 h-3.5" />
                  <span>Nested Compound Sequence</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingSequenceId(selectedClip.sequenceId!);
                      setPlayhead(0);
                    }}
                    className="py-1.5 rounded bg-violet-600 hover:bg-violet-500 text-xs font-medium text-white"
                  >
                    Edit Inside
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      dispatch({ type: 'DECOMPOSE_COMPOUND_CLIP', clipId: selectedClip.id });
                      showToast('Expanded compound clip back onto timeline', 'success');
                    }}
                    className="py-1.5 rounded bg-[#0B0D11] hover:bg-white/[0.06] border border-white/10 text-xs font-medium text-[#CBD5E1]"
                  >
                    Decompose
                  </button>
                </div>
              </section>
            )}

            {isVisual && (
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium text-[#94A3B8]">Position & Keyframes</h3>
                  <button
                    type="button"
                    onClick={handleFitToCanvas}
                    className="text-[11px] text-blue-400 hover:text-blue-300"
                  >
                    Fit Canvas
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="flex items-center justify-between text-[11px] text-[#94A3B8] mb-1">
                      <span>X Offset</span>
                      <KeyframeControl
                        clip={selectedClip}
                        property="x"
                        currentTime={currentTime}
                        currentValue={selectedClip.transform.x}
                        onUpsert={upsertKf}
                        onDelete={deleteKf}
                        onSeek={setPlayhead}
                      />
                    </div>
                    <input
                      type="number"
                      value={selectedClip.transform.x}
                      onChange={(e) =>
                        updateClip({ transform: { ...selectedClip.transform, x: Number(e.target.value) || 0 } })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-[11px] text-[#94A3B8] mb-1">
                      <span>Y Offset</span>
                      <KeyframeControl
                        clip={selectedClip}
                        property="y"
                        currentTime={currentTime}
                        currentValue={selectedClip.transform.y}
                        onUpsert={upsertKf}
                        onDelete={deleteKf}
                        onSeek={setPlayhead}
                      />
                    </div>
                    <input
                      type="number"
                      value={selectedClip.transform.y}
                      onChange={(e) =>
                        updateClip({ transform: { ...selectedClip.transform, y: Number(e.target.value) || 0 } })
                      }
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                    />
                  </div>
                </div>

                <label className="block">
                  <div className="flex justify-between items-center text-[11px] text-[#94A3B8] mb-1">
                    <div className="flex items-center gap-1.5">
                      <span>Scale</span>
                      <KeyframeControl
                        clip={selectedClip}
                        property="scale"
                        currentTime={currentTime}
                        currentValue={selectedClip.transform.scale}
                        onUpsert={upsertKf}
                        onDelete={deleteKf}
                        onSeek={setPlayhead}
                      />
                    </div>
                    <span className="font-mono">{Math.round(selectedClip.transform.scale * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={15}
                    max={300}
                    value={Math.round(selectedClip.transform.scale * 100)}
                    onChange={(e) =>
                      updateClip({ transform: { ...selectedClip.transform, scale: Number(e.target.value) / 100 } })
                    }
                    className="w-full studio-slider"
                  />
                </label>

                <label className="block">
                  <div className="flex justify-between items-center text-[11px] text-[#94A3B8] mb-1">
                    <div className="flex items-center gap-1.5">
                      <span>Rotation</span>
                      <KeyframeControl
                        clip={selectedClip}
                        property="rotation"
                        currentTime={currentTime}
                        currentValue={selectedClip.transform.rotation}
                        onUpsert={upsertKf}
                        onDelete={deleteKf}
                        onSeek={setPlayhead}
                      />
                    </div>
                    <span className="font-mono">{selectedClip.transform.rotation}°</span>
                  </div>
                  <input
                    type="range"
                    min={-180}
                    max={180}
                    value={selectedClip.transform.rotation}
                    onChange={(e) =>
                      updateClip({ transform: { ...selectedClip.transform, rotation: Number(e.target.value) } })
                    }
                    className="w-full studio-slider"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      updateClip({
                        transform: { ...selectedClip.transform, flipH: !selectedClip.transform.flipH },
                      })
                    }
                    className={`py-1.5 px-2 rounded border text-xs flex items-center justify-center gap-1.5 transition-colors ${
                      selectedClip.transform.flipH
                        ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                        : 'bg-[#181C25] border-white/[0.08] text-[#CBD5E1]'
                    }`}
                  >
                    <FlipHorizontal className="w-3.5 h-3.5" />
                    <span>Flip H</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateClip({
                        transform: { ...selectedClip.transform, flipV: !selectedClip.transform.flipV },
                      })
                    }
                    className={`py-1.5 px-2 rounded border text-xs flex items-center justify-center gap-1.5 transition-colors ${
                      selectedClip.transform.flipV
                        ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                        : 'bg-[#181C25] border-white/[0.08] text-[#CBD5E1]'
                    }`}
                  >
                    <FlipVertical className="w-3.5 h-3.5" />
                    <span>Flip V</span>
                  </button>
                </div>

                {selectedClip.type === 'video' && (
                  <div className="space-y-2.5 pt-3 border-t border-white/[0.08]">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#94A3B8] flex items-center gap-1.5">
                        <Crosshair className="w-3.5 h-3.5 text-cyan-400" />
                        Local 2D Motion Tracker
                      </span>
                      {trackBusy && (
                        <button
                          type="button"
                          onClick={() => trackAbortRef.current?.abort()}
                          className="text-[11px] text-red-400 hover:text-red-300"
                        >
                          Cancel ({trackProgress}%)
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <div className="flex justify-between text-[10px] text-[#94A3B8] mb-0.5">
                          <span>Target X</span>
                          <span className="font-mono">{Math.round(trackRoiX * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.1}
                          max={0.9}
                          step={0.05}
                          value={trackRoiX}
                          onChange={(e) => setTrackRoiX(Number(e.target.value))}
                          className="w-full studio-slider"
                        />
                      </label>
                      <label className="block">
                        <div className="flex justify-between text-[10px] text-[#94A3B8] mb-0.5">
                          <span>Target Y</span>
                          <span className="font-mono">{Math.round(trackRoiY * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.1}
                          max={0.9}
                          step={0.05}
                          value={trackRoiY}
                          onChange={(e) => setTrackRoiY(Number(e.target.value))}
                          className="w-full studio-slider"
                        />
                      </label>
                    </div>

                    <button
                      type="button"
                      disabled={trackBusy}
                      onClick={handleRunMotionTrack}
                      className="w-full py-1.5 rounded bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-xs font-medium text-cyan-200 disabled:opacity-50"
                    >
                      {trackBusy ? `Tracking Motion (${trackProgress}%)...` : 'Track Region Keyframes'}
                    </button>

                    {overlayAttachCandidates.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <select
                          value={attachTargetId || overlayAttachCandidates[0]?.id || ''}
                          onChange={(e) => setAttachTargetId(e.target.value)}
                          className="flex-1 min-w-0 rounded bg-[#0B0D11] border border-white/10 px-2 py-1 text-[11px] text-[#CBD5E1] outline-none"
                        >
                          {overlayAttachCandidates.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({c.type})
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={handleAttachTrackedPath}
                          className="px-2 py-1 rounded bg-[#181C25] hover:bg-white/[0.08] border border-white/10 text-[11px] text-white shrink-0"
                        >
                          Attach Path
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {hasAudio && (
              <section className="space-y-3 pt-4 border-t border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium text-[#94A3B8]">Audio</h3>
                  <button
                    type="button"
                    onClick={() => updateClip({ muted: !selectedClip.muted })}
                    className="inline-flex items-center gap-1 text-[11px] text-[#CBD5E1] hover:text-white"
                  >
                    {selectedClip.muted ? (
                      <>
                        <VolumeX className="w-3.5 h-3.5 text-red-400" />
                        <span>Muted</span>
                      </>
                    ) : (
                      <>
                        <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Active</span>
                      </>
                    )}
                  </button>
                </div>

                <label className="block">
                  <div className="flex justify-between items-center text-[11px] text-[#94A3B8] mb-1">
                    <div className="flex items-center gap-1.5">
                      <span>Volume</span>
                      <KeyframeControl
                        clip={selectedClip}
                        property="volume"
                        currentTime={currentTime}
                        currentValue={selectedClip.volume}
                        onUpsert={upsertKf}
                        onDelete={deleteKf}
                        onSeek={setPlayhead}
                      />
                    </div>
                    <span className="font-mono">{selectedClip.volume}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={200}
                    value={selectedClip.volume}
                    onChange={(e) => updateClip({ volume: Number(e.target.value) })}
                    className="w-full studio-slider"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                      <span>Fade In</span>
                      <span className="font-mono">{selectedClip.fadeIn.toFixed(1)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={Math.min(5, selectedClip.duration / 2)}
                      step={0.1}
                      value={selectedClip.fadeIn}
                      onChange={(e) => updateClip({ fadeIn: Number(e.target.value) })}
                      className="w-full studio-slider"
                    />
                  </label>
                  <label className="block">
                    <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                      <span>Fade Out</span>
                      <span className="font-mono">{selectedClip.fadeOut.toFixed(1)}s</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={Math.min(5, selectedClip.duration / 2)}
                      step={0.1}
                      value={selectedClip.fadeOut}
                      onChange={(e) => updateClip({ fadeOut: Number(e.target.value) })}
                      className="w-full studio-slider"
                    />
                  </label>
                </div>

                <AudioFxSection
                  title="Clip Audio FX"
                  config={selectedClip.audioFx ?? createDefaultAudioChain()}
                  onChange={(patch) =>
                    updateClip({ audioFx: { ...(selectedClip.audioFx ?? createDefaultAudioChain()), ...patch } })
                  }
                />

                {clipTrack && (
                  <AudioFxSection
                    title={`Track FX (${clipTrack.name})`}
                    config={clipTrack.audioFx ?? createDefaultAudioChain()}
                    onChange={(patch) =>
                      dispatch({ type: 'UPDATE_TRACK_AUDIO_FX', trackId: clipTrack.id, audioFx: patch })
                    }
                  />
                )}
              </section>
            )}
          </>
        )}

        {subTab === 'adjust' && isVisual && (
          <>
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-medium text-[#94A3B8]">Basic Color & Opacity</h3>
                <button
                  type="button"
                  onClick={() =>
                    updateClip({
                      adjustments: { brightness: 100, contrast: 100, saturation: 100, opacity: 100 },
                    })
                  }
                  className="text-[11px] text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              </div>

              {(
                [
                  { key: 'brightness', label: 'Brightness', min: 20, max: 200 },
                  { key: 'contrast', label: 'Contrast', min: 20, max: 200 },
                  { key: 'saturation', label: 'Saturation', min: 0, max: 200 },
                ] as const
              ).map((item) => (
                <label key={item.key} className="block">
                  <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                    <span>{item.label}</span>
                    <span className="font-mono">{selectedClip.adjustments[item.key]}%</span>
                  </div>
                  <input
                    type="range"
                    min={item.min}
                    max={item.max}
                    value={selectedClip.adjustments[item.key]}
                    onChange={(e) =>
                      updateClip({
                        adjustments: { ...selectedClip.adjustments, [item.key]: Number(e.target.value) },
                      })
                    }
                    className="w-full studio-slider"
                  />
                </label>
              ))}

              <label className="block">
                <div className="flex justify-between items-center text-[11px] text-[#94A3B8] mb-1">
                  <div className="flex items-center gap-1.5">
                    <span>Opacity</span>
                    <KeyframeControl
                      clip={selectedClip}
                      property="opacity"
                      currentTime={currentTime}
                      currentValue={selectedClip.adjustments.opacity}
                      onUpsert={upsertKf}
                      onDelete={deleteKf}
                      onSeek={setPlayhead}
                    />
                  </div>
                  <span className="font-mono">{selectedClip.adjustments.opacity}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={selectedClip.adjustments.opacity}
                  onChange={(e) =>
                    updateClip({
                      adjustments: { ...selectedClip.adjustments, opacity: Number(e.target.value) },
                    })
                  }
                  className="w-full studio-slider"
                />
              </label>
            </section>

            {/* Full Pro Color Grading, Wheels, Curves, LUTs, FX, Chroma Key, Blend & Mask */}
            <ColorGradingSection
              clip={selectedClip}
              currentTime={currentTime}
              onUpdate={updateClip}
              onUpsertKeyframe={upsertKf}
              onDeleteKeyframe={deleteKf}
              onSeek={setPlayhead}
              onError={(msg) => showToast(msg, 'error')}
            />

            {canCrop && (
              <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium text-[#94A3B8]">Crop (%)</h3>
                  <button
                    type="button"
                    onClick={() =>
                      updateClip({
                        transform: {
                          ...selectedClip.transform,
                          crop: { top: 0, right: 0, bottom: 0, left: 0 },
                        },
                      })
                    }
                    className="text-[11px] text-blue-400 hover:text-blue-300"
                  >
                    Reset Crop
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {(['top', 'bottom', 'left', 'right'] as const).map((edge) => (
                    <label key={edge} className="block">
                      <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1 capitalize">
                        <span>{edge}</span>
                        <span className="font-mono">{selectedClip.transform.crop[edge]}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={45}
                        value={selectedClip.transform.crop[edge]}
                        onChange={(e) =>
                          updateClip({
                            transform: {
                              ...selectedClip.transform,
                              crop: { ...selectedClip.transform.crop, [edge]: Number(e.target.value) },
                            },
                          })
                        }
                        className="w-full studio-slider"
                      />
                    </label>
                  ))}
                </div>
              </section>
            )}

            <section className="space-y-3 pt-3 border-t border-white/[0.08]">
              <h3 className="text-xs font-medium text-[#94A3B8]">Transitions</h3>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">In Effect</span>
                  <select
                    value={selectedClip.transition.inType}
                    onChange={(e) =>
                      updateClip({
                        transition: { ...selectedClip.transition, inType: e.target.value as TransitionType },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                  >
                    {TRANSITION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">In Duration (s)</span>
                  <input
                    type="number"
                    min={0.1}
                    max={3}
                    step={0.1}
                    value={selectedClip.transition.inDuration}
                    onChange={(e) =>
                      updateClip({
                        transition: {
                          ...selectedClip.transition,
                          inDuration: clamp(Number(e.target.value) || 0.4, 0.1, 3),
                        },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                  />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">Out Effect</span>
                  <select
                    value={selectedClip.transition.outType}
                    onChange={(e) =>
                      updateClip({
                        transition: { ...selectedClip.transition, outType: e.target.value as TransitionType },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
                  >
                    {TRANSITION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94A3B8] block mb-1">Out Duration (s)</span>
                  <input
                    type="number"
                    min={0.1}
                    max={3}
                    step={0.1}
                    value={selectedClip.transition.outDuration}
                    onChange={(e) =>
                      updateClip({
                        transition: {
                          ...selectedClip.transition,
                          outDuration: clamp(Number(e.target.value) || 0.4, 0.1, 3),
                        },
                      })
                    }
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                  />
                </label>
              </div>
            </section>
          </>
        )}

        {subTab === 'timing' && (
          <section className="space-y-3.5">
            <h3 className="text-xs font-medium text-[#94A3B8]">Timing, Speed Ramp & Reverse</h3>

            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] text-[#94A3B8] block mb-1">Start Time (s)</span>
                <input
                  type="number"
                  min={0}
                  step={0.1}
                  value={Number(selectedClip.startTime.toFixed(2))}
                  onChange={(e) => updateClip({ startTime: Math.max(0, Number(e.target.value) || 0) })}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94A3B8] block mb-1">Duration (s)</span>
                <input
                  type="number"
                  min={0.2}
                  step={0.1}
                  value={Number(selectedClip.duration.toFixed(2))}
                  onChange={(e) => {
                    const maxDur =
                      selectedClip.type === 'video' || selectedClip.type === 'audio'
                        ? Math.max(0.2, (selectedClip.sourceDuration - selectedClip.trimStart) / (selectedClip.speed || 1))
                        : 3600;
                    updateClip({ duration: clamp(Number(e.target.value) || 1, 0.2, maxDur) });
                  }}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none"
                />
              </label>
            </div>

            {(selectedClip.type === 'video' || selectedClip.type === 'audio') && (
              <>
                <label className="block">
                  <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                    <span>Trim In Point</span>
                    <span className="font-mono">{selectedClip.trimStart.toFixed(2)}s</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, selectedClip.sourceDuration - 0.3)}
                    step={0.05}
                    value={selectedClip.trimStart}
                    onChange={(e) => {
                      const nextTrim = Number(e.target.value);
                      const maxDur = Math.max(0.2, (selectedClip.sourceDuration - nextTrim) / (selectedClip.speed || 1));
                      updateClip({
                        trimStart: nextTrim,
                        duration: Math.min(selectedClip.duration, maxDur),
                      });
                    }}
                    className="w-full studio-slider"
                  />
                </label>

                <label className="flex items-center justify-between p-2.5 rounded bg-[#0B0D11] border border-white/[0.08] text-xs text-[#CBD5E1]">
                  <span>Reverse Playback ↺</span>
                  <input
                    type="checkbox"
                    checked={Boolean(selectedClip.reversed)}
                    onChange={(e) => updateClip({ reversed: e.target.checked })}
                    className="accent-blue-600"
                  />
                </label>

                <div>
                  <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1.5">
                    <span>Constant Speed</span>
                    <span className="font-mono">{selectedClip.speed.toFixed(2)}x</span>
                  </div>
                  <div className="grid grid-cols-5 gap-1 mb-2">
                    {[0.5, 1, 1.5, 2, 3].map((sp) => (
                      <button
                        key={sp}
                        type="button"
                        onClick={() => handleSpeedChange(sp)}
                        className={`py-1 rounded text-[11px] font-mono border ${
                          Math.abs(selectedClip.speed - sp) < 0.01
                            ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                            : 'bg-[#181C25] border-white/[0.08] text-[#94A3B8]'
                        }`}
                      >
                        {sp}x
                      </button>
                    ))}
                  </div>
                  <input
                    type="range"
                    min={0.25}
                    max={4}
                    step={0.05}
                    value={selectedClip.speed}
                    onChange={(e) => handleSpeedChange(Number(e.target.value))}
                    className="w-full studio-slider"
                  />
                </div>

                {/* Speed Ramp Curve Presets */}
                <div className="space-y-2 pt-3 border-t border-white/[0.08]">
                  <span className="text-xs font-medium text-[#94A3B8] block">Speed Ramping</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {SPEED_RAMP_PRESETS.map((preset) => {
                      const active =
                        (preset.points.length === 0 && (selectedClip.speedRamp?.length ?? 0) === 0) ||
                        (preset.points.length > 0 &&
                          selectedClip.speedRamp?.length === preset.points.length &&
                          Math.abs((selectedClip.speedRamp[0]?.speed ?? 0) - preset.points[0].speed) < 0.05);
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() =>
                            updateClip({
                              speedRamp: preset.points.map((pt) => ({ ...pt, id: generateId('sr') })),
                            })
                          }
                          className={`py-1.5 px-2 rounded text-[11px] border text-left ${
                            active
                              ? 'bg-blue-600/20 border-blue-500/50 text-blue-200'
                              : 'bg-[#0B0D11] border-white/[0.08] text-[#CBD5E1]'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  {(selectedClip.speedRamp?.length ?? 0) > 0 && (
                    <div className="space-y-1.5 p-2 rounded bg-[#0B0D11] border border-white/[0.08]">
                      {selectedClip.speedRamp!.map((pt, idx) => (
                        <div key={pt.id} className="flex items-center gap-2 text-[11px]">
                          <span className="font-mono text-[#94A3B8] w-10">
                            {Math.round(pt.progress * 100)}%
                          </span>
                          <input
                            type="range"
                            min={0.25}
                            max={4}
                            step={0.05}
                            value={pt.speed}
                            onChange={(e) => {
                              const nextPts = selectedClip.speedRamp!.map((p, i) =>
                                i === idx ? { ...p, speed: Number(e.target.value) } : p
                              );
                              updateClip({ speedRamp: nextPts });
                            }}
                            className="flex-1 studio-slider"
                          />
                          <span className="font-mono text-[#F1F3F5] w-9 text-right">
                            {pt.speed.toFixed(1)}x
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </aside>
  );
};
