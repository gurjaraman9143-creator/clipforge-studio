import React, { useState } from 'react';
import {
  Download,
  FolderOpen,
  Redo2,
  Save,
  Settings,
  Undo2,
  Check,
} from 'lucide-react';
import { useEditor } from '../state/EditorContext';
import { BrandLogo } from './BrandLogo';

interface TopBarProps {
  onOpenExport: () => void;
  onOpenProjects: () => void;
  onOpenSettings: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  onOpenExport,
  onOpenProjects,
  onOpenSettings,
}) => {
  const {
    project,
    canUndo,
    canRedo,
    isSaving,
    lastSavedAt,
    dispatch,
    saveCurrentProject,
  } = useEditor();

  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(project.title);

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = draftTitle.trim() || 'Untitled Project';
    if (trimmed !== project.title) {
      dispatch({ type: 'RENAME_PROJECT', title: trimmed });
    }
  };

  return (
    <header className="h-12 bg-[#12151C] border-b border-white/[0.08] px-3 flex items-center justify-between gap-4 shrink-0 select-none z-20">
      {/* Left: Brand & Project Title */}
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <BrandLogo size={24} />
          <span className="font-display font-semibold text-sm tracking-tight text-[#F1F3F5] whitespace-nowrap">
            ClipForge Studio
          </span>
        </div>

        <span className="text-white/20 shrink-0" aria-hidden="true">/</span>

        {editingTitle ? (
          <input
            type="text"
            value={draftTitle}
            autoFocus
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitTitle();
              if (e.key === 'Escape') {
                setDraftTitle(project.title);
                setEditingTitle(false);
              }
            }}
            className="bg-[#0B0D11] border border-blue-500/70 rounded px-2 py-1 text-xs font-medium text-[#F1F3F5] outline-none w-44"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setDraftTitle(project.title);
              setEditingTitle(true);
            }}
            title="Click to rename project"
            className="text-xs font-medium text-[#CBD5E1] hover:text-white px-2 py-1 rounded hover:bg-white/[0.06] transition-colors truncate max-w-[190px]"
          >
            {project.title}
          </button>
        )}

        <button
          type="button"
          onClick={onOpenProjects}
          className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0"
          title="Manage projects"
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span>Projects</span>
        </button>
      </div>

      {/* Center: Undo / Redo & Save Status */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => dispatch({ type: 'UNDO' })}
          disabled={!canUndo}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          className="p-1.5 rounded text-[#CBD5E1] hover:text-white hover:bg-white/[0.07] disabled:opacity-30 disabled:pointer-events-none transition-colors"
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => dispatch({ type: 'REDO' })}
          disabled={!canRedo}
          title="Redo (Ctrl+Shift+Z)"
          aria-label="Redo"
          className="p-1.5 rounded text-[#CBD5E1] hover:text-white hover:bg-white/[0.07] disabled:opacity-30 disabled:pointer-events-none transition-colors"
        >
          <Redo2 className="w-4 h-4" />
        </button>

        <div className="h-4 w-px bg-white/[0.08] mx-1" aria-hidden="true" />

        <button
          type="button"
          onClick={() => saveCurrentProject(false)}
          disabled={isSaving}
          title="Save project locally (Ctrl+S)"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium text-[#CBD5E1] hover:text-white hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0"
        >
          {lastSavedAt && !isSaving ? (
            <Check className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <Save className="w-3.5 h-3.5" />
          )}
          <span>{isSaving ? 'Saving...' : 'Save'}</span>
        </button>
      </div>

      {/* Right: Settings & Primary Export CTA */}
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenSettings}
          title="Project settings & shortcuts"
          aria-label="Project settings"
          className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.06] transition-colors"
        >
          <Settings className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={onOpenExport}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 shadow-sm"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </button>
      </div>
    </header>
  );
};
