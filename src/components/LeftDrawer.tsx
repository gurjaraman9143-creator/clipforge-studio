import React from 'react';
import { useEditor } from '../state/EditorContext';
import { MediaPanel } from './panels/MediaPanel';
import { TextPanel } from './panels/TextPanel';
import { ElementsPanel } from './panels/ElementsPanel';
import { EffectsPanel } from './panels/EffectsPanel';
import { AudioPanel } from './panels/AudioPanel';
import { CanvasPanel } from './panels/CanvasPanel';
import { AIStudioPanel } from './panels/AIStudioPanel';

interface LeftDrawerProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

export const LeftDrawer: React.FC<LeftDrawerProps> = ({ mobileOpen = false, onCloseMobile }) => {
  const { activeLeftTab } = useEditor();

  return (
    <aside
      className={`${
        mobileOpen ? 'fixed inset-y-12 left-16 z-40 flex' : 'hidden lg:flex'
      } w-76 bg-[#12151C] border-r border-white/[0.08] flex-col shrink-0 overflow-hidden shadow-2xl lg:shadow-none`}
    >
      {mobileOpen && onCloseMobile && (
        <button
          type="button"
          onClick={onCloseMobile}
          className="lg:hidden px-3 py-1.5 text-xs text-[#94A3B8] hover:text-white border-b border-white/[0.08] text-right"
        >
          Close panel
        </button>
      )}
      {activeLeftTab === 'media' && <MediaPanel />}
      {activeLeftTab === 'text' && <TextPanel />}
      {activeLeftTab === 'elements' && <ElementsPanel />}
      {activeLeftTab === 'effects' && <EffectsPanel />}
      {activeLeftTab === 'audio' && <AudioPanel />}
      {activeLeftTab === 'canvas' && <CanvasPanel />}
      {activeLeftTab === 'ai' && <AIStudioPanel />}
    </aside>
  );
};
