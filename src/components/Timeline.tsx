import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Film,
  Flag,
  FolderKanban,
  Layers,
  Lock,
  Magnet,
  Music,
  Plus,
  Scissors,
  Shapes,
  Trash2,
  Type,
  Unlock,
  Video,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useEditor } from '../state/EditorContext';
import {
  createClipFromAsset,
  findNonOverlappingTime,
  isTrackCompatible,
} from '../state/editorReducer';
import type { TimelineClip, TimelineMarker, TimelineToolMode, Track, TrackType } from '../types/editor';
import { clamp, formatTimecode } from '../utils/timecode';

const TRACK_HEADER_W = 192;
const TRACK_HEIGHT = 54;

function getTrackColor(type: TrackType) {
  switch (type) {
    case 'video':
      return { bar: 'bg-indigo-500/25 border-indigo-400/50', accent: 'text-indigo-300', dot: 'bg-indigo-400' };
    case 'overlay':
      return { bar: 'bg-violet-500/25 border-violet-400/50', accent: 'text-violet-300', dot: 'bg-violet-400' };
    case 'text':
      return { bar: 'bg-amber-500/25 border-amber-400/50', accent: 'text-amber-300', dot: 'bg-amber-400' };
    case 'audio':
      return { bar: 'bg-emerald-500/25 border-emerald-400/50', accent: 'text-emerald-300', dot: 'bg-emerald-400' };
  }
}

const TOOL_MODES: { id: TimelineToolMode; label: string; tip: string }[] = [
  { id: 'select', label: 'Select', tip: 'Move and trim clips normally' },
  { id: 'ripple', label: 'Ripple', tip: 'Trim and delete while closing gaps' },
  { id: 'roll', label: 'Roll', tip: 'Drag shared edit point between adjacent clips' },
  { id: 'slip', label: 'Slip', tip: 'Shift source in/out without moving clip on timeline' },
  { id: 'slide', label: 'Slide', tip: 'Slide clip between neighboring clips' },
];

export const Timeline: React.FC = () => {
  const {
    project,
    assets,
    selectedClip,
    selectedClipId,
    multiSelectedClipIds,
    setMultiSelectedClipIds,
    currentTime,
    duration,
    timelineZoom,
    snapEnabled,
    rippleDelete,
    timelineToolMode,
    setTimelineToolMode,
    editingSequenceId,
    setEditingSequenceId,
    setPlayhead,
    setTimelineZoom,
    setSnapEnabled,
    setRippleDelete,
    dispatch,
    showToast,
  } = useEditor();

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [snapGuideTime, setSnapGuideTime] = useState<number | null>(null);
  const [showAddTrackMenu, setShowAddTrackMenu] = useState(false);
  const [editingMarker, setEditingMarker] = useState<TimelineMarker | null>(null);

  const assetsMap = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  const activeSequence = useMemo(
    () => (editingSequenceId ? (project.sequences ?? []).find((s) => s.id === editingSequenceId) ?? null : null),
    [project.sequences, editingSequenceId]
  );

  const displayedTracks = activeSequence ? activeSequence.tracks : project.tracks;
  const displayedClips = activeSequence ? activeSequence.clips : project.clips;

  const groupMap = useMemo(
    () => new Map((project.trackGroups ?? []).map((g) => [g.id, g])),
    [project.trackGroups]
  );

  const visibleTracks = useMemo(
    () =>
      displayedTracks.filter((t) => {
        if (!t.groupId) return true;
        const grp = groupMap.get(t.groupId);
        return !grp?.collapsed;
      }),
    [displayedTracks, groupMap]
  );

  const totalTimelineSeconds = Math.max(24, duration + 10, currentTime + 6);
  const timelineWidthPx = Math.max(800, Math.ceil(totalTimelineSeconds * timelineZoom));

  const tickStep = useMemo(() => {
    if (timelineZoom >= 110) return 1;
    if (timelineZoom >= 55) return 2;
    if (timelineZoom >= 28) return 5;
    return 10;
  }, [timelineZoom]);

  const ticks = useMemo(() => {
    const arr: number[] = [];
    for (let t = 0; t <= totalTimelineSeconds; t += tickStep) arr.push(t);
    return arr;
  }, [totalTimelineSeconds, tickStep]);

  const computeSnap = (rawTime: number, ignoreClipId?: string): { snapped: number; guide: number | null } => {
    if (!snapEnabled) return { snapped: Math.max(0, rawTime), guide: null };
    const thresholdSec = 8 / timelineZoom;
    const candidates = [0, currentTime];
    for (const m of project.markers ?? []) candidates.push(m.time);
    for (const c of displayedClips) {
      if (c.id === ignoreClipId) continue;
      candidates.push(c.startTime, c.startTime + c.duration);
    }

    let best = rawTime;
    let minDist = thresholdSec;
    let guide: number | null = null;

    for (const target of candidates) {
      const dist = Math.abs(rawTime - target);
      if (dist < minDist) {
        minDist = dist;
        best = target;
        guide = target;
      }
    }
    return { snapped: Math.max(0, Math.round(best * 1000) / 1000), guide };
  };

  const scrubFromClientX = (clientX: number) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const xInLane = clientX - rect.left + container.scrollLeft - TRACK_HEADER_W;
    setPlayhead(Math.max(0, xInLane / timelineZoom));
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    scrubFromClientX(e.clientX);
    const onMove = (ev: PointerEvent) => scrubFromClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startClipDrag = (
    e: React.PointerEvent,
    clip: TimelineClip,
    mode: 'move' | 'trim-left' | 'trim-right'
  ) => {
    e.stopPropagation();
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      setMultiSelectedClipIds((prev) =>
        prev.includes(clip.id) ? prev.filter((id) => id !== clip.id) : [...prev, clip.id]
      );
    } else {
      setMultiSelectedClipIds([clip.id]);
    }
    dispatch({ type: 'SELECT_CLIP', clipId: clip.id });

    if (activeSequence) return; // Nested view is inspect-only unless exited

    const track = project.tracks.find((t) => t.id === clip.trackId);
    if (track?.locked) {
      showToast('Track is locked', 'info');
      return;
    }

    // Determine effective drag behavior under active TimelineToolMode
    const effectiveMode =
      mode === 'move' && timelineToolMode === 'slip'
        ? 'slip'
        : mode === 'move' && timelineToolMode === 'slide'
        ? 'slide'
        : (mode === 'trim-left' || mode === 'trim-right') && timelineToolMode === 'roll'
        ? mode === 'trim-right'
          ? 'roll-right'
          : 'roll-left'
        : mode;

    // Look up adjacent neighbor for Roll Edit
    const trackClips = project.clips
      .filter((c) => c.trackId === clip.trackId)
      .sort((a, b) => a.startTime - b.startTime);
    const clipIndex = trackClips.findIndex((c) => c.id === clip.id);
    const leftNeighbor = clipIndex > 0 ? trackClips[clipIndex - 1] : null;
    const rightNeighbor = clipIndex < trackClips.length - 1 ? trackClips[clipIndex + 1] : null;

    dispatch({ type: 'RECORD_SNAPSHOT' });
    const startX = e.clientX;
    let lastClientX = e.clientX;
    const origStart = clip.startTime;
    const origDur = clip.duration;
    const origTrim = clip.trimStart;
    const origTrackId = clip.trackId;
    const speed = clip.speed || 1;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const stepDx = ev.clientX - lastClientX;
      lastClientX = ev.clientX;
      const dt = dx / timelineZoom;
      const stepDt = stepDx / timelineZoom;

      if (effectiveMode === 'slip') {
        dispatch({
          type: 'SLIP_CLIP',
          clipId: clip.id,
          deltaSeconds: -stepDt,
          pushHistory: false,
        });
        return;
      }

      if (effectiveMode === 'slide') {
        dispatch({
          type: 'SLIDE_CLIP',
          clipId: clip.id,
          newStartTime: Math.max(0, origStart + dt),
          pushHistory: false,
        });
        return;
      }

      if (effectiveMode === 'roll-right' && rightNeighbor && Math.abs((origStart + origDur) - rightNeighbor.startTime) < 0.25) {
        dispatch({
          type: 'ROLL_EDIT',
          leftClipId: clip.id,
          rightClipId: rightNeighbor.id,
          newBoundaryTime: origStart + origDur + dt,
          pushHistory: false,
        });
        return;
      }

      if (effectiveMode === 'roll-left' && leftNeighbor && Math.abs((leftNeighbor.startTime + leftNeighbor.duration) - origStart) < 0.25) {
        dispatch({
          type: 'ROLL_EDIT',
          leftClipId: leftNeighbor.id,
          rightClipId: clip.id,
          newBoundaryTime: origStart + dt,
          pushHistory: false,
        });
        return;
      }

      if (mode === 'move') {
        const rawStart = Math.max(0, origStart + dt);
        const startSnap = computeSnap(rawStart, clip.id);
        const endSnap = computeSnap(rawStart + origDur, clip.id);

        let nextStart = rawStart;
        let guide: number | null = null;
        if (startSnap.guide !== null) {
          nextStart = startSnap.snapped;
          guide = startSnap.guide;
        } else if (endSnap.guide !== null) {
          nextStart = Math.max(0, endSnap.snapped - origDur);
          guide = endSnap.guide;
        }
        setSnapGuideTime(guide);

        let nextTrackId = origTrackId;
        const container = scrollContainerRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          const rulerOffset = 28;
          const relY = ev.clientY - rect.top + container.scrollTop - rulerOffset;
          const rowIdx = Math.floor(relY / TRACK_HEIGHT);
          const hoveredTrack = visibleTracks[rowIdx];
          if (hoveredTrack && !hoveredTrack.locked && isTrackCompatible(hoveredTrack.type, clip.type)) {
            nextTrackId = hoveredTrack.id;
          }
        }

        dispatch({
          type: 'UPDATE_CLIP',
          clipId: clip.id,
          patch: { startTime: Math.round(nextStart * 1000) / 1000, trackId: nextTrackId },
          pushHistory: false,
        });
      } else if (mode === 'trim-left') {
        const maxDelta = origDur - 0.2;
        const minDelta =
          clip.type === 'video' || clip.type === 'audio'
            ? Math.max(-origStart, -origTrim / speed)
            : -origStart;
        const clampedDt = clamp(dt, minDelta, maxDelta);
        const { snapped, guide } = computeSnap(origStart + clampedDt, clip.id);
        const finalDt = clamp(snapped - origStart, minDelta, maxDelta);
        setSnapGuideTime(guide);

        dispatch({
          type: 'UPDATE_CLIP',
          clipId: clip.id,
          patch: {
            startTime: Math.round((origStart + finalDt) * 1000) / 1000,
            duration: Math.round((origDur - finalDt) * 1000) / 1000,
            trimStart:
              clip.type === 'video' || clip.type === 'audio'
                ? Math.max(0, Math.round((origTrim + finalDt * speed) * 1000) / 1000)
                : origTrim,
          },
          pushHistory: false,
        });
      } else if (mode === 'trim-right') {
        const maxDur =
          clip.type === 'video' || clip.type === 'audio'
            ? Math.max(0.2, (clip.sourceDuration - origTrim) / speed)
            : 3600;
        const rawEnd = origStart + clamp(origDur + dt, 0.2, maxDur);
        const { snapped, guide } = computeSnap(rawEnd, clip.id);
        setSnapGuideTime(guide);
        const nextDur = clamp(snapped - origStart, 0.2, maxDur);

        dispatch({
          type: 'UPDATE_CLIP',
          clipId: clip.id,
          patch: { duration: Math.round(nextDur * 1000) / 1000 },
          pushHistory: false,
        });
      }
    };

    const onUp = () => {
      setSnapGuideTime(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleSplitAtPlayhead = () => {
    let target = selectedClip;
    if (
      !target ||
      currentTime <= target.startTime + 0.1 ||
      currentTime >= target.startTime + target.duration - 0.1
    ) {
      target =
        project.clips.find(
          (c) => currentTime > c.startTime + 0.1 && currentTime < c.startTime + c.duration - 0.1
        ) || null;
    }

    if (!target) {
      showToast('Position the playhead inside a clip to split it', 'info');
      return;
    }
    dispatch({ type: 'SPLIT_CLIP', clipId: target.id, splitTime: currentTime });
  };

  const handleCreateCompoundClip = () => {
    const ids = multiSelectedClipIds.length >= 2 ? multiSelectedClipIds : selectedClipId ? [selectedClipId] : [];
    if (ids.length === 0) {
      showToast('Shift-click 2+ clips or select a clip to create a compound clip', 'info');
      return;
    }
    dispatch({ type: 'CREATE_COMPOUND_CLIP', clipIds: ids });
    setMultiSelectedClipIds([]);
    showToast('Created compound sequence clip', 'success');
  };

  const handleCreateMultiCam = () => {
    const visualIds = multiSelectedClipIds.filter((id) => {
      const c = project.clips.find((cl) => cl.id === id);
      return c && (c.type === 'video' || c.type === 'image');
    });
    if (visualIds.length < 2) {
      showToast('Shift-click 2+ video/image clips to create a Multi-Cam group', 'info');
      return;
    }
    dispatch({ type: 'CREATE_MULTICAM_GROUP', clipIds: visualIds });
    showToast(`Created ${visualIds.length}-angle Multi-Cam group`, 'success');
  };

  const handleGroupTracks = () => {
    const videoAndOverlay = project.tracks.filter((t) => t.type === 'video' || t.type === 'overlay').map((t) => t.id);
    if (videoAndOverlay.length === 0) return;
    dispatch({
      type: 'GROUP_TRACKS',
      name: `Visual Group ${(project.trackGroups?.length ?? 0) + 1}`,
      trackIds: videoAndOverlay,
    });
    showToast('Grouped visual tracks', 'success');
  };

  const handleTrackDrop = (e: React.DragEvent, track: Track) => {
    e.preventDefault();
    if (activeSequence) return;
    const assetId = e.dataTransfer.getData('application/x-clipforge-asset');
    if (!assetId) return;
    const asset = assetsMap.get(assetId);
    if (!asset) return;
    if (asset.missing) {
      showToast(`"${asset.name}" is missing media — relink first`, 'error');
      return;
    }
    if (track.locked) {
      showToast(`${track.name} is locked`, 'error');
      return;
    }
    if (!isTrackCompatible(track.type, asset.type)) {
      showToast(`${asset.type} cannot be dropped on ${track.name}`, 'error');
      return;
    }

    const container = scrollContainerRef.current;
    let dropTime = currentTime;
    if (container) {
      const rect = container.getBoundingClientRect();
      const xInLane = e.clientX - rect.left + container.scrollLeft - TRACK_HEADER_W;
      dropTime = Math.max(0, xInLane / timelineZoom);
    }

    const estDur = asset.type === 'image' ? 5 : Math.max(0.5, asset.duration || 5);
    const startTime = findNonOverlappingTime(project.clips, track.id, dropTime, estDur);
    const clip = createClipFromAsset(asset, track.id, startTime, project.canvas);
    dispatch({ type: 'ADD_CLIP', clip });
  };

  const handleFitZoom = () => {
    const container = scrollContainerRef.current;
    if (!container || duration <= 0) {
      setTimelineZoom(64);
      return;
    }
    const avail = Math.max(300, container.clientWidth - TRACK_HEADER_W - 60);
    setTimelineZoom(clamp(Math.round(avail / Math.max(duration, 4)), 15, 180));
  };

  return (
    <section
      aria-label="Multi-track timeline"
      className="h-76 bg-[#0B0D11] border-t border-white/[0.08] flex flex-col shrink-0 select-none"
    >
      {/* Timeline Action Toolbar */}
      <div className="h-10 px-3 bg-[#12151C] border-b border-white/[0.08] flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Edit Tool Modes */}
          <div className="flex items-center rounded bg-[#0B0D11] border border-white/[0.08] p-0.5 mr-1">
            {TOOL_MODES.map((tool) => (
              <button
                key={tool.id}
                type="button"
                title={tool.tip}
                onClick={() => {
                  setTimelineToolMode(tool.id);
                  if (tool.id === 'ripple') setRippleDelete(true);
                }}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${
                  timelineToolMode === tool.id
                    ? 'bg-blue-600 text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                {tool.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleSplitAtPlayhead}
            title="Split clip at playhead (S)"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#181C25] hover:bg-[#222834] border border-white/[0.08] text-xs font-medium text-[#F1F3F5] transition-colors whitespace-nowrap"
          >
            <Scissors className="w-3.5 h-3.5 text-blue-400" />
            <span>Split</span>
          </button>

          <button
            type="button"
            disabled={!selectedClipId}
            onClick={() => selectedClipId && dispatch({ type: 'DUPLICATE_CLIP', clipId: selectedClipId })}
            title="Duplicate selected clip (Ctrl+D)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/[0.06] text-xs text-[#CBD5E1] disabled:opacity-30 disabled:pointer-events-none transition-colors whitespace-nowrap"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={!selectedClipId}
            onClick={() =>
              selectedClipId &&
              dispatch({ type: 'DELETE_CLIP', clipId: selectedClipId, ripple: rippleDelete || timelineToolMode === 'ripple' })
            }
            title="Delete selected clip (Del)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-red-500/15 text-xs text-[#CBD5E1] hover:text-red-300 disabled:opacity-30 disabled:pointer-events-none transition-colors whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <div className="h-4 w-px bg-white/[0.08] mx-0.5" aria-hidden="true" />

          <button
            type="button"
            onClick={() =>
              dispatch({
                type: 'ADD_MARKER',
                time: currentTime,
                label: `Marker ${(project.markers?.length ?? 0) + 1}`,
              })
            }
            title="Add timeline marker at playhead (M)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/[0.06] text-xs text-[#CBD5E1] transition-colors whitespace-nowrap"
          >
            <Flag className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden xl:inline">Marker</span>
          </button>

          <button
            type="button"
            disabled={!selectedClipId && multiSelectedClipIds.length === 0}
            onClick={handleCreateCompoundClip}
            title="Nest selected clip(s) into a Compound Clip"
            className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/[0.06] text-xs text-[#CBD5E1] disabled:opacity-30 transition-colors whitespace-nowrap"
          >
            <Layers className="w-3.5 h-3.5 text-violet-400" />
            <span className="hidden xl:inline">Compound</span>
          </button>

          <button
            type="button"
            disabled={multiSelectedClipIds.length < 2}
            onClick={handleCreateMultiCam}
            title="Group 2+ Shift-selected video clips into a Multi-Cam angle group"
            className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/[0.06] text-xs text-[#CBD5E1] disabled:opacity-30 transition-colors whitespace-nowrap"
          >
            <Video className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden xl:inline">Multi-Cam</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowAddTrackMenu((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-white/[0.06] text-xs font-medium text-[#CBD5E1] transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Track</span>
            </button>

            {showAddTrackMenu && (
              <div
                onMouseLeave={() => setShowAddTrackMenu(false)}
                className="absolute left-0 bottom-8 w-48 rounded-md bg-[#181C25] border border-white/15 shadow-xl py-1 z-30"
              >
                {(
                  [
                    { type: 'video', label: 'Video Track', icon: Film },
                    { type: 'overlay', label: 'Overlay Track', icon: Shapes },
                    { type: 'text', label: 'Text / Subtitle Track', icon: Type },
                    { type: 'audio', label: 'Audio Track', icon: Music },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.type}
                      type="button"
                      onClick={() => {
                        dispatch({ type: 'ADD_TRACK', trackType: item.type });
                        setShowAddTrackMenu(false);
                      }}
                      className="w-full px-3 py-1.5 text-left text-xs text-[#F1F3F5] hover:bg-white/[0.08] flex items-center gap-2"
                    >
                      <Icon className="w-3.5 h-3.5 text-[#94A3B8]" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
                <div className="my-1 border-t border-white/[0.08]" />
                <button
                  type="button"
                  onClick={() => {
                    handleGroupTracks();
                    setShowAddTrackMenu(false);
                  }}
                  className="w-full px-3 py-1.5 text-left text-xs text-[#F1F3F5] hover:bg-white/[0.08] flex items-center gap-2"
                >
                  <FolderKanban className="w-3.5 h-3.5 text-blue-400" />
                  <span>Group Visual Tracks</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Right: Snap, Ripple & Zoom */}
        <div className="flex items-center gap-2 shrink-0">
          {selectedClip?.type === 'compound' && selectedClip.sequenceId && !editingSequenceId && (
            <>
              <button
                type="button"
                onClick={() => setEditingSequenceId(selectedClip.sequenceId!)}
                className="px-2 py-0.5 rounded bg-violet-600/20 border border-violet-500/40 text-[11px] font-medium text-violet-300 hover:bg-violet-600/30"
              >
                Open Compound
              </button>
              <button
                type="button"
                onClick={() => {
                  dispatch({ type: 'DECOMPOSE_COMPOUND_CLIP', clipId: selectedClip.id });
                  showToast('Decomposed compound clip onto timeline', 'success');
                }}
                className="px-2 py-0.5 rounded bg-[#181C25] border border-white/10 text-[11px] font-medium text-[#CBD5E1] hover:text-white"
              >
                Un-nest
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setSnapEnabled(!snapEnabled)}
            title="Toggle timeline edge snapping"
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium border transition-colors whitespace-nowrap ${
              snapEnabled
                ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                : 'border-transparent text-[#94A3B8] hover:text-white'
            }`}
          >
            <Magnet className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Snap</span>
          </button>

          <button
            type="button"
            onClick={() => setRippleDelete(!rippleDelete)}
            title="Auto-close gaps when deleting clips"
            className={`px-2 py-1 rounded text-xs font-medium border transition-colors whitespace-nowrap ${
              rippleDelete
                ? 'bg-blue-600/20 border-blue-500/40 text-blue-300'
                : 'border-transparent text-[#94A3B8] hover:text-white'
            }`}
          >
            Ripple
          </button>

          <div className="h-4 w-px bg-white/[0.08] mx-0.5" aria-hidden="true" />

          <button
            type="button"
            onClick={() => setTimelineZoom((z) => clamp(z - 15, 15, 200))}
            aria-label="Zoom out timeline"
            className="p-1 rounded text-[#94A3B8] hover:text-white"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <input
            type="range"
            min={15}
            max={200}
            value={timelineZoom}
            onChange={(e) => setTimelineZoom(Number(e.target.value))}
            aria-label="Timeline zoom"
            className="w-20 studio-slider"
          />
          <button
            type="button"
            onClick={() => setTimelineZoom((z) => clamp(z + 15, 15, 200))}
            aria-label="Zoom in timeline"
            className="p-1 rounded text-[#94A3B8] hover:text-white"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleFitZoom}
            className="px-2 py-0.5 rounded text-[11px] font-mono text-[#94A3B8] hover:text-white hover:bg-white/[0.06]"
          >
            Fit
          </button>
        </div>
      </div>

      {/* Live Multi-Cam Angle Switcher Strip */}
      {(project.multiCamGroups?.length ?? 0) > 0 && !activeSequence && (
        <div className="px-3 py-1 bg-[#141923] border-b border-white/[0.08] flex items-center gap-3 overflow-x-auto text-xs">
          {project.multiCamGroups!.map((group) => {
            let activeAtPlayhead = group.activeAngleIndex;
            const sorted = [...(group.cuts ?? [])].sort((a, b) => a.time - b.time);
            for (const c of sorted) {
              if (currentTime >= c.time) activeAtPlayhead = c.angleIndex;
            }
            return (
              <div key={group.id} className="flex items-center gap-1.5 shrink-0">
                <span className="text-[11px] font-medium text-cyan-300">{group.name}:</span>
                {group.angleClipIds.map((clipId, idx) => (
                  <button
                    key={clipId}
                    type="button"
                    onClick={() =>
                      dispatch({
                        type: 'SWITCH_MULTICAM_ANGLE',
                        groupId: group.id,
                        time: currentTime,
                        angleIndex: idx,
                      })
                    }
                    className={`px-2 py-0.5 rounded text-[11px] font-mono border transition-colors ${
                      activeAtPlayhead === idx
                        ? 'bg-cyan-600 text-white border-cyan-400'
                        : 'bg-[#0B0D11] text-[#94A3B8] border-white/10 hover:text-white'
                    }`}
                  >
                    Cam {idx + 1}
                  </button>
                ))}
                <span className="text-[10px] text-[#64748B]">({group.cuts.length} cuts)</span>
                <button
                  type="button"
                  title="Remove Multi-Cam group"
                  onClick={() => dispatch({ type: 'DELETE_MULTICAM_GROUP', groupId: group.id })}
                  className="text-[10px] text-red-400/80 hover:text-red-300 px-1"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Inline Marker Editor Popover Strip */}
      {editingMarker && (
        <div className="px-3 py-1.5 bg-[#181C25] border-b border-white/[0.08] flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <Flag className="w-3.5 h-3.5 text-amber-400" />
            <span className="font-mono text-[#94A3B8]">{formatTimecode(editingMarker.time)}</span>
            <input
              type="text"
              value={editingMarker.label}
              onChange={(e) => {
                const label = e.target.value;
                setEditingMarker({ ...editingMarker, label });
                dispatch({ type: 'UPDATE_MARKER', markerId: editingMarker.id, patch: { label } });
              }}
              className="rounded bg-[#0B0D11] border border-white/10 px-2 py-0.5 text-xs text-white outline-none w-48"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                dispatch({ type: 'DELETE_MARKER', markerId: editingMarker.id });
                setEditingMarker(null);
              }}
              className="text-red-400 hover:text-red-300"
            >
              Delete Marker
            </button>
            <button
              type="button"
              onClick={() => setEditingMarker(null)}
              className="text-[#94A3B8] hover:text-white"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Track Grid + Time Ruler */}
      <div ref={scrollContainerRef} className="flex-1 overflow-auto relative">
        <div className="relative min-h-full" style={{ width: TRACK_HEADER_W + timelineWidthPx }}>
          {/* Sticky Top Ruler Row */}
          <div className="sticky top-0 z-20 flex h-7 bg-[#0E1117] border-b border-white/[0.08]">
            <div
              className="sticky left-0 z-30 bg-[#12151C] border-r border-white/[0.08] px-3 flex items-center justify-between text-[11px] font-mono text-[#94A3B8] shrink-0"
              style={{ width: TRACK_HEADER_W }}
            >
              <span>{formatTimecode(currentTime, true, project.canvas.fps)}</span>
              {(project.trackGroups?.length ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={() => dispatch({ type: 'TOGGLE_GROUP_COLLAPSE', groupId: project.trackGroups![0].id })}
                  className="text-[10px] text-blue-400 hover:text-blue-300 flex items-center gap-0.5"
                  title="Toggle track group collapse"
                >
                  {project.trackGroups![0].collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  Grp
                </button>
              )}
            </div>

            <div
              onPointerDown={handleRulerPointerDown}
              className="relative flex-1 cursor-ew-resize"
              style={{ width: timelineWidthPx }}
            >
              {ticks.map((t) => (
                <div
                  key={t}
                  className="absolute top-0 bottom-0 border-l border-white/15 pl-1 flex items-start pt-1 pointer-events-none"
                  style={{ left: t * timelineZoom }}
                >
                  <span className="text-[10px] font-mono text-[#64748B] leading-none">
                    {formatTimecode(t).slice(0, 5)}
                  </span>
                </div>
              ))}

              {/* Timeline Marker Pins */}
              {(project.markers ?? []).map((marker) => (
                <button
                  key={marker.id}
                  type="button"
                  title={`${marker.label} (${formatTimecode(marker.time)})`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    setPlayhead(marker.time);
                    setEditingMarker(marker);
                  }}
                  style={{ left: marker.time * timelineZoom }}
                  className="absolute bottom-0 -translate-x-1/2 px-1 py-0.5 rounded-t bg-amber-500/90 text-[#0B0D11] text-[9px] font-semibold flex items-center gap-0.5 hover:bg-amber-400 z-20"
                >
                  <Flag className="w-2.5 h-2.5" />
                  <span className="max-w-[60px] truncate">{marker.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Tracks Rows */}
          <div className="relative">
            {visibleTracks.map((track) => {
              const colors = getTrackColor(track.type);
              const trackClips = displayedClips.filter((c) => c.trackId === track.id);
              const isVisualTrack = track.type !== 'audio';
              const isAudioCapable = track.type === 'audio' || track.type === 'video';

              return (
                <div
                  key={track.id}
                  className="flex border-b border-white/[0.06]"
                  style={{ height: TRACK_HEIGHT }}
                >
                  {/* Sticky Left Track Header */}
                  <div
                    className="sticky left-0 z-10 bg-[#12151C] border-r border-white/[0.08] px-2.5 flex items-center justify-between gap-1 shrink-0"
                    style={{ width: TRACK_HEADER_W }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`w-1.5 h-5 rounded-full shrink-0 ${colors.dot}`} />
                      <span className="text-xs font-medium text-[#CBD5E1] truncate" title={track.name}>
                        {track.name}
                      </span>
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      {isVisualTrack && (
                        <button
                          type="button"
                          onClick={() =>
                            dispatch({ type: 'TOGGLE_TRACK_FLAG', trackId: track.id, flag: 'hidden' })
                          }
                          title={track.hidden ? 'Show track' : 'Hide track'}
                          className={`p-1 rounded hover:bg-white/[0.08] ${
                            track.hidden ? 'text-amber-400' : 'text-[#64748B] hover:text-white'
                          }`}
                        >
                          {track.hidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                        </button>
                      )}
                      {isAudioCapable && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              dispatch({ type: 'TOGGLE_TRACK_FLAG', trackId: track.id, flag: 'solo' })
                            }
                            title="Solo track audio"
                            className={`px-1 py-0.5 rounded text-[10px] font-bold hover:bg-white/[0.08] ${
                              track.solo ? 'bg-amber-500/20 text-amber-300' : 'text-[#64748B] hover:text-white'
                            }`}
                          >
                            S
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              dispatch({ type: 'TOGGLE_TRACK_FLAG', trackId: track.id, flag: 'muted' })
                            }
                            title={track.muted ? 'Unmute track' : 'Mute track'}
                            className={`p-1 rounded hover:bg-white/[0.08] ${
                              track.muted ? 'text-red-400' : 'text-[#64748B] hover:text-white'
                            }`}
                          >
                            {track.muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          dispatch({ type: 'TOGGLE_TRACK_FLAG', trackId: track.id, flag: 'locked' })
                        }
                        title={track.locked ? 'Unlock track' : 'Lock track'}
                        className={`p-1 rounded hover:bg-white/[0.08] ${
                          track.locked ? 'text-blue-400' : 'text-[#64748B] hover:text-white'
                        }`}
                      >
                        {track.locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                      </button>
                    </div>
                  </div>

                  {/* Track Lane */}
                  <div
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => handleTrackDrop(e, track)}
                    onClick={() => {
                      dispatch({ type: 'SELECT_CLIP', clipId: null });
                      setMultiSelectedClipIds([]);
                    }}
                    className={`relative flex-1 ${track.locked ? 'bg-[#090B0E] opacity-70' : 'bg-[#07090C]'}`}
                    style={{ width: timelineWidthPx }}
                  >
                    {trackClips.map((clip) => {
                      const leftPx = clip.startTime * timelineZoom;
                      const widthPx = Math.max(16, clip.duration * timelineZoom);
                      const isSelected = clip.id === selectedClipId || multiSelectedClipIds.includes(clip.id);
                      const asset = clip.assetId ? assetsMap.get(clip.assetId) : undefined;
                      const kfs = clip.keyframes ?? [];

                      return (
                        <div
                          key={clip.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            dispatch({ type: 'SELECT_CLIP', clipId: clip.id });
                          }}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            if (clip.type === 'compound' && clip.sequenceId) {
                              setEditingSequenceId(clip.sequenceId);
                              setPlayhead(0);
                            }
                          }}
                          onPointerDown={(e) => startClipDrag(e, clip, 'move')}
                          style={{ left: leftPx, width: widthPx }}
                          className={`group absolute top-1.5 bottom-1.5 rounded border overflow-hidden cursor-grab active:cursor-grabbing transition-shadow ${
                            clip.type === 'compound'
                              ? 'bg-violet-600/30 border-violet-400/60'
                              : colors.bar
                          } ${
                            isSelected
                              ? 'ring-2 ring-blue-400 border-blue-400 z-10'
                              : 'hover:border-white/40'
                          }`}
                        >
                          {asset?.thumbnailUrl && (clip.type === 'video' || clip.type === 'image') && (
                            <div
                              className="absolute inset-0 opacity-30 bg-repeat-x bg-contain pointer-events-none"
                              style={{ backgroundImage: `url(${asset.thumbnailUrl})` }}
                            />
                          )}

                          {asset?.waveformPeaks && asset.waveformPeaks.length > 0 && clip.type === 'audio' && (
                            <div className="absolute inset-0 flex items-center gap-px px-1 opacity-55 pointer-events-none">
                              {asset.waveformPeaks.map((peak, i) => (
                                <div
                                  key={i}
                                  className="flex-1 bg-emerald-300 rounded-full"
                                  style={{ height: `${Math.round(peak * 78)}%` }}
                                />
                              ))}
                            </div>
                          )}

                          <div className="relative z-10 px-2 h-full flex items-center justify-between gap-1 pointer-events-none">
                            <span className="text-[11px] font-medium text-white truncate drop-shadow">
                              {clip.type === 'text' && clip.textStyle ? clip.textStyle.content : clip.name}
                              {clip.reversed ? ' ↺' : ''}
                            </span>
                            {widthPx > 68 && (
                              <span className="text-[10px] font-mono text-white/75 shrink-0">
                                {clip.duration.toFixed(1)}s
                              </span>
                            )}
                          </div>

                          {/* Keyframe Diamonds */}
                          {kfs.map((kf) => (
                            <button
                              key={kf.id}
                              type="button"
                              title={`Keyframe ${kf.property}=${kf.value.toFixed(1)} @ ${kf.time.toFixed(2)}s`}
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                setPlayhead(clip.startTime + kf.time);
                                dispatch({ type: 'SELECT_CLIP', clipId: clip.id });
                              }}
                              style={{ left: clamp(kf.time * timelineZoom, 4, widthPx - 6) }}
                              className="absolute bottom-0.5 -translate-x-1/2 w-2 h-2 bg-amber-400 rotate-45 z-20 hover:bg-white shadow"
                            />
                          ))}

                          <div
                            onPointerDown={(e) => startClipDrag(e, clip, 'trim-left')}
                            title="Drag to trim start"
                            className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize bg-white/0 hover:bg-blue-400/70 z-20"
                          />
                          <div
                            onPointerDown={(e) => startClipDrag(e, clip, 'trim-right')}
                            title="Drag to trim end"
                            className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize bg-white/0 hover:bg-blue-400/70 z-20"
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {snapGuideTime !== null && (
              <div
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-amber-400 z-20"
                style={{ left: TRACK_HEADER_W + snapGuideTime * timelineZoom }}
              />
            )}
          </div>

          {/* Master Playhead Line */}
          <div
            className="pointer-events-none absolute top-0 bottom-0 z-30"
            style={{ left: TRACK_HEADER_W + currentTime * timelineZoom }}
          >
            <div className="w-3 h-3 -ml-1.5 bg-blue-500 rotate-45 rounded-[1px] shadow" />
            <div className="w-px h-full bg-blue-500 -mt-1.5" />
          </div>
        </div>
      </div>
    </section>
  );
};
