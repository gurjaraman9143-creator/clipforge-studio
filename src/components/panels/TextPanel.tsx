import React, { useRef, useState } from 'react';
import { Captions, FileText, Plus, Upload } from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import { createTextClip } from '../../state/editorReducer';
import { parseSrtContent } from '../../utils/timecode';

export const TextPanel: React.FC = () => {
  const { project, addTextPreset, dispatch, showToast } = useEditor();
  const srtInputRef = useRef<HTMLInputElement>(null);
  const [quickSubtitle, setQuickSubtitle] = useState('');

  const handleSrtImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const raw = await file.text();
      const cues = parseSrtContent(raw);
      if (cues.length === 0) {
        showToast('No valid subtitle cues found in SRT file', 'error');
        return;
      }
      const textTrack =
        project.tracks.find((t) => t.type === 'text' && !t.locked) ||
        project.tracks.find((t) => t.type === 'overlay' && !t.locked);
      if (!textTrack) {
        showToast('Unlock or add a Text track first', 'error');
        return;
      }

      const clips = cues.map((cue) =>
        createTextClip(
          textTrack.id,
          cue.startTime,
          project.canvas,
          'subtitle',
          cue.text,
          Math.max(0.4, cue.endTime - cue.startTime)
        )
      );
      dispatch({ type: 'ADD_CLIPS_BATCH', clips });
      showToast(`Imported ${clips.length} subtitle cues`, 'success');
    } catch {
      showToast('Failed to read SRT subtitle file', 'error');
    }
  };

  const handleQuickAddSubtitle = (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickSubtitle.trim();
    if (!text) return;
    addTextPreset('subtitle', text);
    setQuickSubtitle('');
    showToast('Subtitle added at playhead', 'success');
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08]">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Text & Subtitles</h2>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Typography Presets */}
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-[#94A3B8]">Text Layers</h3>
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => addTextPreset('heading')}
              className="w-full text-left p-3 rounded-md bg-[#181C25] hover:bg-[#1F2430] border border-white/[0.08] transition-colors flex items-center justify-between"
            >
              <div>
                <p className="font-display font-bold text-base text-[#F1F3F5]">Add Heading</p>
                <p className="text-[11px] text-[#94A3B8]">Bold title card · 76px</p>
              </div>
              <Plus className="w-4 h-4 text-blue-400 shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => addTextPreset('body')}
              className="w-full text-left p-3 rounded-md bg-[#181C25] hover:bg-[#1F2430] border border-white/[0.08] transition-colors flex items-center justify-between"
            >
              <div>
                <p className="text-sm font-semibold text-[#F1F3F5]">Add Body Text</p>
                <p className="text-[11px] text-[#94A3B8]">Clean overlay copy · 48px</p>
              </div>
              <Plus className="w-4 h-4 text-blue-400 shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => addTextPreset('lower-third')}
              className="w-full text-left p-3 rounded-md bg-[#181C25] hover:bg-[#1F2430] border border-white/[0.08] transition-colors flex items-center justify-between"
            >
              <div>
                <p className="text-xs font-semibold text-[#F1F3F5] bg-slate-800 px-2 py-1 rounded inline-block">
                  Lower Third
                </p>
                <p className="text-[11px] text-[#94A3B8] mt-1">Speaker name & role bar</p>
              </div>
              <Plus className="w-4 h-4 text-blue-400 shrink-0" />
            </button>
          </div>
        </section>

        {/* Subtitles & Captions */}
        <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[#94A3B8]">Subtitles & Captions</h3>
            <Captions className="w-3.5 h-3.5 text-amber-400" />
          </div>

          <button
            type="button"
            onClick={() => addTextPreset('subtitle')}
            className="w-full py-2 px-3 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-xs font-medium transition-colors flex items-center justify-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Subtitle Cue at Playhead</span>
          </button>

          <form onSubmit={handleQuickAddSubtitle} className="space-y-1.5">
            <textarea
              rows={2}
              value={quickSubtitle}
              onChange={(e) => setQuickSubtitle(e.target.value)}
              placeholder="Type a caption line and click Add..."
              className="w-full rounded-md bg-[#0B0D11] border border-white/10 focus:border-blue-500 px-2.5 py-2 text-xs text-[#F1F3F5] placeholder:text-[#64748B] outline-none resize-none"
            />
            <button
              type="submit"
              disabled={!quickSubtitle.trim()}
              className="w-full py-1.5 rounded bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#F1F3F5] disabled:opacity-40 transition-colors"
            >
              Insert Caption
            </button>
          </form>

          <div className="pt-1">
            <input
              ref={srtInputRef}
              type="file"
              accept=".srt,text/plain"
              className="hidden"
              onChange={(e) => {
                handleSrtImport(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => srtInputRef.current?.click()}
              className="w-full py-2 px-3 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#CBD5E1] transition-colors flex items-center justify-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import .SRT Subtitle File</span>
            </button>
            <p className="text-[11px] text-[#64748B] mt-1.5 flex items-center gap-1">
              <FileText className="w-3 h-3 shrink-0" />
              <span>Syncs cues directly onto the Text track</span>
            </p>
          </div>
        </section>
      </div>
    </div>
  );
};
