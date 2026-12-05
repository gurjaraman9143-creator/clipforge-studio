import React, { useState } from 'react';
import { PanelLeft, Sliders } from 'lucide-react';
import { EditorProvider, useEditor } from './state/EditorContext';
import { TopBar } from './components/TopBar';
import { LeftNavRail } from './components/LeftNavRail';
import { LeftDrawer } from './components/LeftDrawer';
import { PreviewStage } from './components/PreviewStage';
import { InspectorPanel } from './components/InspectorPanel';
import { Timeline } from './components/Timeline';
import { ExportModal } from './components/modals/ExportModal';
import { ProjectsModal } from './components/modals/ProjectsModal';
import { SettingsModal } from './components/modals/SettingsModal';

const StudioWorkspace: React.FC = () => {
  const { isBooting, toastMessage } = useEditor();
  const [exportOpen, setExportOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  if (isBooting) {
    return (
      <div className="h-screen w-screen bg-[#0B0D11] flex items-center justify-center text-sm text-[#94A3B8]">
        Loading ClipForge Studio workspace...
      </div>
    );
  }

  return (
    <div className="h-screen w-screen bg-[#0B0D11] text-[#F1F3F5] flex flex-col overflow-hidden">
      <TopBar
        onOpenExport={() => setExportOpen(true)}
        onOpenProjects={() => setProjectsOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Compact Drawer Toggles on Narrow Screens (< lg) */}
      <div className="lg:hidden h-8 px-3 bg-[#12151C] border-b border-white/[0.08] flex items-center justify-between text-xs shrink-0">
        <button
          type="button"
          onClick={() => {
            setMobileLeftOpen((v) => !v);
            setMobileInspectorOpen(false);
          }}
          className="inline-flex items-center gap-1.5 text-[#CBD5E1] hover:text-white"
        >
          <PanelLeft className="w-3.5 h-3.5" />
          <span>Tools & Media</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setMobileInspectorOpen((v) => !v);
            setMobileLeftOpen(false);
          }}
          className="inline-flex items-center gap-1.5 text-[#CBD5E1] hover:text-white"
        >
          <Sliders className="w-3.5 h-3.5" />
          <span>Inspector</span>
        </button>
      </div>

      {/* Main Editor Workspace Row */}
      <main className="flex-1 flex min-h-0 overflow-hidden">
        <LeftNavRail />
        <LeftDrawer mobileOpen={mobileLeftOpen} onCloseMobile={() => setMobileLeftOpen(false)} />
        <PreviewStage />
        <InspectorPanel mobileOpen={mobileInspectorOpen} onCloseMobile={() => setMobileInspectorOpen(false)} />
      </main>

      {/* Bottom Multi-Track Timeline */}
      <Timeline />

      {/* Modals */}
      <ExportModal open={exportOpen} onClose={() => setExportOpen(false)} />
      <ProjectsModal open={projectsOpen} onClose={() => setProjectsOpen(false)} />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {/* Non-blocking Toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-76 right-4 z-50 px-3.5 py-2 rounded-md border text-xs font-medium shadow-lg ${
            toastMessage.tone === 'error'
              ? 'bg-red-950/95 border-red-500/40 text-red-200'
              : toastMessage.tone === 'success'
              ? 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
              : 'bg-[#181C25] border-white/15 text-[#F1F3F5]'
          }`}
        >
          {toastMessage.text}
        </div>
      )}
    </div>
  );
};

export default function App() {
  return (
    <EditorProvider>
      <StudioWorkspace />
    </EditorProvider>
  );
}
