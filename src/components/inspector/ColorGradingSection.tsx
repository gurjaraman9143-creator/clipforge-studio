import React, { useRef, useState } from 'react';
import { RotateCcw, Upload } from 'lucide-react';
import type {
  BlendMode,
  ClipMask,
  ColorGradingConfig,
  CurvePoint,
  KeyframeEasing,
  KeyframeProperty,
  LutPresetId,
  MaskApplyMode,
  RGBWheel,
  TimelineClip,
} from '../../types/editor';
import { BUILTIN_LUT_PRESETS } from '../../engine/renderer/lutPresets';
import { parseCubeLut } from '../../utils/keyframes';
import { createDefaultColorGrading, createDefaultMask } from '../../utils/migrations';
import { KeyframeControl } from './KeyframeControl';

interface ColorGradingSectionProps {
  clip: TimelineClip;
  currentTime: number;
  onUpdate: (patch: Partial<TimelineClip>, pushHistory?: boolean) => void;
  onUpsertKeyframe: (
    property: KeyframeProperty,
    time: number,
    value: number,
    easing: KeyframeEasing,
    bezier?: [number, number, number, number]
  ) => void;
  onDeleteKeyframe: (keyframeId: string) => void;
  onSeek: (timelineTime: number) => void;
  onError: (msg: string) => void;
}

type CurveChannel = 'master' | 'red' | 'green' | 'blue';

const WheelControl: React.FC<{
  label: string;
  wheel: RGBWheel;
  onChange: (next: RGBWheel) => void;
}> = ({ label, wheel, onChange }) => {
  const padRef = useRef<HTMLDivElement>(null);

  const handlePointer = (e: React.PointerEvent) => {
    const rect = padRef.current?.getBoundingClientRect();
    if (!rect) return;
    const nx = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height) * 2 - 1));
    // Map circular color wheel (top=red/warm, bottom-left=blue, bottom-right=green)
    const r = Math.round((-ny * 0.55 + nx * 0.35) * 100) / 100;
    const g = Math.round((nx * 0.35 + ny * 0.25) * 100) / 100;
    const b = Math.round((-nx * 0.5 + ny * 0.45) * 100) / 100;
    onChange({
      ...wheel,
      r: Math.max(-1, Math.min(1, r)),
      g: Math.max(-1, Math.min(1, g)),
      b: Math.max(-1, Math.min(1, b)),
    });
  };

  // Approximate dot position back from RGB
  const dotX = Math.max(-0.85, Math.min(0.85, (wheel.r - wheel.b) * 0.5));
  const dotY = Math.max(-0.85, Math.min(0.85, (wheel.b - wheel.r) * 0.35 + wheel.g * 0.2));

  return (
    <div className="p-2 rounded bg-[#0B0D11] border border-white/[0.08] flex flex-col items-center gap-1.5">
      <div className="w-full flex items-center justify-between text-[10px] text-[#94A3B8]">
        <span className="font-medium uppercase tracking-wider">{label}</span>
        <button
          type="button"
          onClick={() => onChange({ r: 0, g: 0, b: 0, master: 0 })}
          className="hover:text-white"
          title={`Reset ${label}`}
        >
          ×
        </button>
      </div>
      <div
        ref={padRef}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          handlePointer(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons === 1) handlePointer(e);
        }}
        className="w-16 h-16 rounded-full border border-white/15 relative cursor-crosshair shrink-0"
        style={{
          background:
            'conic-gradient(from 0deg, #ef4444, #eab308, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)',
          opacity: 0.78,
        }}
      >
        <div className="absolute inset-0.5 rounded-full bg-radial from-[#12151C]/90 via-[#12151C]/45 to-transparent pointer-events-none" />
        <div
          className="absolute w-2.5 h-2.5 rounded-full bg-white border border-black shadow -translate-x-1/2 -translate-y-1/2 pointer-events-none"
          style={{ left: `${50 + dotX * 42}%`, top: `${50 + dotY * 42}%` }}
        />
      </div>
      <input
        type="range"
        min={-0.6}
        max={0.6}
        step={0.02}
        value={wheel.master}
        onChange={(e) => onChange({ ...wheel, master: Number(e.target.value) })}
        title={`${label} luminance`}
        className="w-full studio-slider"
      />
    </div>
  );
};

export const ColorGradingSection: React.FC<ColorGradingSectionProps> = ({
  clip,
  currentTime,
  onUpdate,
  onUpsertKeyframe,
  onDeleteKeyframe,
  onSeek,
  onError,
}) => {
  const [curveChannel, setCurveChannel] = useState<CurveChannel>('master');
  const lutInputRef = useRef<HTMLInputElement>(null);

  const grading: ColorGradingConfig = clip.colorGrading ?? createDefaultColorGrading();
  const mask: ClipMask = clip.mask ?? createDefaultMask();

  const patchGrading = (patch: Partial<ColorGradingConfig>) => {
    onUpdate({ colorGrading: { ...grading, ...patch } });
  };

  const activeCurve = grading.curves[curveChannel];

  const handleCurveClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
    const filtered = activeCurve.filter((p) => Math.abs(p.x - x) > 0.08);
    const next: CurvePoint[] = [...filtered, { x, y }].sort((a, b) => a.x - b.x);
    patchGrading({
      curves: { ...grading.curves, [curveChannel]: next },
    });
  };

  const handleCubeUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseCubeLut(text);
      patchGrading({
        lutPreset: 'custom',
        customLutName: parsed.title || file.name,
        customLutSize: parsed.size,
        customLutData: parsed.data,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to parse .cube LUT');
    }
  };

  const curveStroke =
    curveChannel === 'red'
      ? '#F87171'
      : curveChannel === 'green'
      ? '#4ADE80'
      : curveChannel === 'blue'
      ? '#60A5FA'
      : '#E2E8F0';

  const polylinePts = [...activeCurve]
    .sort((a, b) => a.x - b.x)
    .map((p) => `${(p.x * 160).toFixed(1)},${((1 - p.y) * 90).toFixed(1)}`)
    .join(' ');

  return (
    <div className="space-y-4">
      {/* Primary Tone & White Balance */}
      <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-[#94A3B8]">Tone & White Balance</h3>
          <button
            type="button"
            onClick={() => patchGrading(createDefaultColorGrading())}
            className="text-[11px] text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Grade</span>
          </button>
        </div>

        {(
          [
            { key: 'exposure', label: 'Exposure', min: -100, max: 100 },
            { key: 'highlights', label: 'Highlights', min: -100, max: 100 },
            { key: 'shadows', label: 'Shadows', min: -100, max: 100 },
            { key: 'temperature', label: 'Temperature', min: -100, max: 100 },
            { key: 'tint', label: 'Tint', min: -100, max: 100 },
          ] as const
        ).map((s) => (
          <label key={s.key} className="block">
            <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
              <span>{s.label}</span>
              <span className="font-mono">{grading[s.key]}</span>
            </div>
            <input
              type="range"
              min={s.min}
              max={s.max}
              value={grading[s.key]}
              onChange={(e) => patchGrading({ [s.key]: Number(e.target.value) })}
              className="w-full studio-slider"
            />
          </label>
        ))}
      </section>

      {/* RGB Color Wheels */}
      <section className="space-y-2 pt-3 border-t border-white/[0.08]">
        <h3 className="text-xs font-medium text-[#94A3B8]">RGB Color Wheels</h3>
        <div className="grid grid-cols-3 gap-1.5">
          <WheelControl
            label="Lift"
            wheel={grading.wheels.lift}
            onChange={(lift) => patchGrading({ wheels: { ...grading.wheels, lift } })}
          />
          <WheelControl
            label="Gamma"
            wheel={grading.wheels.gamma}
            onChange={(gamma) => patchGrading({ wheels: { ...grading.wheels, gamma } })}
          />
          <WheelControl
            label="Gain"
            wheel={grading.wheels.gain}
            onChange={(gain) => patchGrading({ wheels: { ...grading.wheels, gain } })}
          />
        </div>
      </section>

      {/* RGB Curves */}
      <section className="space-y-2 pt-3 border-t border-white/[0.08]">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-[#94A3B8]">Tone Curves</h3>
          <button
            type="button"
            onClick={() =>
              patchGrading({
                curves: {
                  ...grading.curves,
                  [curveChannel]: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
                },
              })
            }
            className="text-[11px] text-blue-400 hover:text-blue-300"
          >
            Reset Curve
          </button>
        </div>
        <div className="grid grid-cols-4 gap-1">
          {(['master', 'red', 'green', 'blue'] as const).map((ch) => (
            <button
              key={ch}
              type="button"
              onClick={() => setCurveChannel(ch)}
              className={`py-1 rounded text-[11px] capitalize border ${
                curveChannel === ch
                  ? 'bg-[#181C25] border-white/20 text-white'
                  : 'border-white/[0.06] text-[#94A3B8]'
              }`}
            >
              {ch}
            </button>
          ))}
        </div>
        <svg
          viewBox="0 0 160 90"
          onClick={handleCurveClick}
          className="w-full h-24 rounded bg-[#0B0D11] border border-white/10 cursor-crosshair"
        >
          <line x1="0" y1="90" x2="160" y2="0" stroke="rgba(255,255,255,0.08)" strokeDasharray="3 3" />
          <line x1="40" y1="0" x2="40" y2="90" stroke="rgba(255,255,255,0.04)" />
          <line x1="80" y1="0" x2="80" y2="90" stroke="rgba(255,255,255,0.04)" />
          <line x1="120" y1="0" x2="120" y2="90" stroke="rgba(255,255,255,0.04)" />
          <polyline fill="none" stroke={curveStroke} strokeWidth="2" points={polylinePts} />
          {activeCurve.map((p, idx) => (
            <circle
              key={idx}
              cx={p.x * 160}
              cy={(1 - p.y) * 90}
              r="3.2"
              fill={curveStroke}
              stroke="#0B0D11"
              strokeWidth="1"
            />
          ))}
        </svg>
        <p className="text-[10px] text-[#64748B]">Click anywhere on curve to add or move control point.</p>
      </section>

      {/* LUTs & .cube Import */}
      <section className="space-y-2 pt-3 border-t border-white/[0.08]">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-[#94A3B8]">Color LUT</h3>
          <input
            ref={lutInputRef}
            type="file"
            accept=".cube,text/plain"
            className="hidden"
            onChange={(e) => {
              handleCubeUpload(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => lutInputRef.current?.click()}
            className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300"
          >
            <Upload className="w-3 h-3" />
            <span>Import .cube</span>
          </button>
        </div>

        <select
          value={grading.lutPreset}
          onChange={(e) => patchGrading({ lutPreset: e.target.value as LutPresetId })}
          className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none"
        >
          {BUILTIN_LUT_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
          {grading.customLutData && (
            <option value="custom">Custom: {grading.customLutName || 'Imported LUT'}</option>
          )}
        </select>
      </section>

      {/* Optical & Stylized Effects */}
      <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
        <h3 className="text-xs font-medium text-[#94A3B8]">Optical & Film FX</h3>
        {(
          [
            { key: 'blur', label: 'Gaussian Blur', min: 0, max: 20, step: 0.5, keyframeable: true },
            { key: 'sharpen', label: 'Sharpen', min: 0, max: 100, step: 1, keyframeable: false },
            { key: 'vignette', label: 'Vignette', min: 0, max: 100, step: 1, keyframeable: true },
            { key: 'glow', label: 'Bloom / Glow', min: 0, max: 100, step: 1, keyframeable: false },
            { key: 'filmGrain', label: 'Film Grain', min: 0, max: 100, step: 1, keyframeable: false },
            { key: 'chromaticAberration', label: 'Chromatic Aberration', min: 0, max: 100, step: 1, keyframeable: false },
          ] as const
        ).map((item) => (
          <label key={item.key} className="block">
            <div className="flex justify-between items-center text-[11px] text-[#94A3B8] mb-1">
              <div className="flex items-center gap-1.5">
                <span>{item.label}</span>
                {item.keyframeable && (
                  <KeyframeControl
                    clip={clip}
                    property={item.key}
                    currentTime={currentTime}
                    currentValue={grading[item.key]}
                    onUpsert={onUpsertKeyframe}
                    onDelete={onDeleteKeyframe}
                    onSeek={onSeek}
                  />
                )}
              </div>
              <span className="font-mono">{grading[item.key]}</span>
            </div>
            <input
              type="range"
              min={item.min}
              max={item.max}
              step={item.step}
              value={grading[item.key]}
              onChange={(e) => patchGrading({ [item.key]: Number(e.target.value) })}
              className="w-full studio-slider"
            />
          </label>
        ))}
      </section>

      {/* Chroma Key */}
      <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-[#94A3B8]">Chroma Key (Green/Blue Screen)</h3>
          <input
            type="checkbox"
            checked={grading.chromaKey.enabled}
            onChange={(e) =>
              patchGrading({ chromaKey: { ...grading.chromaKey, enabled: e.target.checked } })
            }
            className="accent-blue-600"
          />
        </div>
        {grading.chromaKey.enabled && (
          <div className="space-y-2 p-2.5 rounded bg-[#0B0D11] border border-white/[0.08]">
            <label className="flex items-center justify-between text-[11px] text-[#94A3B8]">
              <span>Key Color</span>
              <input
                type="color"
                value={grading.chromaKey.color}
                onChange={(e) =>
                  patchGrading({ chromaKey: { ...grading.chromaKey, color: e.target.value } })
                }
                className="w-7 h-5 bg-transparent border-0 cursor-pointer"
              />
            </label>
            <label className="block">
              <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                <span>Similarity</span>
                <span className="font-mono">{grading.chromaKey.similarity}%</span>
              </div>
              <input
                type="range"
                min={5}
                max={80}
                value={grading.chromaKey.similarity}
                onChange={(e) =>
                  patchGrading({
                    chromaKey: { ...grading.chromaKey, similarity: Number(e.target.value) },
                  })
                }
                className="w-full studio-slider"
              />
            </label>
            <label className="block">
              <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                <span>Edge Smoothness</span>
                <span className="font-mono">{grading.chromaKey.smoothness}%</span>
              </div>
              <input
                type="range"
                min={2}
                max={60}
                value={grading.chromaKey.smoothness}
                onChange={(e) =>
                  patchGrading({
                    chromaKey: { ...grading.chromaKey, smoothness: Number(e.target.value) },
                  })
                }
                className="w-full studio-slider"
              />
            </label>
          </div>
        )}
      </section>

      {/* Blend Mode & Masking */}
      <section className="space-y-2.5 pt-3 border-t border-white/[0.08]">
        <h3 className="text-xs font-medium text-[#94A3B8]">Compositing & Mask</h3>
        <label className="block">
          <span className="text-[11px] text-[#94A3B8] block mb-1">Blend Mode</span>
          <select
            value={clip.blendMode ?? 'normal'}
            onChange={(e) => onUpdate({ blendMode: e.target.value as BlendMode })}
            className="w-full rounded bg-[#0B0D11] border border-white/10 px-2 py-1.5 text-xs text-[#F1F3F5] outline-none capitalize"
          >
            {(['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge'] as const).map(
              (m) => (
                <option key={m} value={m}>{m}</option>
              )
            )}
          </select>
        </label>

        <div className="grid grid-cols-3 gap-1">
          {(['none', 'rect', 'ellipse'] as const).map((shape) => (
            <button
              key={shape}
              type="button"
              onClick={() => onUpdate({ mask: { ...mask, shape } })}
              className={`py-1 rounded text-[11px] capitalize border ${
                mask.shape === shape
                  ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                  : 'bg-[#0B0D11] border-white/10 text-[#94A3B8]'
              }`}
            >
              {shape === 'none' ? 'No Mask' : shape}
            </button>
          ))}
        </div>

        {mask.shape !== 'none' && (
          <div className="space-y-2 p-2.5 rounded bg-[#0B0D11] border border-white/[0.08]">
            {(
              [
                { key: 'width', label: 'Mask Width %', min: 10, max: 100 },
                { key: 'height', label: 'Mask Height %', min: 10, max: 100 },
                { key: 'feather', label: 'Feather', min: 0, max: 100 },
              ] as const
            ).map((item) => (
              <label key={item.key} className="block">
                <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                  <span>{item.label}</span>
                  <span className="font-mono">{mask[item.key]}</span>
                </div>
                <input
                  type="range"
                  min={item.min}
                  max={item.max}
                  value={mask[item.key]}
                  onChange={(e) => onUpdate({ mask: { ...mask, [item.key]: Number(e.target.value) } })}
                  className="w-full studio-slider"
                />
              </label>
            ))}
            <div className="space-y-1">
              <span className="text-[11px] text-[#94A3B8] block">Mask Mode</span>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { id: 'clip', label: 'Cut Alpha' },
                    { id: 'grade-only', label: 'Grade Inside' },
                    { id: 'blur-outside', label: 'Blur Outside' },
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() =>
                      onUpdate({ mask: { ...mask, applyTo: mode.id as MaskApplyMode } })
                    }
                    className={`py-1 px-1 rounded text-[10px] border ${
                      (mask.applyTo ?? 'clip') === mode.id
                        ? 'bg-blue-600/20 border-blue-500/50 text-blue-300'
                        : 'bg-[#12151C] border-white/10 text-[#94A3B8]'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                  <span>Pos X</span>
                  <span className="font-mono">{mask.x}%</span>
                </div>
                <input
                  type="range"
                  min={-50}
                  max={50}
                  value={mask.x}
                  onChange={(e) => onUpdate({ mask: { ...mask, x: Number(e.target.value) } })}
                  className="w-full studio-slider"
                />
              </label>
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                  <span>Pos Y</span>
                  <span className="font-mono">{mask.y}%</span>
                </div>
                <input
                  type="range"
                  min={-50}
                  max={50}
                  value={mask.y}
                  onChange={(e) => onUpdate({ mask: { ...mask, y: Number(e.target.value) } })}
                  className="w-full studio-slider"
                />
              </label>
            </div>

            <label className="flex items-center justify-between text-xs text-[#CBD5E1]">
              <span>Invert Mask</span>
              <input
                type="checkbox"
                checked={mask.inverted}
                onChange={(e) => onUpdate({ mask: { ...mask, inverted: e.target.checked } })}
                className="accent-blue-600"
              />
            </label>
          </div>
        )}
      </section>
    </div>
  );
};
