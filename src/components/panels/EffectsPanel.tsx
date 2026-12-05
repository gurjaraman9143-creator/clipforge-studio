import React from 'react';
import { Sparkles, Wand2 } from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import { BUILTIN_LUT_PRESETS } from '../../engine/renderer/lutPresets';
import { createDefaultColorGrading } from '../../utils/migrations';
import type { ColorGradingConfig, LutPresetId, TransitionType } from '../../types/editor';

const VISUAL_FX_PRESETS: {
  id: string;
  name: string;
  desc: string;
  patch: Partial<ColorGradingConfig>;
}[] = [
  {
    id: 'dreamy-bloom',
    name: 'Dreamy Bloom',
    desc: 'Warm exposure lift + soft glow + subtle vignette',
    patch: { exposure: 12, highlights: 18, temperature: 14, glow: 52, vignette: 24 },
  },
  {
    id: 'vintage-35mm',
    name: '35mm Film Stock',
    desc: 'Kodak curve warmth with fine silver grain',
    patch: { lutPreset: 'kodak-warm', filmGrain: 38, vignette: 35, sharpen: 18 },
  },
  {
    id: 'cyber-chroma',
    name: 'Prism Edge',
    desc: 'Crisp contrast + subtle chromatic aberration',
    patch: { lutPreset: 'vibrant-pop', chromaticAberration: 36, sharpen: 30 },
  },
  {
    id: 'soft-focus',
    name: 'Matte Softness',
    desc: 'Lifted shadows with gentle optical soften',
    patch: { shadows: 26, highlights: -16, blur: 1.5, vignette: 18 },
  },
];

const TRANSITIONS: { type: TransitionType; label: string }[] = [
  { type: 'none', label: 'Cut (None)' },
  { type: 'fade', label: 'Cross Fade' },
  { type: 'dissolve-blur', label: 'Blur Dissolve' },
  { type: 'wipe-left', label: 'Wipe Left' },
  { type: 'wipe-up', label: 'Wipe Up' },
  { type: 'slide-left', label: 'Slide Horizontal' },
  { type: 'slide-up', label: 'Slide Vertical' },
  { type: 'zoom', label: 'Zoom Smooth' },
];

export const EffectsPanel: React.FC = () => {
  const { project, selectedClip, dispatch, showToast } = useEditor();

  const targetClip =
    (selectedClip && selectedClip.type !== 'audio' ? selectedClip : null) ??
    project.clips.find((c) => c.type === 'video' || c.type === 'image') ??
    null;

  const applyLut = (lutPreset: LutPresetId) => {
    if (!targetClip) {
      showToast('Add a video or image clip to apply color LUTs', 'info');
      return;
    }
    const base = targetClip.colorGrading ?? createDefaultColorGrading();
    dispatch({
      type: 'UPDATE_CLIP',
      clipId: targetClip.id,
      patch: { colorGrading: { ...base, lutPreset } },
    });
    showToast(`Applied "${lutPreset}" LUT to ${targetClip.name}`, 'success');
  };

  const applyFxPreset = (name: string, patch: Partial<ColorGradingConfig>) => {
    if (!targetClip) {
      showToast('Select or add a visual clip first', 'info');
      return;
    }
    const base = createDefaultColorGrading();
    dispatch({
      type: 'UPDATE_CLIP',
      clipId: targetClip.id,
      patch: { colorGrading: { ...base, ...patch } },
    });
    showToast(`Applied "${name}" FX to ${targetClip.name}`, 'success');
  };

  const applyTransition = (inType: TransitionType) => {
    if (!targetClip) {
      showToast('Select a visual clip on the timeline first', 'info');
      return;
    }
    dispatch({
      type: 'UPDATE_CLIP',
      clipId: targetClip.id,
      patch: {
        transition: {
          ...targetClip.transition,
          inType,
          inDuration: inType === 'none' ? 0 : 0.5,
        },
      },
    });
    showToast(`Set entry transition to "${inType}"`, 'success');
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Effects & LUTs</h2>
        {targetClip && (
          <span className="text-[11px] text-[#94A3B8] truncate max-w-[110px]" title={targetClip.name}>
            {targetClip.name}
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-5">
        {/* LUT Presets */}
        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[#CBD5E1]">
            <Sparkles className="w-3.5 h-3.5 text-blue-400" />
            <span>Color LUT Looks</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {BUILTIN_LUT_PRESETS.map((lut) => {
              const active = targetClip?.colorGrading?.lutPreset === lut.id;
              return (
                <button
                  key={lut.id}
                  type="button"
                  onClick={() => applyLut(lut.id)}
                  className={`p-2.5 rounded-md border text-left transition-colors ${
                    active
                      ? 'bg-blue-600/15 border-blue-500/50'
                      : 'bg-[#181C25] border-white/[0.07] hover:border-white/25'
                  }`}
                >
                  <div className="flex items-center gap-1.5 mb-1">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: lut.accentHex }}
                    />
                    <span className="text-xs font-medium text-[#F1F3F5] truncate">{lut.name}</span>
                  </div>
                  <p className="text-[10px] text-[#94A3B8] line-clamp-2">{lut.description}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Visual FX Presets */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[#CBD5E1]">
            <Wand2 className="w-3.5 h-3.5 text-violet-400" />
            <span>Cinematic FX Presets</span>
          </div>
          <div className="space-y-1.5">
            {VISUAL_FX_PRESETS.map((fx) => (
              <button
                key={fx.id}
                type="button"
                onClick={() => applyFxPreset(fx.name, fx.patch)}
                className="w-full p-2.5 rounded-md bg-[#181C25] hover:bg-[#202633] border border-white/[0.07] text-left transition-colors"
              >
                <p className="text-xs font-medium text-[#F1F3F5]">{fx.name}</p>
                <p className="text-[11px] text-[#94A3B8] mt-0.5">{fx.desc}</p>
              </button>
            ))}
          </div>
        </section>

        {/* Transitions */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#CBD5E1]">Entry Transitions</h3>
          <div className="grid grid-cols-2 gap-1.5">
            {TRANSITIONS.map((tr) => {
              const active = targetClip?.transition.inType === tr.type;
              return (
                <button
                  key={tr.type}
                  type="button"
                  onClick={() => applyTransition(tr.type)}
                  className={`px-2.5 py-2 rounded text-xs text-left border transition-colors ${
                    active
                      ? 'bg-blue-600/20 border-blue-500/50 text-blue-200'
                      : 'bg-[#181C25] border-white/[0.07] text-[#CBD5E1] hover:border-white/20'
                  }`}
                >
                  {tr.label}
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};
