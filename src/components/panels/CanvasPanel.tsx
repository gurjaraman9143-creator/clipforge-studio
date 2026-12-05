import React from 'react';
import { useEditor } from '../../state/EditorContext';
import type { AspectRatioPreset } from '../../types/editor';
import { ASPECT_PRESETS, clamp } from '../../utils/timecode';

const BG_PRESETS = ['#000000', '#0B0D11', '#18181B', '#1E293B', '#FFFFFF'];

export const CanvasPanel: React.FC = () => {
  const { project, dispatch } = useEditor();
  const { canvas } = project;

  const selectPreset = (preset: AspectRatioPreset) => {
    if (preset === 'custom') {
      dispatch({ type: 'UPDATE_CANVAS', patch: { preset: 'custom' } });
      return;
    }
    const spec = ASPECT_PRESETS[preset];
    dispatch({
      type: 'UPDATE_CANVAS',
      patch: { preset, width: spec.width, height: spec.height },
    });
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08]">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Canvas & Aspect Ratio</h2>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Aspect Ratio Presets */}
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-[#94A3B8]">Aspect Ratio</h3>
          <div className="space-y-1.5">
            {(Object.keys(ASPECT_PRESETS) as Exclude<AspectRatioPreset, 'custom'>[]).map((key) => {
              const item = ASPECT_PRESETS[key];
              const active = canvas.preset === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => selectPreset(key)}
                  className={`w-full p-2.5 rounded-md border text-left flex items-center justify-between transition-colors ${
                    active
                      ? 'bg-blue-600/15 border-blue-500/50 text-white'
                      : 'bg-[#181C25] border-white/[0.07] text-[#CBD5E1] hover:border-white/20'
                  }`}
                >
                  <div>
                    <p className="text-xs font-semibold">{item.label}</p>
                    <p className="text-[11px] text-[#94A3B8]">{item.desc}</p>
                  </div>
                  <span className="text-[11px] font-mono text-[#94A3B8]">
                    {item.width}×{item.height}
                  </span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => selectPreset('custom')}
              className={`w-full p-2.5 rounded-md border text-left flex items-center justify-between transition-colors ${
                canvas.preset === 'custom'
                  ? 'bg-blue-600/15 border-blue-500/50 text-white'
                  : 'bg-[#181C25] border-white/[0.07] text-[#CBD5E1] hover:border-white/20'
              }`}
            >
              <div>
                <p className="text-xs font-semibold">Custom Dimensions</p>
                <p className="text-[11px] text-[#94A3B8]">Specify exact pixel width & height</p>
              </div>
              <span className="text-[11px] font-mono text-[#94A3B8]">
                {canvas.width}×{canvas.height}
              </span>
            </button>
          </div>
        </section>

        {/* Custom Width & Height */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Resolution (px)</h3>
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-[11px] text-[#94A3B8] block mb-1">Width</span>
              <input
                type="number"
                min={240}
                max={3840}
                step={2}
                value={canvas.width}
                onChange={(e) =>
                  dispatch({
                    type: 'UPDATE_CANVAS',
                    patch: {
                      preset: 'custom',
                      width: clamp(Number(e.target.value) || 1920, 240, 3840),
                    },
                  })
                }
                className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none focus:border-blue-500"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94A3B8] block mb-1">Height</span>
              <input
                type="number"
                min={240}
                max={3840}
                step={2}
                value={canvas.height}
                onChange={(e) =>
                  dispatch({
                    type: 'UPDATE_CANVAS',
                    patch: {
                      preset: 'custom',
                      height: clamp(Number(e.target.value) || 1080, 240, 3840),
                    },
                  })
                }
                className="w-full rounded bg-[#0B0D11] border border-white/10 px-2.5 py-1.5 text-xs font-mono text-[#F1F3F5] outline-none focus:border-blue-500"
              />
            </label>
          </div>
        </section>

        {/* Frame Rate */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Frame Rate</h3>
          <div className="grid grid-cols-3 gap-1.5">
            {([24, 30, 60] as const).map((fps) => (
              <button
                key={fps}
                type="button"
                onClick={() => dispatch({ type: 'UPDATE_CANVAS', patch: { fps } })}
                className={`py-1.5 rounded text-xs font-mono font-medium border transition-colors ${
                  canvas.fps === fps
                    ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                    : 'bg-[#181C25] border-white/[0.07] text-[#94A3B8] hover:text-white'
                }`}
              >
                {fps} fps
              </button>
            ))}
          </div>
        </section>

        {/* Background Color */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Background Color</h3>
          <div className="flex items-center gap-2">
            {BG_PRESETS.map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => dispatch({ type: 'UPDATE_CANVAS', patch: { backgroundColor: hex } })}
                aria-label={`Set background ${hex}`}
                className={`w-6 h-6 rounded border ${
                  canvas.backgroundColor.toLowerCase() === hex.toLowerCase()
                    ? 'border-blue-500 ring-2 ring-blue-500/40'
                    : 'border-white/20'
                }`}
                style={{ backgroundColor: hex }}
              />
            ))}
            <input
              type="color"
              value={canvas.backgroundColor}
              onChange={(e) => dispatch({ type: 'UPDATE_CANVAS', patch: { backgroundColor: e.target.value } })}
              aria-label="Custom background color"
              className="w-6 h-6 rounded bg-transparent border border-white/20 cursor-pointer"
            />
          </div>
        </section>
      </div>
    </div>
  );
};
