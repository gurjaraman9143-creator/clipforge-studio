import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  Layers,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEditor } from '../state/EditorContext';
import {
  getClipScreenBounds,
  hitTestVisualClip,
  renderProjectFrame,
  type MediaSourceMap,
} from '../utils/compositor';
import { sharedHybridCompositor } from '../engine/renderer/hybridCompositor';
import { computeClipGainAtTime, isTrackAudible } from '../utils/audioEngine';
import { evaluateClipSourceTime } from '../utils/keyframes';
import { clamp, formatTimecode } from '../utils/timecode';

type PreviewZoomMode = 'fit' | '50' | '100';

interface LiveAudioRig {
  source: MediaElementAudioSourceNode;
  hp: BiquadFilterNode;
  eqLow: BiquadFilterNode;
  eqMid: BiquadFilterNode;
  eqHigh: BiquadFilterNode;
  comp: DynamicsCompressorNode;
  gain: GainNode;
}

export const PreviewStage: React.FC = () => {
  const {
    project,
    assets,
    selectedClip,
    selectedClipId,
    isPlaying,
    currentTime,
    duration,
    masterMuted,
    useProxies,
    setUseProxies,
    rendererPreference,
    activeRendererBackend,
    setActiveRendererBackend,
    editingSequenceId,
    setEditingSequenceId,
    setMasterMuted,
    setPlayhead,
    togglePlay,
    dispatch,
    setActiveLeftTab,
  } = useEditor();

  const stageContainerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stageBounds, setStageBounds] = useState({ width: 800, height: 450 });
  const [zoomMode, setZoomMode] = useState<PreviewZoomMode>('fit');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [snapGuide, setSnapGuide] = useState<{ x: boolean; y: boolean }>({ x: false, y: false });

  const mediaElementsRef = useRef<Map<string, HTMLVideoElement | HTMLAudioElement | HTMLImageElement>>(new Map());
  const liveAudioCtxRef = useRef<AudioContext | null>(null);
  const liveAudioRigsRef = useRef<WeakMap<HTMLMediaElement, LiveAudioRig>>(new WeakMap());

  const assetsMap = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const hasAnyProxy = useMemo(() => assets.some((a) => Boolean(a.proxyObjectUrl)), [assets]);

  const activeSequence = useMemo(
    () => (editingSequenceId ? (project.sequences ?? []).find((s) => s.id === editingSequenceId) ?? null : null),
    [project.sequences, editingSequenceId]
  );

  const ensureAudioRig = useCallback((el: HTMLMediaElement): LiveAudioRig | null => {
    try {
      if (!liveAudioCtxRef.current) {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return null;
        liveAudioCtxRef.current = new Ctx();
      }
      const ctx = liveAudioCtxRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => undefined);
      }
      const existing = liveAudioRigsRef.current.get(el);
      if (existing) return existing;

      const source = ctx.createMediaElementSource(el);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 20;

      const eqLow = ctx.createBiquadFilter();
      eqLow.type = 'lowshelf';
      eqLow.frequency.value = 140;

      const eqMid = ctx.createBiquadFilter();
      eqMid.type = 'peaking';
      eqMid.frequency.value = 1200;
      eqMid.Q.value = 1.0;

      const eqHigh = ctx.createBiquadFilter();
      eqHigh.type = 'highshelf';
      eqHigh.frequency.value = 5500;

      const comp = ctx.createDynamicsCompressor();
      const gain = ctx.createGain();

      source.connect(hp);
      hp.connect(eqLow);
      eqLow.connect(eqMid);
      eqMid.connect(eqHigh);
      eqHigh.connect(comp);
      comp.connect(gain);
      gain.connect(ctx.destination);

      const rig: LiveAudioRig = { source, hp, eqLow, eqMid, eqHigh, comp, gain };
      liveAudioRigsRef.current.set(el, rig);
      return rig;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) setStageBounds({ width, height });
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Sync media elements pool whenever clips, sequences, assets, or proxy mode change
  useEffect(() => {
    const pool = mediaElementsRef.current;
    const validKeys = new Set<string>();
    const clipsToSync: typeof project.clips = [];
    const seenSeqs = new Set<string>();

    const collectClips = (list: typeof project.clips) => {
      for (const clip of list) {
        clipsToSync.push(clip);
        if (clip.type === 'compound' && clip.sequenceId && !seenSeqs.has(clip.sequenceId)) {
          seenSeqs.add(clip.sequenceId);
          const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
          if (seq) collectClips(seq.clips);
        }
      }
    };
    collectClips(activeSequence ? activeSequence.clips : project.clips);

    for (const clip of clipsToSync) {
      if (!clip.assetId) continue;
      const asset = assetsMap.get(clip.assetId);
      if (!asset || asset.missing) continue;
      const resolvedUrl = useProxies && asset.proxyObjectUrl ? asset.proxyObjectUrl : asset.objectUrl;

      if (asset.type === 'image') {
        validKeys.add(asset.id);
        const existing = pool.get(asset.id);
        if (!existing) {
          const img = new Image();
          img.dataset.srcUrl = resolvedUrl;
          img.src = resolvedUrl;
          pool.set(asset.id, img);
        } else if (existing instanceof HTMLImageElement && existing.dataset.srcUrl !== resolvedUrl) {
          existing.dataset.srcUrl = resolvedUrl;
          existing.src = resolvedUrl;
        }
      } else if (asset.type === 'video') {
        validKeys.add(clip.id);
        const existing = pool.get(clip.id);
        if (!existing) {
          const video = document.createElement('video');
          video.dataset.srcUrl = resolvedUrl;
          video.src = resolvedUrl;
          video.preload = 'auto';
          video.playsInline = true;
          video.muted = true;
          pool.set(clip.id, video);
        } else if (existing instanceof HTMLVideoElement && existing.dataset.srcUrl !== resolvedUrl) {
          existing.dataset.srcUrl = resolvedUrl;
          existing.src = resolvedUrl;
          existing.load();
        }
      } else if (asset.type === 'audio') {
        validKeys.add(clip.id);
        const existing = pool.get(clip.id);
        if (!existing) {
          const audio = document.createElement('audio');
          audio.dataset.srcUrl = asset.objectUrl;
          audio.src = asset.objectUrl;
          audio.preload = 'auto';
          pool.set(clip.id, audio);
        } else if (existing instanceof HTMLAudioElement && existing.dataset.srcUrl !== asset.objectUrl) {
          existing.dataset.srcUrl = asset.objectUrl;
          existing.src = asset.objectUrl;
          existing.load();
        }
      }
    }

    for (const [key, el] of pool.entries()) {
      if (!validKeys.has(key)) {
        if (el instanceof HTMLMediaElement) {
          const rig = liveAudioRigsRef.current.get(el);
          if (rig) {
            try {
              rig.source.disconnect();
              rig.gain.disconnect();
            } catch {
              // ignore disconnect errors
            }
            liveAudioRigsRef.current.delete(el);
          }
          el.pause();
          el.removeAttribute('src');
          el.load();
        }
        pool.delete(key);
      }
    }
  }, [project.clips, project.sequences, activeSequence, assetsMap, useProxies]);

  useEffect(() => {
    const pool = mediaElementsRef.current;
    return () => {
      for (const el of pool.values()) {
        if (el instanceof HTMLMediaElement) {
          el.pause();
          el.removeAttribute('src');
          el.load();
        }
      }
      pool.clear();
      liveAudioCtxRef.current?.close().catch(() => undefined);
    };
  }, []);

  const displayDimensions = useMemo(() => {
    const cw = project.canvas.width;
    const ch = project.canvas.height;
    const availW = Math.max(160, stageBounds.width - 48);
    const availH = Math.max(120, stageBounds.height - 36);

    if (zoomMode === '100') return { width: cw, height: ch, scale: 1 };
    if (zoomMode === '50') return { width: Math.round(cw * 0.5), height: Math.round(ch * 0.5), scale: 0.5 };

    const fitScale = Math.min(availW / cw, availH / ch);
    return {
      width: Math.max(120, Math.round(cw * fitScale)),
      height: Math.max(90, Math.round(ch * fitScale)),
      scale: fitScale,
    };
  }, [project.canvas.width, project.canvas.height, stageBounds, zoomMode]);

  const syncAndDraw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const pool = mediaElementsRef.current;
    const tracks = activeSequence ? activeSequence.tracks : project.tracks;
    const clips = activeSequence ? activeSequence.clips : project.clips;
    const renderMap: MediaSourceMap = new Map();

    const syncClipList = (
      clipList: typeof project.clips,
      listTracks: typeof project.tracks,
      evalTime: number,
      parentMuted: boolean,
      parentSpeed: number,
      depth = 0
    ) => {
      if (depth > 3) return;
      const localTrackMap = new Map(listTracks.map((t) => [t.id, t]));

      for (const clip of clipList) {
        if (clip.type === 'compound' && clip.sequenceId) {
          const seq = (project.sequences ?? []).find((s) => s.id === clip.sequenceId);
          if (seq) {
            const track = localTrackMap.get(clip.trackId);
            const isCompoundActive = evalTime >= clip.startTime && evalTime <= clip.startTime + clip.duration;
            const trackAudible = track ? isTrackAudible(track, listTracks) : true;
            const innerTime = isCompoundActive
              ? evaluateClipSourceTime(clip, evalTime - clip.startTime)
              : -1;
            syncClipList(
              seq.clips,
              seq.tracks,
              innerTime,
              parentMuted || !trackAudible || Boolean(clip.muted),
              parentSpeed * clamp(clip.speed || 1, 0.25, 4),
              depth + 1
            );
          }
          continue;
        }

        if (!clip.assetId) continue;
        if (clip.type === 'image') {
          const img = pool.get(clip.assetId);
          if (img instanceof HTMLImageElement) renderMap.set(clip.assetId, img);
          continue;
        }

        const mediaEl = pool.get(clip.id);
        if (!(mediaEl instanceof HTMLMediaElement)) continue;
        if (mediaEl instanceof HTMLVideoElement) {
          renderMap.set(clip.id, mediaEl);
        }

        const isActive = evalTime >= clip.startTime && evalTime <= clip.startTime + clip.duration;
        const track = localTrackMap.get(clip.trackId);
        const trackAudible = track ? isTrackAudible(track, listTracks) : true;
        const trackHidden = Boolean(track?.hidden);

        if (!isActive || (clip.type === 'video' && trackHidden && !trackAudible)) {
          if (!mediaEl.paused) mediaEl.pause();
          continue;
        }

        const localTime = evalTime - clip.startTime;
        const desiredSourceTime = clamp(
          evaluateClipSourceTime(clip, localTime),
          0,
          Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration - 0.02 : clip.sourceDuration
        );

        const rate = clamp((clip.speed || 1) * parentSpeed, 0.25, 4);
        if (!clip.reversed && Math.abs(mediaEl.playbackRate - rate) > 0.01) {
          mediaEl.playbackRate = rate;
        }

        const gainVal = parentMuted ? 0 : computeClipGainAtTime(project, clip, track, evalTime, masterMuted);
        const effectiveMuted = gainVal <= 0.001 || (clip.reversed ?? false);
        mediaEl.muted = effectiveMuted;

        if (!effectiveMuted) {
          if (isPlaying) {
            const rig = ensureAudioRig(mediaEl);
            if (rig) {
              const master = project.masterAudio;
              const tFx = track?.audioFx;
              const cFx = clip.audioFx;
              const nr = Math.max(tFx?.noiseReduction ?? 0, cFx?.noiseReduction ?? 0);
              rig.hp.frequency.value = nr > 0 ? 60 + (nr / 100) * 180 : 20;
              rig.eqLow.gain.value = (tFx?.eqLow ?? 0) + (cFx?.eqLow ?? 0) + (master?.eqLow ?? 0);
              rig.eqMid.gain.value = (tFx?.eqMid ?? 0) + (cFx?.eqMid ?? 0) + (master?.eqMid ?? 0);
              rig.eqHigh.gain.value = (tFx?.eqHigh ?? 0) + (cFx?.eqHigh ?? 0) + (master?.eqHigh ?? 0);
              const compOn = Boolean(tFx?.compressorEnabled || cFx?.compressorEnabled || master?.compressorEnabled);
              rig.comp.threshold.value = compOn ? (cFx?.compressorThreshold ?? tFx?.compressorThreshold ?? -18) : 0;
              rig.comp.ratio.value = compOn ? (cFx?.compressorRatio ?? tFx?.compressorRatio ?? 4) : 1;
              rig.gain.gain.value = clamp(gainVal, 0, 2);
              mediaEl.volume = 1;
            } else {
              mediaEl.volume = clamp(gainVal, 0, 1);
            }
          } else {
            mediaEl.volume = clamp(gainVal, 0, 1);
          }
        }

        if (isPlaying && !clip.reversed) {
          if (Math.abs(mediaEl.currentTime - desiredSourceTime) > 0.24) {
            mediaEl.currentTime = desiredSourceTime;
          }
          if (mediaEl.paused && mediaEl.readyState >= 2) {
            mediaEl.play().catch(() => undefined);
          }
        } else {
          if (!mediaEl.paused) mediaEl.pause();
          if (Math.abs(mediaEl.currentTime - desiredSourceTime) > 0.025 && mediaEl.readyState >= 1) {
            mediaEl.currentTime = desiredSourceTime;
          }
        }
      }
    };

    syncClipList(clips, tracks, currentTime, false, 1, 0);

    renderProjectFrame(
      ctx,
      project,
      currentTime,
      renderMap,
      project.canvas.width,
      project.canvas.height,
      rendererPreference,
      editingSequenceId
    );
    const backend = sharedHybridCompositor.getLastBackendUsed();
    if (backend !== activeRendererBackend) {
      setActiveRendererBackend(backend);
    }
  }, [
    project,
    activeSequence,
    currentTime,
    isPlaying,
    masterMuted,
    rendererPreference,
    editingSequenceId,
    activeRendererBackend,
    setActiveRendererBackend,
    ensureAudioRig,
  ]);

  useEffect(() => {
    syncAndDraw();
  }, [syncAndDraw]);

  useEffect(() => {
    const pool = mediaElementsRef.current;
    const onSeeked = () => syncAndDraw();
    for (const el of pool.values()) {
      if (el instanceof HTMLVideoElement) {
        el.addEventListener('seeked', onSeeked);
        el.addEventListener('loadeddata', onSeeked);
      } else if (el instanceof HTMLImageElement) {
        el.addEventListener('load', onSeeked);
      }
    }
    return () => {
      for (const el of pool.values()) {
        if (el instanceof HTMLVideoElement) {
          el.removeEventListener('seeked', onSeeked);
          el.removeEventListener('loadeddata', onSeeked);
        } else if (el instanceof HTMLImageElement) {
          el.removeEventListener('load', onSeeked);
        }
      }
    };
  }, [project.clips, project.sequences, activeSequence, syncAndDraw]);

  const interactionRef = useRef<{
    mode: 'move' | 'scale' | 'rotate';
    clipId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    origScale: number;
    origRotation: number;
    centerX: number;
    centerY: number;
  } | null>(null);

  const clientToCanvasCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * project.canvas.width,
      y: ((clientY - rect.top) / rect.height) * project.canvas.height,
    };
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = clientToCanvasCoords(e.clientX, e.clientY);
    const hit = hitTestVisualClip(project, currentTime, x, y, editingSequenceId);
    if (!hit) {
      dispatch({ type: 'SELECT_CLIP', clipId: null });
      return;
    }
    dispatch({ type: 'SELECT_CLIP', clipId: hit.id });

    const tracks = activeSequence ? activeSequence.tracks : project.tracks;
    const track = tracks.find((t) => t.id === hit.trackId);
    if (track?.locked || editingSequenceId) return;

    dispatch({ type: 'RECORD_SNAPSHOT' });
    interactionRef.current = {
      mode: 'move',
      clipId: hit.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: hit.transform.x,
      origY: hit.transform.y,
      origScale: hit.transform.scale,
      origRotation: hit.transform.rotation,
      centerX: 0,
      centerY: 0,
    };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent) => {
    const inter = interactionRef.current;
    if (!inter) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleRatio = project.canvas.width / rect.width;

    if (inter.mode === 'move') {
      const dx = (e.clientX - inter.startClientX) * scaleRatio;
      const dy = (e.clientY - inter.startClientY) * scaleRatio;
      let nextX = Math.round(inter.origX + dx);
      let nextY = Math.round(inter.origY + dy);

      const snapX = Math.abs(nextX) < 16;
      const snapY = Math.abs(nextY) < 16;
      if (snapX) nextX = 0;
      if (snapY) nextY = 0;
      setSnapGuide({ x: snapX, y: snapY });

      const targetClip = project.clips.find((c) => c.id === inter.clipId);
      if (targetClip) {
        dispatch({
          type: 'UPDATE_CLIP',
          clipId: inter.clipId,
          patch: { transform: { ...targetClip.transform, x: nextX, y: nextY } },
          pushHistory: false,
        });
      }
    } else if (inter.mode === 'scale') {
      const dx = (e.clientX - inter.startClientX) * scaleRatio;
      const targetClip = project.clips.find((c) => c.id === inter.clipId);
      if (targetClip) {
        const deltaScale = dx / Math.max(120, targetClip.transform.width * 0.5);
        const nextScale = clamp(Math.round((inter.origScale + deltaScale) * 100) / 100, 0.15, 4);
        dispatch({
          type: 'UPDATE_CLIP',
          clipId: inter.clipId,
          patch: { transform: { ...targetClip.transform, scale: nextScale } },
          pushHistory: false,
        });
      }
    } else if (inter.mode === 'rotate') {
      const angle = Math.atan2(e.clientY - inter.centerY, e.clientX - inter.centerX);
      const deg = Math.round((angle * 180) / Math.PI + 90);
      const targetClip = project.clips.find((c) => c.id === inter.clipId);
      if (targetClip) {
        dispatch({
          type: 'UPDATE_CLIP',
          clipId: inter.clipId,
          patch: { transform: { ...targetClip.transform, rotation: ((deg + 180) % 360) - 180 } },
          pushHistory: false,
        });
      }
    }
  };

  const handleCanvasPointerUp = () => {
    interactionRef.current = null;
    setSnapGuide({ x: false, y: false });
  };

  const selectedOverlay = useMemo(() => {
    if (!selectedClip || selectedClip.type === 'audio' || editingSequenceId) return null;
    if (currentTime < selectedClip.startTime || currentTime > selectedClip.startTime + selectedClip.duration) {
      return null;
    }
    const track = project.tracks.find((t) => t.id === selectedClip.trackId);
    if (track?.hidden) return null;

    const bounds = getClipScreenBounds(
      selectedClip,
      project.canvas.width,
      project.canvas.height,
      currentTime - selectedClip.startTime
    );
    const sx = displayDimensions.width / project.canvas.width;
    const sy = displayDimensions.height / project.canvas.height;
    return {
      cx: bounds.cx * sx,
      cy: bounds.cy * sy,
      w: bounds.w * sx,
      h: bounds.h * sy,
      rotation: bounds.rotation,
    };
  }, [selectedClip, editingSequenceId, currentTime, project.tracks, project.canvas.width, project.canvas.height, displayDimensions]);

  const toggleFullscreen = () => {
    const el = stageContainerRef.current?.parentElement;
    if (!el) return;
    if (!document.fullscreenElement) el.requestFullscreen?.().catch(() => undefined);
    else document.exitFullscreen?.().catch(() => undefined);
  };

  const stepFrame = (dir: -1 | 1) => {
    const step = 1 / project.canvas.fps;
    setPlayhead(clamp(currentTime + dir * step, 0, Math.max(duration, 0)));
  };

  return (
    <section
      aria-label="Video preview"
      className="flex-1 flex flex-col bg-[#07090C] min-w-0 min-h-0 select-none"
    >
      {/* Top Preview Info Strip */}
      <div className="h-9 px-4 border-b border-white/[0.06] bg-[#0B0D11] flex items-center justify-between text-xs text-[#94A3B8] shrink-0 gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setActiveLeftTab('canvas')}
            className="hover:text-[#F1F3F5] transition-colors font-mono truncate"
            title="Change canvas aspect ratio"
          >
            {project.canvas.preset.toUpperCase()} · {project.canvas.width}×{project.canvas.height} · {project.canvas.fps} fps
          </button>

          {activeSequence && (
            <div className="flex items-center gap-1.5 text-[11px] bg-blue-600/15 border border-blue-500/30 rounded px-2 py-0.5 text-blue-300">
              <Layers className="w-3 h-3" />
              <span className="truncate max-w-[120px]">{activeSequence.name}</span>
              <button
                type="button"
                onClick={() => {
                  setEditingSequenceId(null);
                  setPlayhead(0);
                }}
                className="underline hover:text-white ml-1"
              >
                Exit
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Active Renderer Label */}
          <span
            className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#181C25] border border-white/[0.06] text-[10px] font-mono text-[#94A3B8]"
            title="Active compositor pipeline"
          >
            <Cpu className="w-3 h-3 text-blue-400" />
            {activeRendererBackend === 'webgpu' ? 'WebGPU' : activeRendererBackend === 'webgl2' ? 'WebGL2' : 'Canvas 2D'}
          </span>

          {/* Proxy Toggle */}
          {hasAnyProxy && (
            <button
              type="button"
              onClick={() => setUseProxies(!useProxies)}
              title="Toggle 640p editing proxies for smoother playback"
              className={`px-2 py-0.5 rounded text-[11px] font-mono border transition-colors ${
                useProxies
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'border-white/10 text-[#94A3B8] hover:text-white'
              }`}
            >
              Proxy {useProxies ? 'ON' : 'OFF'}
            </button>
          )}

          <div className="h-3.5 w-px bg-white/10" aria-hidden="true" />

          {(['fit', '50', '100'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setZoomMode(mode)}
              className={`px-2 py-0.5 rounded text-[11px] font-mono transition-colors ${
                zoomMode === mode
                  ? 'bg-[#181C25] text-[#F1F3F5] border border-white/10'
                  : 'text-[#94A3B8] hover:text-white'
              }`}
            >
              {mode === 'fit' ? 'Fit' : `${mode}%`}
            </button>
          ))}
        </div>
      </div>

      {/* Canvas Viewport */}
      <div
        ref={stageContainerRef}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        className="flex-1 relative overflow-auto flex items-center justify-center p-4"
      >
        <div
          className="relative shadow-2xl ring-1 ring-white/10 shrink-0"
          style={{ width: displayDimensions.width, height: displayDimensions.height }}
        >
          <canvas
            ref={canvasRef}
            width={project.canvas.width}
            height={project.canvas.height}
            onPointerDown={handleCanvasPointerDown}
            style={{ width: displayDimensions.width, height: displayDimensions.height }}
            className="block cursor-default"
          />

          {snapGuide.x && (
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-blue-500/80" />
          )}
          {snapGuide.y && (
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-blue-500/80" />
          )}

          {selectedOverlay && selectedClipId && (
            <div
              className="pointer-events-none absolute border border-blue-400"
              style={{
                left: selectedOverlay.cx - selectedOverlay.w / 2,
                top: selectedOverlay.cy - selectedOverlay.h / 2,
                width: selectedOverlay.w,
                height: selectedOverlay.h,
                transform: `rotate(${selectedOverlay.rotation}deg)`,
              }}
            >
              <button
                type="button"
                aria-label="Rotate clip"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  const parentRect = e.currentTarget.parentElement?.getBoundingClientRect();
                  if (!parentRect || !selectedClip) return;
                  dispatch({ type: 'RECORD_SNAPSHOT' });
                  interactionRef.current = {
                    mode: 'rotate',
                    clipId: selectedClip.id,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    origX: selectedClip.transform.x,
                    origY: selectedClip.transform.y,
                    origScale: selectedClip.transform.scale,
                    origRotation: selectedClip.transform.rotation,
                    centerX: parentRect.left + parentRect.width / 2,
                    centerY: parentRect.top + parentRect.height / 2,
                  };
                }}
                className="pointer-events-auto absolute -top-7 left-1/2 -translate-x-1/2 w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shadow cursor-grab"
              >
                <RotateCw className="w-3 h-3" />
              </button>

              {(['tl', 'tr', 'bl', 'br'] as const).map((corner) => {
                const posClass =
                  corner === 'tl'
                    ? '-top-1.5 -left-1.5 cursor-nwse-resize'
                    : corner === 'tr'
                    ? '-top-1.5 -right-1.5 cursor-nesw-resize'
                    : corner === 'bl'
                    ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                    : '-bottom-1.5 -right-1.5 cursor-nwse-resize';

                return (
                  <div
                    key={corner}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      if (!selectedClip) return;
                      dispatch({ type: 'RECORD_SNAPSHOT' });
                      interactionRef.current = {
                        mode: 'scale',
                        clipId: selectedClip.id,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        origX: selectedClip.transform.x,
                        origY: selectedClip.transform.y,
                        origScale: selectedClip.transform.scale,
                        origRotation: selectedClip.transform.rotation,
                        centerX: 0,
                        centerY: 0,
                      };
                    }}
                    className={`pointer-events-auto absolute w-3 h-3 bg-white border-2 border-blue-500 rounded-sm ${posClass}`}
                  />
                );
              })}
            </div>
          )}

          {project.clips.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center p-6">
              <p className="text-sm font-medium text-[#CBD5E1]">Canvas Ready</p>
              <p className="text-xs text-[#64748B] mt-1 max-w-xs">
                Import media, add overlays, or open AI Studio from the left rail to build your timeline.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Transport Bar */}
      <div className="h-11 px-4 bg-[#0B0D11] border-t border-white/[0.08] flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-1.5 text-xs font-mono shrink-0">
          <span className="text-[#F1F3F5] font-medium">{formatTimecode(currentTime, true, project.canvas.fps)}</span>
          <span className="text-[#475569]">/</span>
          <span className="text-[#94A3B8]">{formatTimecode(duration)}</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setPlayhead(0)}
            title="Jump to start"
            aria-label="Jump to start"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            <SkipBack className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => stepFrame(-1)}
            title="Previous frame (Left Arrow)"
            aria-label="Previous frame"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={togglePlay}
            title="Play / Pause (Space)"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="w-8 h-8 rounded-full bg-blue-600 hover:bg-blue-500 text-white flex items-center justify-center transition-colors mx-1"
          >
            {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>
          <button
            type="button"
            onClick={() => stepFrame(1)}
            title="Next frame (Right Arrow)"
            aria-label="Next frame"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setPlayhead(duration)}
            title="Jump to end"
            aria-label="Jump to end"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            <SkipForward className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setMasterMuted(!masterMuted)}
            title={masterMuted ? 'Unmute preview audio' : 'Mute preview audio'}
            aria-label={masterMuted ? 'Unmute preview audio' : 'Mute preview audio'}
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            {masterMuted ? <VolumeX className="w-4 h-4 text-red-400" /> : <Volume2 className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={toggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen preview'}
            aria-label="Toggle fullscreen preview"
            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
          >
            {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </section>
  );
};
