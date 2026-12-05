import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AudioWaveform, Mic, Music, Play, Plus, Square, Upload, Volume2, Zap } from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import { generateSynthesizedAudioFile } from '../../utils/mediaProcessor';
import { formatTimecode } from '../../utils/timecode';
import {
  SFX_PRESETS,
  generateSfxWavFile,
  syncClipsByWaveform,
  synthesizeSfxWavBytes,
  type SfxPresetId,
} from '../../utils/audioSfx';

const SYNTH_TRACKS: { id: 'ambient' | 'pulse' | 'chime'; title: string; desc: string }[] = [
  { id: 'ambient', title: 'Ambient Pad', desc: 'Warm synth chord · 8s' },
  { id: 'pulse', title: 'Studio Pulse', desc: '120 BPM electronic beat · 8s' },
  { id: 'chime', title: 'Clean Chime', desc: 'Bright accent loop · 8s' },
];

export const AudioPanel: React.FC = () => {
  const { project, assets, importFiles, addAssetToTimeline, dispatch, currentTime, showToast } = useEditor();
  const audioInputRef = useRef<HTMLInputElement>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [isGenerating, setIsGenerating] = useState<string | null>(null);
  const [previewingSfx, setPreviewingSfx] = useState<string | null>(null);

  // Audio Sync state
  const audibleClips = useMemo(
    () => project.clips.filter((c) => (c.type === 'video' || c.type === 'audio') && c.assetId),
    [project.clips]
  );
  const [syncRefId, setSyncRefId] = useState('');
  const [syncTargetId, setSyncTargetId] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncReport, setSyncReport] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const previewAudioRef = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);

  const audioAssets = assets.filter((a) => a.type === 'audio');

  useEffect(() => {
    if (audibleClips.length >= 2) {
      if (!syncRefId || !audibleClips.some((c) => c.id === syncRefId)) {
        setSyncRefId(audibleClips[0].id);
      }
      if (!syncTargetId || !audibleClips.some((c) => c.id === syncTargetId) || syncTargetId === syncRefId) {
        const alt = audibleClips.find((c) => c.id !== (syncRefId || audibleClips[0].id));
        if (alt) setSyncTargetId(alt.id);
      }
    }
  }, [audibleClips, syncRefId, syncTargetId]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (previewAudioRef.current) {
        previewAudioRef.current.audio.pause();
        URL.revokeObjectURL(previewAudioRef.current.url);
      }
    };
  }, []);

  const handleUploadAudio = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const imported = await importFiles(files);
    imported.forEach((a) => addAssetToTimeline(a));
  };

  const handleSynthTrack = async (preset: 'ambient' | 'pulse' | 'chime') => {
    setIsGenerating(preset);
    try {
      const file = await generateSynthesizedAudioFile(preset, 8);
      const imported = await importFiles([file]);
      if (imported[0]) addAssetToTimeline(imported[0]);
    } catch {
      showToast('Failed to synthesize local audio track', 'error');
    } finally {
      setIsGenerating(null);
    }
  };

  const handlePreviewSfx = (preset: SfxPresetId) => {
    if (previewAudioRef.current) {
      previewAudioRef.current.audio.pause();
      URL.revokeObjectURL(previewAudioRef.current.url);
      previewAudioRef.current = null;
    }
    const { wavBytes } = synthesizeSfxWavBytes(preset, 44100);
    const blob = new Blob([wavBytes.slice().buffer], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    previewAudioRef.current = { audio, url };
    setPreviewingSfx(preset);
    audio.onended = () => setPreviewingSfx(null);
    audio.play().catch(() => setPreviewingSfx(null));
  };

  const handleAddSfx = async (preset: SfxPresetId) => {
    setIsGenerating(`sfx-${preset}`);
    try {
      const file = generateSfxWavFile(preset);
      const imported = await importFiles([file]);
      if (imported[0]) addAssetToTimeline(imported[0], undefined, currentTime);
    } catch {
      showToast('Failed to synthesize SFX clip', 'error');
    } finally {
      setIsGenerating(null);
    }
  };

  const handleAutoSyncAudio = async () => {
    const refClip = audibleClips.find((c) => c.id === syncRefId);
    const targetClip = audibleClips.find((c) => c.id === syncTargetId);
    if (!refClip || !targetClip || refClip.id === targetClip.id) {
      showToast('Select two distinct video/audio clips to synchronize', 'info');
      return;
    }
    const refAsset = assets.find((a) => a.id === refClip.assetId);
    const targetAsset = assets.find((a) => a.id === targetClip.assetId);
    if (!refAsset || !targetAsset || refAsset.missing || targetAsset.missing) {
      showToast('Both clips require available audio media', 'error');
      return;
    }

    setSyncing(true);
    setSyncReport(null);
    try {
      const res = await syncClipsByWaveform(refClip, refAsset, targetClip, targetAsset);
      dispatch({
        type: 'UPDATE_CLIP',
        clipId: targetClip.id,
        patch: { startTime: res.recommendedStartTime },
        pushHistory: true,
      });
      const sign = res.offsetSeconds >= 0 ? '+' : '';
      const msg = `Aligned "${targetClip.name}" to ${res.recommendedStartTime.toFixed(3)}s (shift ${sign}${Math.round(
        res.offsetSeconds * 1000
      )}ms · ${Math.round(res.confidence * 100)}% match)`;
      setSyncReport(msg);
      showToast('Audio waveform sync complete', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Audio sync failed', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const startVoiceover = async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Microphone recording is not supported in this browser', 'error');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: BlobPart[] = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (timerRef.current) window.clearInterval(timerRef.current);
        setIsRecording(false);
        setRecordSeconds(0);
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        const file = new File([blob], `Voiceover_${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.webm`, {
          type: blob.type,
        });
        const imported = await importFiles([file]);
        if (imported[0]) addAssetToTimeline(imported[0]);
      };

      recorderRef.current = recorder;
      recorder.start(200);
      setIsRecording(true);
      setRecordSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      showToast('Microphone permission denied or unavailable', 'error');
    }
  };

  const stopVoiceover = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08]">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Audio, SFX & Sync</h2>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Upload & Voiceover */}
        <section className="space-y-2">
          <input
            ref={audioInputRef}
            type="file"
            multiple
            accept="audio/*"
            className="hidden"
            onChange={(e) => {
              handleUploadAudio(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => audioInputRef.current?.click()}
            className="w-full py-2 px-3 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#F1F3F5] flex items-center justify-center gap-1.5 transition-colors"
          >
            <Upload className="w-3.5 h-3.5 text-emerald-400" />
            <span>Import Audio File (MP3, WAV, OGG)</span>
          </button>

          {isRecording ? (
            <button
              type="button"
              onClick={stopVoiceover}
              className="w-full py-2 px-3 rounded-md bg-red-600/20 hover:bg-red-600/30 border border-red-500/40 text-red-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span className="font-mono">Stop Recording ({formatTimecode(recordSeconds)})</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={startVoiceover}
              className="w-full py-2 px-3 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#F1F3F5] flex items-center justify-center gap-1.5 transition-colors"
            >
              <Mic className="w-3.5 h-3.5 text-rose-400" />
              <span>Record Microphone Voiceover</span>
            </button>
          )}
        </section>

        {/* Studio SFX Library */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[#94A3B8] flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>Studio SFX Library</span>
            </h3>
            <span className="text-[10px] font-mono text-[#64748B]">WAV</span>
          </div>
          <div className="space-y-1.5">
            {SFX_PRESETS.map((sfx) => (
              <div
                key={sfx.id}
                className="p-2 rounded-md bg-[#181C25] border border-white/[0.07] flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[#F1F3F5] truncate">{sfx.title}</p>
                  <p className="text-[10px] text-[#94A3B8]">{sfx.desc}</p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => handlePreviewSfx(sfx.id)}
                    title="Audition SFX"
                    className={`p-1.5 rounded border transition-colors ${
                      previewingSfx === sfx.id
                        ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                        : 'bg-[#0B0D11] border-white/10 text-[#CBD5E1] hover:text-white'
                    }`}
                  >
                    <Play className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddSfx(sfx.id)}
                    disabled={isGenerating === `sfx-${sfx.id}`}
                    className="px-2 py-1 rounded bg-blue-600/20 hover:bg-blue-600 text-blue-300 hover:text-white text-[11px] font-medium transition-colors disabled:opacity-50"
                  >
                    {isGenerating === `sfx-${sfx.id}` ? '...' : '+ Add'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Waveform Cross-Correlation Audio Sync */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[#94A3B8] flex items-center gap-1.5">
              <AudioWaveform className="w-3.5 h-3.5 text-sky-400" />
              <span>Waveform Audio Sync</span>
            </h3>
          </div>
          {audibleClips.length < 2 ? (
            <p className="text-[11px] text-[#64748B]">
              Place at least 2 video or audio clips on the timeline to align peaks/claps automatically.
            </p>
          ) : (
            <div className="p-2.5 rounded-md bg-[#181C25] border border-white/[0.07] space-y-2">
              <label className="block">
                <span className="text-[10px] text-[#94A3B8] block mb-1">Reference Clip (Anchor)</span>
                <select
                  value={syncRefId}
                  onChange={(e) => setSyncRefId(e.target.value)}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1 text-[11px] text-[#F1F3F5]"
                >
                  {audibleClips.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.startTime.toFixed(1)}s)
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-[10px] text-[#94A3B8] block mb-1">Clip to Align</span>
                <select
                  value={syncTargetId}
                  onChange={(e) => setSyncTargetId(e.target.value)}
                  className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1 text-[11px] text-[#F1F3F5]"
                >
                  {audibleClips
                    .filter((c) => c.id !== syncRefId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.startTime.toFixed(1)}s)
                      </option>
                    ))}
                </select>
              </label>
              <button
                type="button"
                disabled={syncing || !syncRefId || !syncTargetId || syncRefId === syncTargetId}
                onClick={handleAutoSyncAudio}
                className="w-full py-1.5 rounded bg-sky-600/25 hover:bg-sky-600 border border-sky-500/40 text-sky-200 hover:text-white text-xs font-medium transition-colors disabled:opacity-40"
              >
                {syncing ? 'Correlating Waveforms...' : 'Auto-Align by Waveform'}
              </button>
              {syncReport && (
                <p className="text-[10px] text-emerald-300 leading-relaxed">{syncReport}</p>
              )}
            </div>
          )}
        </section>

        {/* Local Synthesized Music */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Built-in Synth Beds</h3>
          <div className="space-y-1.5">
            {SYNTH_TRACKS.map((tr) => (
              <div
                key={tr.id}
                className="p-2.5 rounded-md bg-[#181C25] border border-white/[0.07] flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[#F1F3F5] truncate">{tr.title}</p>
                  <p className="text-[11px] text-[#94A3B8]">{tr.desc}</p>
                </div>
                <button
                  type="button"
                  onClick={() => handleSynthTrack(tr.id)}
                  disabled={isGenerating === tr.id}
                  className="px-2.5 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600 text-emerald-300 hover:text-white text-xs font-medium transition-colors shrink-0 disabled:opacity-50"
                >
                  {isGenerating === tr.id ? 'Creating...' : 'Add'}
                </button>
              </div>
            ))}
          </div>
        </section>

        {/* Project Audio Library */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[#94A3B8]">Imported Audio</h3>
            <Volume2 className="w-3.5 h-3.5 text-[#94A3B8]" />
          </div>
          {audioAssets.length === 0 ? (
            <p className="text-[11px] text-[#64748B]">No audio clips imported yet.</p>
          ) : (
            <div className="space-y-1.5">
              {audioAssets.map((a) => (
                <div
                  key={a.id}
                  className="p-2 rounded bg-[#181C25] border border-white/[0.07] flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Music className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-[#F1F3F5] truncate">{a.name}</p>
                      <p className="text-[11px] text-[#94A3B8] font-mono">{formatTimecode(a.duration)}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => addAssetToTimeline(a)}
                    title="Add to audio track"
                    className="p-1.5 rounded bg-emerald-600/20 hover:bg-emerald-600 text-emerald-300 hover:text-white transition-colors shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
