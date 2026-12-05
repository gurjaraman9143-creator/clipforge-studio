import React from 'react';
import { RotateCcw } from 'lucide-react';
import type { AudioChainConfig } from '../../types/editor';
import { createDefaultAudioChain } from '../../utils/migrations';

interface AudioFxSectionProps {
  title: string;
  config: AudioChainConfig;
  onChange: (patch: Partial<AudioChainConfig>) => void;
  showDucking?: boolean;
}

export const AudioFxSection: React.FC<AudioFxSectionProps> = ({
  title,
  config,
  onChange,
  showDucking = true,
}) => {
  return (
    <section className="space-y-3 pt-3 border-t border-white/[0.08]">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium text-[#94A3B8]">{title}</h3>
        <button
          type="button"
          onClick={() => onChange(createDefaultAudioChain())}
          className="text-[11px] text-blue-400 hover:text-blue-300 inline-flex items-center gap-1"
        >
          <RotateCcw className="w-3 h-3" />
          <span>Reset</span>
        </button>
      </div>

      {/* 3-Band EQ */}
      <div className="space-y-2">
        {(
          [
            { key: 'eqLow', label: 'EQ Low (140Hz)' },
            { key: 'eqMid', label: 'EQ Mid (1.2kHz)' },
            { key: 'eqHigh', label: 'EQ High (5.5kHz)' },
          ] as const
        ).map((band) => (
          <label key={band.key} className="block">
            <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
              <span>{band.label}</span>
              <span className="font-mono">
                {config[band.key] > 0 ? `+${config[band.key]}` : config[band.key]} dB
              </span>
            </div>
            <input
              type="range"
              min={-12}
              max={12}
              step={1}
              value={config[band.key]}
              onChange={(e) => onChange({ [band.key]: Number(e.target.value) })}
              className="w-full studio-slider"
            />
          </label>
        ))}
      </div>

      {/* Noise Reduction */}
      <label className="block">
        <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
          <span>Noise Reduction (HP Filter)</span>
          <span className="font-mono">{config.noiseReduction}%</span>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          value={config.noiseReduction}
          onChange={(e) => onChange({ noiseReduction: Number(e.target.value) })}
          className="w-full studio-slider"
        />
      </label>

      {/* Compressor & Limiter */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/[0.08] text-[11px] text-[#CBD5E1]">
          <span>Compressor</span>
          <input
            type="checkbox"
            checked={config.compressorEnabled}
            onChange={(e) => onChange({ compressorEnabled: e.target.checked })}
            className="accent-blue-600"
          />
        </label>
        <label className="flex items-center justify-between p-2 rounded bg-[#0B0D11] border border-white/[0.08] text-[11px] text-[#CBD5E1]">
          <span>Limiter</span>
          <input
            type="checkbox"
            checked={config.limiterEnabled}
            onChange={(e) => onChange({ limiterEnabled: e.target.checked })}
            className="accent-blue-600"
          />
        </label>
      </div>

      {config.compressorEnabled && (
        <div className="grid grid-cols-2 gap-2 p-2 rounded bg-[#0B0D11] border border-white/[0.08]">
          <label className="block">
            <div className="flex justify-between text-[10px] text-[#94A3B8] mb-1">
              <span>Thresh</span>
              <span className="font-mono">{config.compressorThreshold}dB</span>
            </div>
            <input
              type="range"
              min={-40}
              max={0}
              value={config.compressorThreshold}
              onChange={(e) => onChange({ compressorThreshold: Number(e.target.value) })}
              className="w-full studio-slider"
            />
          </label>
          <label className="block">
            <div className="flex justify-between text-[10px] text-[#94A3B8] mb-1">
              <span>Ratio</span>
              <span className="font-mono">{config.compressorRatio}:1</span>
            </div>
            <input
              type="range"
              min={1}
              max={20}
              value={config.compressorRatio}
              onChange={(e) => onChange({ compressorRatio: Number(e.target.value) })}
              className="w-full studio-slider"
            />
          </label>
        </div>
      )}

      {/* Auto-Ducking */}
      {showDucking && (
        <div className="space-y-2 pt-1">
          <label className="flex items-center justify-between text-xs text-[#CBD5E1]">
            <span>Auto-Duck Under Voice</span>
            <input
              type="checkbox"
              checked={config.duckingEnabled}
              onChange={(e) => onChange({ duckingEnabled: e.target.checked })}
              className="accent-blue-600"
            />
          </label>
          {config.duckingEnabled && (
            <label className="block">
              <div className="flex justify-between text-[11px] text-[#94A3B8] mb-1">
                <span>Ducking Attenuation</span>
                <span className="font-mono">-{config.duckingAmount}%</span>
              </div>
              <input
                type="range"
                min={10}
                max={90}
                value={config.duckingAmount}
                onChange={(e) => onChange({ duckingAmount: Number(e.target.value) })}
                className="w-full studio-slider"
              />
            </label>
          )}
        </div>
      )}
    </section>
  );
};
