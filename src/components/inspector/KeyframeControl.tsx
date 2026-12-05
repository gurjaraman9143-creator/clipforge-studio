import React from 'react';
import { Diamond } from 'lucide-react';
import type { KeyframeEasing, KeyframeProperty, TimelineClip } from '../../types/editor';
import { evaluateKeyframeProperty } from '../../utils/keyframes';

interface KeyframeControlProps {
  clip: TimelineClip;
  property: KeyframeProperty;
  currentTime: number;
  currentValue: number;
  onUpsert: (
    property: KeyframeProperty,
    time: number,
    value: number,
    easing: KeyframeEasing,
    bezier?: [number, number, number, number]
  ) => void;
  onDelete: (keyframeId: string) => void;
  onSeek: (timelineTime: number) => void;
}

export const KeyframeControl: React.FC<KeyframeControlProps> = ({
  clip,
  property,
  currentTime,
  currentValue,
  onUpsert,
  onDelete,
  onSeek,
}) => {
  const localTime = Math.max(0, Math.min(clip.duration, currentTime - clip.startTime));
  const propKfs = (clip.keyframes ?? [])
    .filter((k) => k.property === property)
    .sort((a, b) => a.time - b.time);

  const activeKf = propKfs.find((k) => Math.abs(k.time - localTime) < 0.05);
  const effectiveVal = evaluateKeyframeProperty(clip.keyframes, property, localTime, currentValue);
  const bezier = activeKf?.bezier ?? [0.42, 0, 0.58, 1];

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        title={
          activeKf
            ? `Remove ${property} keyframe at ${localTime.toFixed(2)}s`
            : `Add ${property} keyframe at ${localTime.toFixed(2)}s`
        }
        onClick={() => {
          if (activeKf) {
            onDelete(activeKf.id);
          } else {
            onUpsert(property, localTime, effectiveVal, 'ease-in-out');
          }
        }}
        className={`p-0.5 rounded transition-colors ${
          activeKf
            ? 'text-amber-400 bg-amber-500/15'
            : propKfs.length > 0
            ? 'text-amber-300/70 hover:text-amber-300'
            : 'text-[#64748B] hover:text-white'
        }`}
      >
        <Diamond className={`w-3 h-3 ${activeKf ? 'fill-current' : ''}`} />
      </button>

      {activeKf && (
        <>
          <select
            value={activeKf.easing}
            onChange={(e) =>
              onUpsert(
                property,
                activeKf.time,
                activeKf.value,
                e.target.value as KeyframeEasing,
                activeKf.bezier
              )
            }
            className="rounded bg-[#0B0D11] border border-white/10 px-1 py-0.5 text-[10px] text-[#CBD5E1] outline-none"
            title="Keyframe easing"
          >
            <option value="linear">Linear</option>
            <option value="ease-in">Ease In</option>
            <option value="ease-out">Ease Out</option>
            <option value="ease-in-out">Ease In-Out</option>
            <option value="bezier">Cubic Bezier</option>
          </select>

          {activeKf.easing === 'bezier' && (
            <div className="flex items-center gap-1 text-[9px] font-mono text-[#94A3B8]">
              <button
                type="button"
                title="Smooth Ease [0.25,0.1,0.25,1]"
                onClick={() =>
                  onUpsert(property, activeKf.time, activeKf.value, 'bezier', [0.25, 0.1, 0.25, 1])
                }
                className="px-1 py-0.5 rounded bg-[#181C25] border border-white/10 hover:text-white"
              >
                Ease
              </button>
              <button
                type="button"
                title="Snap [0.16,1,0.3,1]"
                onClick={() =>
                  onUpsert(property, activeKf.time, activeKf.value, 'bezier', [0.16, 1, 0.3, 1])
                }
                className="px-1 py-0.5 rounded bg-[#181C25] border border-white/10 hover:text-white"
              >
                Snap
              </button>
              <button
                type="button"
                title="Pop [0.34,1.35,0.64,1]"
                onClick={() =>
                  onUpsert(property, activeKf.time, activeKf.value, 'bezier', [0.34, 1.35, 0.64, 1])
                }
                className="px-1 py-0.5 rounded bg-[#181C25] border border-white/10 hover:text-white"
              >
                Pop
              </button>
              <span className="text-[9px] text-[#64748B]">
                ({bezier[0].toFixed(2)},{bezier[1].toFixed(2)})
              </span>
            </div>
          )}
        </>
      )}

      {propKfs.length > 0 && !activeKf && (
        <button
          type="button"
          onClick={() => onSeek(clip.startTime + propKfs[0].time)}
          className="text-[10px] font-mono text-amber-300/80 hover:text-amber-200"
          title="Jump to first keyframe"
        >
          {propKfs.length}kf
        </button>
      )}
    </div>
  );
};
