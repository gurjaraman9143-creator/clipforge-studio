import React, { useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  ImagePlus,
  MapPin,
  Play,
  Square,
  Star,
  Triangle,
} from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import type { ShapeKind } from '../../types/editor';

const COLOR_SWATCHES = ['#3B82F6', '#6366F1', '#10B981', '#F59E0B', '#EF4444', '#F1F3F5', '#181C25'];

const SHAPE_ITEMS: { kind: ShapeKind; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { kind: 'rectangle', label: 'Rectangle', icon: Square },
  { kind: 'rounded-rect', label: 'Card Box', icon: Square },
  { kind: 'circle', label: 'Circle', icon: Circle },
  { kind: 'triangle', label: 'Triangle', icon: Triangle },
  { kind: 'star', label: 'Star', icon: Star },
  { kind: 'arrow', label: 'Arrow', icon: ArrowRight },
];

const STICKER_ITEMS: { kind: ShapeKind; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { kind: 'badge-play', label: 'Play Badge', icon: Play },
  { kind: 'badge-check', label: 'Check Badge', icon: CheckCircle2 },
  { kind: 'badge-pin', label: 'Location Pin', icon: MapPin },
];

export const ElementsPanel: React.FC = () => {
  const { addShapePreset, importFiles, addAssetToTimeline } = useEditor();
  const [selectedColor, setSelectedColor] = useState('#3B82F6');
  const overlayImgInputRef = useRef<HTMLInputElement>(null);

  const handleOverlayImage = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const imported = await importFiles(files);
    imported.forEach((asset) => {
      if (asset.type === 'image') {
        addAssetToTimeline(asset);
      }
    });
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-white/[0.08]">
        <h2 className="text-sm font-semibold text-[#F1F3F5]">Elements & Overlays</h2>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Accent Fill Picker */}
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-[#94A3B8]">Element Fill Color</h3>
          <div className="flex items-center gap-2 flex-wrap">
            {COLOR_SWATCHES.map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => setSelectedColor(hex)}
                aria-label={`Select color ${hex}`}
                className={`w-6 h-6 rounded-md border transition-transform ${
                  selectedColor === hex
                    ? 'border-white scale-110 ring-2 ring-blue-500/60'
                    : 'border-white/20 hover:scale-105'
                }`}
                style={{ backgroundColor: hex }}
              />
            ))}
            <input
              type="color"
              value={selectedColor}
              onChange={(e) => setSelectedColor(e.target.value)}
              aria-label="Custom element color"
              className="w-6 h-6 rounded bg-transparent border border-white/20 cursor-pointer"
            />
          </div>
        </section>

        {/* Vector Shapes */}
        <section className="space-y-2">
          <h3 className="text-xs font-medium text-[#94A3B8]">Shapes</h3>
          <div className="grid grid-cols-2 gap-2">
            {SHAPE_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => addShapePreset(item.kind, selectedColor)}
                  className="p-2.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/[0.08] flex items-center gap-2 text-left transition-colors"
                >
                  <Icon className="w-4 h-4 text-blue-400 shrink-0" />
                  <span className="text-xs font-medium text-[#F1F3F5] truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Vector Stickers / Badges */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Stickers & Callout Badges</h3>
          <div className="grid grid-cols-2 gap-2">
            {STICKER_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => addShapePreset(item.kind, selectedColor)}
                  className="p-2.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/[0.08] flex items-center gap-2 text-left transition-colors"
                >
                  <Icon className="w-4 h-4 text-violet-400 shrink-0" />
                  <span className="text-xs font-medium text-[#F1F3F5] truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Image Overlay Shortcut */}
        <section className="space-y-2 pt-3 border-t border-white/[0.08]">
          <h3 className="text-xs font-medium text-[#94A3B8]">Image & Logo Overlay</h3>
          <input
            ref={overlayImgInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              handleOverlayImage(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => overlayImgInputRef.current?.click()}
            className="w-full py-2 px-3 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs font-medium text-[#F1F3F5] flex items-center justify-center gap-1.5 transition-colors"
          >
            <ImagePlus className="w-3.5 h-3.5 text-sky-400" />
            <span>Import Image Overlay</span>
          </button>
        </section>
      </div>
    </div>
  );
};
