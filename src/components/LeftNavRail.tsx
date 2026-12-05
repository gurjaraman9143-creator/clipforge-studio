import React from 'react';
import { Film, Type, Shapes, SlidersHorizontal, Music, Maximize2, Sparkles } from 'lucide-react';
import { useEditor } from '../state/EditorContext';
import type { ActiveLeftTab } from '../types/editor';

const NAV_ITEMS: { id: ActiveLeftTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'media', label: 'Media', icon: Film },
  { id: 'text', label: 'Text', icon: Type },
  { id: 'elements', label: 'Elements', icon: Shapes },
  { id: 'effects', label: 'Effects', icon: SlidersHorizontal },
  { id: 'audio', label: 'Audio', icon: Music },
  { id: 'canvas', label: 'Canvas', icon: Maximize2 },
  { id: 'ai', label: 'AI Studio', icon: Sparkles },
];

export const LeftNavRail: React.FC = () => {
  const { activeLeftTab, setActiveLeftTab } = useEditor();

  return (
    <nav
      aria-label="Editor tools"
      className="w-16 bg-[#12151C] border-r border-white/[0.08] flex flex-col items-center py-2.5 gap-1.5 shrink-0 select-none overflow-y-auto"
    >
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        const active = activeLeftTab === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => setActiveLeftTab(item.id)}
            className={`w-12 py-2 rounded-md flex flex-col items-center justify-center gap-1 transition-colors ${
              active
                ? 'bg-blue-600/15 text-blue-400 border border-blue-500/30'
                : 'text-[#94A3B8] hover:text-[#F1F3F5] hover:bg-white/[0.05] border border-transparent'
            }`}
          >
            <Icon className="w-4 h-4" />
            <span className="text-[10px] font-medium leading-none whitespace-nowrap">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
};
