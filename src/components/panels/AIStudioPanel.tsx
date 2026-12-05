import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Captions,
  Check,
  Crosshair,
  Film,
  Loader2,
  Maximize2,
  Mic,
  Play,
  Sparkles,
  Wand2,
} from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import { validateAICommands } from '../../ai/commandRegistry';
import { mixProjectAudioOffline } from '../../utils/audioEngine';
import { audioBufferToWavBlob } from '../../utils/mediaProcessor';
import { base64ToUint8Array, normalizeTtsAudioPayload, uint8ArrayToBase64 } from '../../utils/wavUtils';
import { ASPECT_PRESETS, clamp } from '../../utils/timecode';
import { trackRegionAcrossVideo } from '../../utils/motionTracker';
import { createShapeClip } from '../../state/editorReducer';

type AiSubTab = 'assistant' | 'script' | 'auto-edit' | 'subtitles' | 'voice';

interface SubtitleWord {
  word: string;
  startTime: number;
  endTime: number;
}

interface SubtitleCue {
  startTime: number;
  endTime: number;
  text: string;
  language?: string;
  words?: SubtitleWord[];
}

interface StoryScene {
  title: string;
  narration: string;
  visualPrompt: string;
  duration: number;
  transition?: string;
  textOverlay: string;
}

const VOICES = [
  { id: 'Kore', desc: 'Balanced, clear narrator' },
  { id: 'Puck', desc: 'Upbeat, energetic host' },
  { id: 'Charon', desc: 'Deep, authoritative cinema voice' },
  { id: 'Fenrir', desc: 'Bold, expressive trailer voice' },
  { id: 'Zephyr', desc: 'Warm, conversational studio voice' },
] as const;

const COPILOT_QUICK_PROMPTS = [
  'Add kinetic pop title at playhead',
  'Grade clips warm cinematic teal-orange',
  'Add cross-dissolve transitions to clips',
  'Switch to 9:16 vertical format',
];

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      resolve(res.split(',')[1] || '');
    };
    reader.onerror = () => reject(new Error('Failed to encode audio payload'));
    reader.readAsDataURL(blob);
  });
}

export const AIStudioPanel: React.FC = () => {
  const {
    project,
    assets,
    selectedClip,
    selectedClipId,
    duration,
    currentTime,
    aiCommandLogs,
    executeAICommands,
    captureTimelineFrameSamples,
    createAudioAssetFromBase64,
    dispatch,
    showToast,
  } = useEditor();

  const [subTab, setSubTab] = useState<AiSubTab>('assistant');
  const [serverConfigured, setServerConfigured] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Assistant state
  const [chatPrompt, setChatPrompt] = useState('');
  const [chatHistory, setChatHistory] = useState<{ role: 'user' | 'assistant'; text: string }[]>([]);
  const [pendingCommands, setPendingCommands] = useState<unknown[]>([]);
  const [planSummary, setPlanSummary] = useState('');

  // Script-to-Video state
  const [scriptTopic, setScriptTopic] = useState('');
  const [scriptTone, setScriptTone] = useState('cinematic');
  const [scriptLang, setScriptLang] = useState('English');
  const [scriptDuration, setScriptDuration] = useState(20);
  const [scriptResult, setScriptResult] = useState<{
    title: string;
    musicMood?: string;
    fullNarration: string;
    scenes: StoryScene[];
    commands: unknown[];
  } | null>(null);

  // Auto Edit & Scene Intelligence state
  const [autoGoal, setAutoGoal] = useState('Identify highlights, tighten pacing, apply color look & chapter markers');
  const [autoResult, setAutoResult] = useState<{
    analysis: string;
    highlights: string[];
    pauseSuggestions: string[];
    commands: unknown[];
  } | null>(null);

  // AI Auto Reframe state
  const [reframeAspect, setReframeAspect] = useState<'9:16' | '1:1' | '4:5'>('9:16');
  const [reframeSummary, setReframeSummary] = useState<string | null>(null);

  // AI Object Detect & Track state
  const [objectPrompt, setObjectPrompt] = useState('speaker face');
  const [detectStatus, setDetectStatus] = useState<string | null>(null);

  // Subtitles state
  const [subLang, setSubLang] = useState<'auto' | 'en' | 'hi' | 'hinglish'>('auto');
  const [subStyle, setSubStyle] = useState<'subtitle' | 'lower-third'>('subtitle');
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [detectedLang, setDetectedLang] = useState('');

  // Voice Studio state
  const [ttsText, setTtsText] = useState('');
  const [ttsVoice, setTtsVoice] = useState('Kore');
  const [ttsStyle, setTtsStyle] = useState('Clear, natural studio narration');
  const [ttsQuality, setTtsQuality] = useState<'lite' | 'studio'>('lite');
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const [lastTtsPayload, setLastTtsPayload] = useState<{
    base64: string;
    mimeType: string;
    extension: string;
  } | null>(null);

  useEffect(() => {
    fetch('/api/ai/status')
      .then((r) => r.json())
      .then((d) => setServerConfigured(Boolean(d.configured)))
      .catch(() => setServerConfigured(false));
  }, []);

  useEffect(() => {
    return () => {
      if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
    };
  }, [previewAudioUrl]);

  const projectContext = useMemo(
    () => ({
      title: project.title,
      canvas: project.canvas,
      currentTime: Math.round(currentTime * 100) / 100,
      duration: Math.round(duration * 100) / 100,
      selectedClipId,
      markers: (project.markers ?? []).map((m) => ({ time: m.time, label: m.label })),
      sequencesCount: (project.sequences ?? []).length,
      multiCamGroupsCount: (project.multiCamGroups ?? []).length,
      tracks: project.tracks.map((t) => ({ id: t.id, name: t.name, type: t.type, locked: t.locked })),
      clips: project.clips.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        trackId: c.trackId,
        startTime: c.startTime,
        duration: c.duration,
        volume: c.volume,
      })),
      assets: assets.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type,
        duration: a.duration,
        width: a.width,
        height: a.height,
      })),
    }),
    [project, assets, currentTime, duration, selectedClipId]
  );

  const pendingValidation = useMemo(
    () => validateAICommands(pendingCommands, project, assets),
    [pendingCommands, project, assets]
  );

  const runAssistantPrompt = async (promptText: string) => {
    const prompt = promptText.trim();
    if (!prompt || busy) return;
    setErrorMsg(null);
    setBusy(true);
    const nextHist = [...chatHistory, { role: 'user' as const, text: prompt }];
    setChatHistory(nextHist);
    setChatPrompt('');

    try {
      const res = await fetch('/api/ai/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, projectContext, history: nextHist }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI Assistant failed');

      setChatHistory([...nextHist, { role: 'assistant', text: data.reply }]);
      setPlanSummary(data.planSummary || '');
      setPendingCommands(Array.isArray(data.commands) ? data.commands : []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Assistant request failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRunAssistant = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAssistantPrompt(chatPrompt);
  };

  const handleGenerateScript = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scriptTopic.trim() || busy) return;
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ai/script-to-video', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: scriptTopic.trim(),
          tone: scriptTone,
          language: scriptLang,
          targetDuration: scriptDuration,
          assets: projectContext.assets,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Script generation failed');
      setScriptResult(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Script generation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRunAutoEdit = async () => {
    if (duration <= 0.1) {
      showToast('Add video or image clips to the timeline first', 'info');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      const frames = await captureTimelineFrameSamples(6);
      const res = await fetch('/api/ai/auto-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: autoGoal, projectContext, frames }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Auto edit failed');
      setAutoResult(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Auto-edit analysis failed');
    } finally {
      setBusy(false);
    }
  };

  const handleAutoReframe = async () => {
    const visualClips = project.clips.filter((c) => c.type === 'video' || c.type === 'image');
    if (visualClips.length === 0 || duration <= 0.1) {
      showToast('Add at least one video or image clip to reframe', 'info');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    setReframeSummary(null);
    try {
      const frames = await captureTimelineFrameSamples(6);
      const spec = ASPECT_PRESETS[reframeAspect];
      const res = await fetch('/api/ai/auto-reframe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetAspect: reframeAspect,
          canvasWidth: spec.width,
          canvasHeight: spec.height,
          frames,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Auto Reframe failed');

      const focalPoints = Array.isArray(data.focalPoints)
        ? (data.focalPoints as Array<{ time: number; normX: number; normY: number; zoomScale: number }>)
        : [];
      const commands: unknown[] = [{ action: 'set_aspect_ratio', preset: reframeAspect }];

      for (const clip of visualClips) {
        const coverScale = Math.max(
          1,
          spec.width / Math.max(1, clip.transform.width),
          spec.height / Math.max(1, clip.transform.height)
        );
        const pointsForClip = focalPoints.filter(
          (fp) => fp.time >= clip.startTime - 0.5 && fp.time <= clip.startTime + clip.duration + 0.5
        );
        const activePoints = pointsForClip.length > 0 ? pointsForClip : focalPoints.slice(0, 1);
        if (activePoints.length === 0) continue;

        const keyframes = activePoints.flatMap((fp) => {
          const localTime = clamp(fp.time - clip.startTime, 0, clip.duration);
          const zoom = clamp(Math.max(coverScale, fp.zoomScale || 1.1), 1, 2.5);
          const effW = clip.transform.width * zoom;
          const effH = clip.transform.height * zoom;
          const maxPanX = Math.max(0, (effW - spec.width) * 0.5);
          const maxPanY = Math.max(0, (effH - spec.height) * 0.5);
          const panX = clamp(-(clamp(fp.normX, 0.1, 0.9) - 0.5) * effW, -maxPanX, maxPanX);
          const panY = clamp(-(clamp(fp.normY, 0.1, 0.9) - 0.5) * effH, -maxPanY, maxPanY);

          return [
            { time: localTime, property: 'x', value: Math.round(panX), easing: 'ease-in-out' },
            { time: localTime, property: 'y', value: Math.round(panY), easing: 'ease-in-out' },
            { time: localTime, property: 'scale', value: Math.round(zoom * 100) / 100, easing: 'ease-in-out' },
          ];
        });

        commands.push({
          action: 'set_clip_keyframes',
          clipId: clip.id,
          replaceExisting: true,
          keyframes,
        });
      }

      executeAICommands(commands);
      setReframeSummary(data.subjectSummary || `Reframed to ${reframeAspect}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Auto Reframe failed');
    } finally {
      setBusy(false);
    }
  };

  const handleAiObjectDetectAndTrack = async () => {
    const activeVideoClip =
      (selectedClip && selectedClip.type === 'video' ? selectedClip : null) ||
      project.clips.find(
        (c) => c.type === 'video' && currentTime >= c.startTime && currentTime <= c.startTime + c.duration
      ) ||
      project.clips.find((c) => c.type === 'video');

    if (!activeVideoClip || !activeVideoClip.assetId) {
      showToast('Select or add a video clip on the timeline first', 'info');
      return;
    }
    const asset = assets.find((a) => a.id === activeVideoClip.assetId);
    if (!asset || asset.missing) {
      showToast('Source video file is unavailable', 'error');
      return;
    }

    setErrorMsg(null);
    setBusy(true);
    setDetectStatus('Sampling frame & querying vision detector...');
    try {
      const samples = await captureTimelineFrameSamples(3);
      const closest =
        samples.sort((a, b) => Math.abs(a.time - currentTime) - Math.abs(b.time - currentTime))[0] || samples[0];
      if (!closest) throw new Error('Could not sample a timeline frame for object detection.');

      const res = await fetch('/api/ai/object-detect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: objectPrompt.trim() || 'main subject', frame: closest }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI Object Detection failed');

      if (!data.found) {
        setDetectStatus(`Not clearly found: "${data.label}". Try another description.`);
        setBusy(false);
        return;
      }

      setDetectStatus(`Detected "${data.label}" (${Math.round(data.cx * 100)}%, ${Math.round(data.cy * 100)}%). Running 2D tracker...`);
      const tracked = await trackRegionAcrossVideo(
        asset.proxyObjectUrl || asset.objectUrl,
        activeVideoClip,
        {
          cx: clamp(Number(data.cx) || 0.5, 0.08, 0.92),
          cy: clamp(Number(data.cy) || 0.5, 0.08, 0.92),
          w: clamp(Number(data.width) || 0.16, 0.05, 0.5),
          h: clamp(Number(data.height) || 0.16, 0.05, 0.5),
        },
        project,
        8
      );

      // Create an overlay highlight box following the tracked object path
      const ovTrack =
        project.tracks.find((t) => t.type === 'overlay' && !t.locked) ||
        project.tracks.find((t) => t.type === 'video' && !t.locked);
      if (ovTrack) {
        const highlight = createShapeClip(ovTrack.id, activeVideoClip.startTime, 'rounded-rect', '#3B82F6');
        highlight.name = `Track: ${data.label}`;
        highlight.duration = activeVideoClip.duration;
        highlight.adjustments.opacity = 72;
        highlight.transform.width = Math.max(80, Math.round((Number(data.width) || 0.18) * project.canvas.width));
        highlight.transform.height = Math.max(80, Math.round((Number(data.height) || 0.18) * project.canvas.height));
        if (highlight.shapeStyle) {
          highlight.shapeStyle.fillColor = '#00000000';
          highlight.shapeStyle.strokeColor = '#38BDF8';
          highlight.shapeStyle.strokeWidth = 6;
          highlight.shapeStyle.label = data.label;
        }
        highlight.keyframes = tracked.keyframes;
        highlight.motionTrackSourceId = activeVideoClip.id;
        dispatch({ type: 'ADD_CLIP', clip: highlight });
        setDetectStatus(`Tracked "${data.label}" across ${tracked.samples.length} frames & attached callout box.`);
        showToast(`Tracked "${data.label}" (${Math.round(tracked.averageConfidence * 100)}% conf)`, 'success');
      } else {
        dispatch({
          type: 'APPLY_MOTION_TRACK_KEYFRAMES',
          clipId: activeVideoClip.id,
          keyframes: tracked.keyframes,
        });
        setDetectStatus(`Tracked "${data.label}" keyframes saved onto "${activeVideoClip.name}".`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Object detect & track failed');
      setDetectStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const handleTranscribeSubtitles = async () => {
    if (duration <= 0.1) {
      showToast('Add an audio or video clip with speech first', 'info');
      return;
    }
    setErrorMsg(null);
    setBusy(true);
    try {
      const assetMap = new Map(assets.map((a) => [a.id, a]));
      const mixed = await mixProjectAudioOffline(project, assetMap, Math.min(duration, 75), 16000);
      if (!mixed) {
        throw new Error('No audible audio track found on timeline to transcribe.');
      }
      const wavBlob = audioBufferToWavBlob(mixed);
      const audioBase64 = await blobToBase64(wavBlob);

      const res = await fetch('/api/ai/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64, mimeType: 'audio/wav', language: subLang }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Transcription failed');
      setDetectedLang(data.detectedLanguage || subLang);
      setCues(Array.isArray(data.cues) ? data.cues : []);
      if (!data.cues || data.cues.length === 0) {
        showToast('No spoken dialogue detected in timeline audio', 'info');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Subtitle transcription failed');
    } finally {
      setBusy(false);
    }
  };

  const handleSplitIntoWordBursts = () => {
    const nextCues: SubtitleCue[] = [];
    for (const cue of cues) {
      if (Array.isArray(cue.words) && cue.words.length > 3) {
        for (let i = 0; i < cue.words.length; i += 3) {
          const chunk = cue.words.slice(i, i + 3);
          const text = chunk.map((w) => w.word).join(' ').trim();
          if (!text) continue;
          nextCues.push({
            startTime: chunk[0].startTime,
            endTime: Math.max(chunk[0].startTime + 0.35, chunk[chunk.length - 1].endTime),
            text,
            language: cue.language,
            words: chunk,
          });
        }
      } else {
        nextCues.push(cue);
      }
    }
    setCues(nextCues);
    showToast(`Formatted into ${nextCues.length} caption bursts`, 'info');
  };

  const handleInsertSubtitles = () => {
    const validCues = cues.filter((c) => c.text.trim().length > 0 && c.endTime > c.startTime);
    if (validCues.length === 0) return;
    const cmds = validCues.map((c) => ({
      action: 'add_text_clip',
      startTime: Math.max(0, c.startTime),
      duration: Math.max(0.45, c.endTime - c.startTime),
      text: c.text.trim(),
      style: subStyle,
      animation: subStyle === 'lower-third' ? 'slide-reveal' : 'kinetic-pop',
    }));
    executeAICommands(cmds);
  };

  const handleGenerateVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ttsText.trim() || busy) return;
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ai/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: ttsText.trim(),
          voiceName: ttsVoice,
          stylePrompt: ttsStyle.trim(),
          quality: ttsQuality,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Voice generation failed');

      const rawBytes = base64ToUint8Array(String(data.audioBase64 || ''));
      const normalized = normalizeTtsAudioPayload(rawBytes, String(data.mimeType || 'audio/wav'));

      if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
      const audioBlob = new Blob([normalized.bytes.slice().buffer], { type: normalized.mimeType });
      setPreviewAudioUrl(URL.createObjectURL(audioBlob));
      setLastTtsPayload({
        base64: uint8ArrayToBase64(normalized.bytes),
        mimeType: normalized.mimeType,
        extension: normalized.extension,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Voice generation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleAddVoiceToTimeline = async () => {
    if (!lastTtsPayload) return;
    setBusy(true);
    try {
      const fname = `AI_Voice_${ttsVoice}_${Date.now().toString().slice(-4)}.${lastTtsPayload.extension}`;
      await createAudioAssetFromBase64(
        lastTtsPayload.base64,
        fname,
        lastTtsPayload.mimeType,
        true,
        currentTime
      );
      showToast(`Added "${fname}" to Audio Track`, 'success');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save audio asset');
    } finally {
      setBusy(false);
    }
  };

  const hasWordTimestamps = cues.some((c) => Array.isArray(c.words) && c.words.length > 0);

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-blue-400" />
          <h2 className="text-sm font-semibold text-[#F1F3F5]">AI Studio V2</h2>
        </div>
        {serverConfigured === false ? (
          <span className="text-[10px] font-mono text-amber-400">Offline Local Mode</span>
        ) : (
          <span className="text-[10px] font-mono text-emerald-400/90">Free-Tier Ready</span>
        )}
      </div>

      {/* Sub-Tabs */}
      <div className="px-2.5 py-2 border-b border-white/[0.08] grid grid-cols-5 gap-1">
        {(
          [
            { id: 'assistant', label: 'Copilot', icon: Bot },
            { id: 'script', label: 'Story', icon: Film },
            { id: 'auto-edit', label: 'Vision', icon: Wand2 },
            { id: 'subtitles', label: 'Subs', icon: Captions },
            { id: 'voice', label: 'Voice', icon: Mic },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSubTab(tab.id);
                setErrorMsg(null);
              }}
              className={`py-1.5 rounded flex flex-col items-center gap-0.5 text-[10px] font-medium transition-colors ${
                active
                  ? 'bg-blue-600/20 text-blue-300 border border-blue-500/40'
                  : 'text-[#94A3B8] hover:text-white border border-transparent'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {serverConfigured === false && (
          <div className="p-2.5 rounded bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span>
              AI features are optional and use Google AI Studio free-tier models when <code className="font-mono">GEMINI_API_KEY</code> is set in server secrets. Timeline editing, effects, audio mixing, motion tracking, and video export work 100% locally at zero cost.
            </span>
          </div>
        )}

        {errorMsg && (
          <div className="p-2.5 rounded bg-red-500/10 border border-red-500/30 text-[11px] text-red-200 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* 1. AI COPILOT */}
        {subTab === 'assistant' && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-1.5">
              {COPILOT_QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={busy}
                  onClick={() => runAssistantPrompt(q)}
                  className="text-left px-2 py-1.5 rounded bg-[#0B0D11] hover:bg-white/[0.06] border border-white/[0.07] text-[10px] text-[#CBD5E1] transition-colors truncate"
                  title={q}
                >
                  {q}
                </button>
              ))}
            </div>

            {chatHistory.length > 0 && (
              <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                {chatHistory.map((m, idx) => (
                  <div
                    key={idx}
                    className={`p-2 rounded text-xs leading-relaxed ${
                      m.role === 'user'
                        ? 'bg-blue-600/15 border border-blue-500/25 text-[#E2E8F0]'
                        : 'bg-[#181C25] border border-white/[0.07] text-[#CBD5E1]'
                    }`}
                  >
                    {m.text}
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={handleRunAssistant} className="space-y-2">
              <textarea
                rows={3}
                value={chatPrompt}
                onChange={(e) => setChatPrompt(e.target.value)}
                placeholder="Ask ClipForge Copilot to plan, animate, grade, or cut..."
                className="w-full rounded bg-[#0B0D11] border border-white/10 focus:border-blue-500 px-2.5 py-2 text-xs text-[#F1F3F5] outline-none resize-none"
              />
              <button
                type="submit"
                disabled={busy || !chatPrompt.trim()}
                className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
                <span>{busy ? 'Thinking...' : 'Generate Edit Plan'}</span>
              </button>
            </form>

            {pendingCommands.length > 0 && (
              <div className="p-2.5 rounded bg-[#181C25] border border-white/10 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#F1F3F5]">Proposed Timeline Actions</span>
                  <span className="font-mono text-[10px] text-emerald-400">
                    {pendingValidation.validCommands.length} valid
                  </span>
                </div>
                {planSummary && <p className="text-[11px] text-[#94A3B8]">{planSummary}</p>}
                <ul className="space-y-1 text-[11px] text-[#CBD5E1] list-disc pl-4">
                  {pendingValidation.previewSummaries.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
                {pendingValidation.rejected.length > 0 && (
                  <p className="text-[10px] text-amber-300">
                    {pendingValidation.rejected.length} commands skipped (locked track or missing ID).
                  </p>
                )}
                <button
                  type="button"
                  disabled={pendingValidation.validCommands.length === 0}
                  onClick={() => {
                    executeAICommands(pendingCommands);
                    setPendingCommands([]);
                  }}
                  className="w-full py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Apply to Timeline</span>
                </button>
              </div>
            )}

            {aiCommandLogs.length > 0 && (
              <div className="pt-2 border-t border-white/[0.08] space-y-1.5">
                <span className="text-[10px] uppercase tracking-wider text-[#64748B]">Recent AI Edits</span>
                {aiCommandLogs.slice(0, 3).map((log) => (
                  <div key={log.id} className="text-[11px] text-[#94A3B8] bg-[#0B0D11] px-2 py-1.5 rounded border border-white/[0.05]">
                    Applied {log.appliedCount} action{log.appliedCount === 1 ? '' : 's'}: {log.summaries.slice(0, 2).join(', ')}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 2. SCRIPT & STORYBOARD */}
        {subTab === 'script' && (
          <div className="space-y-3">
            <form onSubmit={handleGenerateScript} className="space-y-2.5">
              <label className="block">
                <span className="text-[11px] text-[#94A3B8] block mb-1">Video Topic / Brief</span>
                <textarea
                  rows={3}
                  value={scriptTopic}
                  onChange={(e) => setScriptTopic(e.target.value)}
                  placeholder="e.g. 20-second product launch teaser for a minimalist mechanical keyboard"
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-2 text-xs text-[#F1F3F5] outline-none resize-none"
                />
              </label>

              <div className="grid grid-cols-3 gap-1.5">
                <select
                  value={scriptTone}
                  onChange={(e) => setScriptTone(e.target.value)}
                  className="rounded bg-[#0B0D11] border border-white/10 px-1.5 py-1.5 text-[11px] text-[#F1F3F5]"
                >
                  <option value="cinematic">Cinematic</option>
                  <option value="educational">Educational</option>
                  <option value="energetic">Energetic</option>
                  <option value="documentary">Documentary</option>
                </select>
                <select
                  value={scriptLang}
                  onChange={(e) => setScriptLang(e.target.value)}
                  className="rounded bg-[#0B0D11] border border-white/10 px-1.5 py-1.5 text-[11px] text-[#F1F3F5]"
                >
                  <option value="English">English</option>
                  <option value="Hindi">Hindi</option>
                  <option value="Hinglish">Hinglish</option>
                </select>
                <input
                  type="number"
                  min={8}
                  max={120}
                  value={scriptDuration}
                  onChange={(e) => setScriptDuration(Number(e.target.value) || 20)}
                  className="rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-[11px] font-mono text-[#F1F3F5]"
                  title="Target duration (seconds)"
                />
              </div>

              <button
                type="submit"
                disabled={busy || !scriptTopic.trim()}
                className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Film className="w-3.5 h-3.5" />}
                <span>{busy ? 'Generating Storyboard...' : 'Generate Script & Storyboard'}</span>
              </button>
            </form>

            {scriptResult && (
              <div className="p-2.5 rounded bg-[#181C25] border border-white/10 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-[#F1F3F5] truncate">{scriptResult.title}</p>
                  {scriptResult.musicMood && (
                    <span className="text-[10px] font-mono text-blue-300 shrink-0">{scriptResult.musicMood}</span>
                  )}
                </div>
                <div className="space-y-1.5 max-h-52 overflow-y-auto">
                  {scriptResult.scenes.map((sc, i) => (
                    <div key={i} className="p-2 rounded bg-[#0B0D11] border border-white/[0.06] text-[11px] space-y-1">
                      <div className="flex justify-between text-[#CBD5E1] font-medium">
                        <span>{i + 1}. {sc.title}</span>
                        <span className="font-mono text-[#94A3B8]">{sc.duration}s</span>
                      </div>
                      <p className="text-[#94A3B8]">{sc.narration}</p>
                      <p className="text-[10px] text-[#64748B]">Shot: {sc.visualPrompt}</p>
                      <p className="text-blue-300/90 text-[10px]">Overlay: "{sc.textOverlay}"</p>
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => executeAICommands(scriptResult.commands)}
                    className="py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold"
                  >
                    Build Timeline
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTtsText(scriptResult.fullNarration);
                      setSubTab('voice');
                    }}
                    className="py-1.5 rounded bg-[#0B0D11] hover:bg-white/[0.06] border border-white/15 text-[#CBD5E1] text-[11px] font-medium"
                  >
                    Send to Voiceover
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 3. VISION INTELLIGENCE: AUTO EDIT + AUTO REFRAME + OBJECT DETECT & TRACK */}
        {subTab === 'auto-edit' && (
          <div className="space-y-4">
            {/* Scene Intelligence */}
            <div className="space-y-2">
              <div className="text-[11px] font-semibold text-[#CBD5E1] flex items-center gap-1.5">
                <Wand2 className="w-3.5 h-3.5 text-blue-400" />
                <span>Scene Intelligence & Auto-Edit</span>
              </div>
              <textarea
                rows={2}
                value={autoGoal}
                onChange={(e) => setAutoGoal(e.target.value)}
                className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-2 text-xs text-[#F1F3F5] outline-none resize-none"
              />
              <button
                type="button"
                disabled={busy || duration <= 0.1}
                onClick={handleRunAutoEdit}
                className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
                <span>{busy ? 'Analyzing Frames...' : 'Analyze Timeline & Suggest Cuts'}</span>
              </button>

              {autoResult && (
                <div className="p-2.5 rounded bg-[#181C25] border border-white/10 space-y-2">
                  <p className="text-xs text-[#CBD5E1]">{autoResult.analysis}</p>
                  {autoResult.highlights.length > 0 && (
                    <div className="text-[11px] text-[#94A3B8]">
                      <span className="font-semibold text-[#F1F3F5]">Highlights:</span>
                      <ul className="list-disc pl-4 mt-0.5 space-y-0.5">
                        {autoResult.highlights.map((h, i) => <li key={i}>{h}</li>)}
                      </ul>
                    </div>
                  )}
                  {autoResult.pauseSuggestions.length > 0 && (
                    <div className="text-[11px] text-[#94A3B8]">
                      <span className="font-semibold text-[#F1F3F5]">Pacing Notes:</span>
                      <ul className="list-disc pl-4 mt-0.5 space-y-0.5">
                        {autoResult.pauseSuggestions.map((p, i) => <li key={i}>{p}</li>)}
                      </ul>
                    </div>
                  )}
                  {autoResult.commands.length > 0 && (
                    <button
                      type="button"
                      onClick={() => executeAICommands(autoResult.commands)}
                      className="w-full py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                    >
                      Apply {autoResult.commands.length} Auto-Edit Actions
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* AI Auto Reframe */}
            <div className="pt-3 border-t border-white/[0.08] space-y-2">
              <div className="text-[11px] font-semibold text-[#CBD5E1] flex items-center gap-1.5">
                <Maximize2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>AI Subject Auto Reframe</span>
              </div>
              <p className="text-[10px] text-[#94A3B8]">
                Tracks the primary speaker or subject across frames and writes smooth pan/zoom keyframes for social formats.
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {(['9:16', '1:1', '4:5'] as const).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => setReframeAspect(ratio)}
                    className={`py-1.5 rounded text-[11px] font-mono border ${
                      reframeAspect === ratio
                        ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200'
                        : 'bg-[#0B0D11] border-white/10 text-[#94A3B8]'
                    }`}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={busy || duration <= 0.1}
                onClick={handleAutoReframe}
                className="w-full py-1.5 rounded bg-emerald-600/80 hover:bg-emerald-600 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Auto Reframe Timeline to {reframeAspect}
              </button>
              {reframeSummary && (
                <p className="text-[10px] text-emerald-300">{reframeSummary}</p>
              )}
            </div>

            {/* AI Object Detect & Track */}
            <div className="pt-3 border-t border-white/[0.08] space-y-2">
              <div className="text-[11px] font-semibold text-[#CBD5E1] flex items-center gap-1.5">
                <Crosshair className="w-3.5 h-3.5 text-sky-400" />
                <span>AI Object Detect & Motion Track</span>
              </div>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={objectPrompt}
                  onChange={(e) => setObjectPrompt(e.target.value)}
                  placeholder="e.g. speaker face, laptop, sneaker"
                  className="flex-1 rounded bg-[#0B0D11] border border-white/10 px-2.5 py-1.5 text-xs text-[#F1F3F5] outline-none"
                />
                <button
                  type="button"
                  disabled={busy || duration <= 0.1}
                  onClick={handleAiObjectDetectAndTrack}
                  className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-[11px] font-semibold shrink-0"
                >
                  Detect & Track
                </button>
              </div>
              {detectStatus && (
                <p className="text-[10px] text-sky-300">{detectStatus}</p>
              )}
            </div>
          </div>
        )}

        {/* 4. AI SUBTITLES (EN, HI, HINGLISH + WORD BURSTS) */}
        {subTab === 'subtitles' && (
          <div className="space-y-3">
            <p className="text-[11px] text-[#94A3B8]">
              Transcribes spoken dialogue from timeline audio (English, Hindi, Hinglish) into editable subtitle clips.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[10px] text-[#94A3B8] block mb-1">Language</span>
                <select
                  value={subLang}
                  onChange={(e) => setSubLang(e.target.value as 'auto' | 'en' | 'hi' | 'hinglish')}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5]"
                >
                  <option value="auto">Auto (EN / HI / Hinglish)</option>
                  <option value="en">English</option>
                  <option value="hi">Hindi (हिन्दी)</option>
                  <option value="hinglish">Hinglish (Latin)</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[10px] text-[#94A3B8] block mb-1">Caption Style</span>
                <select
                  value={subStyle}
                  onChange={(e) => setSubStyle(e.target.value as 'subtitle' | 'lower-third')}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5]"
                >
                  <option value="subtitle">Bottom Subtitle</option>
                  <option value="lower-third">Lower Third Box</option>
                </select>
              </label>
            </div>

            <button
              type="button"
              disabled={busy || duration <= 0.1}
              onClick={handleTranscribeSubtitles}
              className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Captions className="w-3.5 h-3.5" />}
              <span>{busy ? 'Transcribing Audio...' : 'Transcribe Timeline Audio'}</span>
            </button>

            {cues.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-white/[0.08]">
                <div className="flex items-center justify-between text-[11px] text-[#94A3B8]">
                  <span>{cues.length} Cues ({detectedLang})</span>
                  <div className="flex items-center gap-2">
                    {hasWordTimestamps && (
                      <button
                        type="button"
                        onClick={handleSplitIntoWordBursts}
                        className="text-sky-400 hover:text-sky-300 font-medium text-[10px]"
                      >
                        3-Word Bursts
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleInsertSubtitles}
                      className="text-emerald-400 hover:text-emerald-300 font-semibold"
                    >
                      + Add All to Timeline
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5 max-h-52 overflow-y-auto">
                  {cues.map((cue, idx) => (
                    <div key={idx} className="p-2 rounded bg-[#0B0D11] border border-white/[0.06] space-y-1">
                      <div className="flex items-center justify-between text-[10px] font-mono text-[#64748B]">
                        <span>{cue.startTime.toFixed(1)}s → {cue.endTime.toFixed(1)}s</span>
                        {cue.words && cue.words.length > 0 && (
                          <span>{cue.words.length}w</span>
                        )}
                      </div>
                      <input
                        type="text"
                        value={cue.text}
                        onChange={(e) =>
                          setCues((prev) =>
                            prev.map((c, i) => (i === idx ? { ...c, text: e.target.value } : c))
                          )
                        }
                        className="w-full bg-transparent text-xs text-[#F1F3F5] outline-none border-b border-transparent focus:border-blue-500"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 5. AI VOICE STUDIO (TTS) */}
        {subTab === 'voice' && (
          <div className="space-y-3">
            <form onSubmit={handleGenerateVoice} className="space-y-2.5">
              <label className="block">
                <span className="text-[11px] text-[#94A3B8] block mb-1">Narration Script</span>
                <textarea
                  rows={3}
                  value={ttsText}
                  onChange={(e) => setTtsText(e.target.value)}
                  placeholder="Write voiceover dialogue in English, Hindi, or Hinglish..."
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-2 text-xs text-[#F1F3F5] outline-none resize-none"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-[10px] text-[#94A3B8] block mb-1">Voice</span>
                  <select
                    value={ttsVoice}
                    onChange={(e) => setTtsVoice(e.target.value)}
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5]"
                  >
                    {VOICES.map((v) => (
                      <option key={v.id} value={v.id}>{v.id} — {v.desc}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[10px] text-[#94A3B8] block mb-1">Model</span>
                  <select
                    value={ttsQuality}
                    onChange={(e) => setTtsQuality(e.target.value as 'lite' | 'studio')}
                    className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5]"
                  >
                    <option value="lite">Flash Lite (Fast)</option>
                    <option value="studio">Flash Studio</option>
                  </select>
                </label>
              </div>

              <label className="block">
                <span className="text-[10px] text-[#94A3B8] block mb-1">Delivery / Style Direction</span>
                <input
                  type="text"
                  value={ttsStyle}
                  onChange={(e) => setTtsStyle(e.target.value)}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-1.5 text-xs text-[#F1F3F5] outline-none"
                />
              </label>

              <button
                type="submit"
                disabled={busy || !ttsText.trim()}
                className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mic className="w-3.5 h-3.5" />}
                <span>{busy ? 'Synthesizing WAV...' : 'Generate AI Voiceover'}</span>
              </button>
            </form>

            {previewAudioUrl && (
              <div className="p-2.5 rounded bg-[#181C25] border border-white/10 space-y-2">
                <audio src={previewAudioUrl} controls className="w-full h-8" />
                <button
                  type="button"
                  onClick={handleAddVoiceToTimeline}
                  className="w-full py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Save & Place on Audio Track</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
