import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Cloud,
  CloudUpload,
  Copy,
  Download,
  FolderPlus,
  HardDrive,
  History,
  LogOut,
  MessageSquare,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import { useEditor } from '../../state/EditorContext';
import type { ProjectSummary } from '../../types/editor';
import {
  buildAssetManifest,
  createProjectShareLink,
  deleteCloudProject,
  fetchCloudProject,
  listCloudProjects,
  listProjectComments,
  listProjectShareLinks,
  loginCloudAccount,
  postProjectComment,
  pushCloudProject,
  registerCloudAccount,
  revokeProjectShareLink,
  toggleProjectCommentResolved,
  uploadCloudAsset,
  type ShareLinkInfo,
  type TimelineReviewComment,
} from '../../utils/cloudSync';
import { exportProjectJsonBlob, saveProjectToDB } from '../../utils/storage';
import { formatTimecode } from '../../utils/timecode';

interface ProjectsModalProps {
  open: boolean;
  onClose: () => void;
}

type ModalTab = 'local' | 'versions' | 'cloud';

export const ProjectsModal: React.FC<ProjectsModalProps> = ({ open, onClose }) => {
  const {
    project,
    assets,
    projectsList,
    storageQuota,
    missingAssetIds,
    refreshStorageQuota,
    currentTime,
    setPlayhead,
    dispatch,
    refreshProjectsList,
    createNewProject,
    openProjectById,
    duplicateProjectById,
    deleteProjectById,
    exportProjectZip,
    importProjectZip,
    importProjectJsonFile,
    cloudAuthSession,
    setCloudAuthSession,
    restoreCloudProjectAssets,
    showToast,
  } = useEditor();

  const [tab, setTab] = useState<ModalTab>('local');
  const [newTitle, setNewTitle] = useState('');
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [zipBusy, setZipBusy] = useState(false);

  // Auth form state
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');

  // Cloud projects & review state
  const [cloudProjects, setCloudProjects] = useState<(ProjectSummary & { assetManifestCount?: number })[]>([]);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareExpiryHours, setShareExpiryHours] = useState<string>('168');
  const [shareLinks, setShareLinks] = useState<ShareLinkInfo[]>([]);
  const [comments, setComments] = useState<TimelineReviewComment[]>([]);
  const [commentText, setCommentText] = useState('');

  const importJsonRef = useRef<HTMLInputElement>(null);
  const importZipRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    refreshProjectsList();
    refreshStorageQuota();
  }, [open, refreshProjectsList, refreshStorageQuota]);

  const loadCloud = async (token: string) => {
    setCloudBusy(true);
    setCloudError(null);
    const [listRes, commentsRes, sharesRes] = await Promise.all([
      listCloudProjects(token),
      listProjectComments(project.id, token),
      listProjectShareLinks(project.id, token),
    ]);
    if (listRes.ok && listRes.data) {
      setCloudProjects(listRes.data);
    } else {
      setCloudError(listRes.error || 'Cloud sync unavailable');
    }
    if (commentsRes.ok && commentsRes.data) {
      setComments(commentsRes.data);
    }
    if (sharesRes.ok && sharesRes.data) {
      setShareLinks(sharesRes.data);
    }
    setCloudBusy(false);
  };

  useEffect(() => {
    if (open && tab === 'cloud' && cloudAuthSession) {
      loadCloud(cloudAuthSession.token);
    }
  }, [open, tab, cloudAuthSession]);

  if (!open) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim() || `Project ${projectsList.length + 1}`;
    await createNewProject(title);
    setNewTitle('');
    onClose();
  };

  const handleExportJson = () => {
    const blob = exportProjectJsonBlob(project);
    const url = URL.createObjectURL(blob);
    const safe = (project.title || 'project').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safe}.clipforge`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('Exported .clipforge project file', 'success');
  };

  const handleImportJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await importProjectJsonFile(file);
    onClose();
  };

  const handleExportZip = async () => {
    if (zipBusy) return;
    setZipBusy(true);
    try {
      await exportProjectZip();
    } finally {
      setZipBusy(false);
    }
  };

  const handleImportZip = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setZipBusy(true);
    try {
      await importProjectZip(file);
      onClose();
    } finally {
      setZipBusy(false);
    }
  };

  const handleSaveSnapshot = (e: React.FormEvent) => {
    e.preventDefault();
    const label = snapshotLabel.trim() || `Checkpoint ${(project.versions?.length ?? 0) + 1}`;
    dispatch({ type: 'SAVE_VERSION_SNAPSHOT', label });
    setSnapshotLabel('');
    showToast(`Saved snapshot "${label}"`, 'success');
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCloudBusy(true);
    setCloudError(null);
    const res =
      authMode === 'register'
        ? await registerCloudAccount(authEmail, authPassword, authName)
        : await loginCloudAccount(authEmail, authPassword);
    setCloudBusy(false);

    if (res.ok && res.data) {
      setCloudAuthSession(res.data);
      setAuthPassword('');
      showToast(`Signed in as ${res.data.user.email}`, 'success');
      await loadCloud(res.data.token);
    } else {
      setCloudError(res.error || 'Authentication failed');
    }
  };

  const handlePushCloud = async () => {
    if (!cloudAuthSession) return;
    setCloudBusy(true);
    setCloudError(null);
    setSyncNote(null);

    const manifest = buildAssetManifest(project, assets);
    let uploadedAssets = 0;
    let skippedLarge = 0;

    for (const entry of manifest) {
      const asset = assets.find((a) => a.id === entry.assetId);
      if (!asset) continue;
      if (asset.size > 44 * 1024 * 1024) {
        skippedLarge += 1;
        continue;
      }
      const up = await uploadCloudAsset(asset, cloudAuthSession.token);
      if (up.ok) uploadedAssets += 1;
    }

    const res = await pushCloudProject(project, cloudAuthSession.token, manifest);
    if (res.ok) {
      const note = `Synced timeline + ${uploadedAssets} media blob${uploadedAssets === 1 ? '' : 's'}${
        skippedLarge > 0 ? ` (${skippedLarge} >44MB kept local)` : ''
      }.`;
      setSyncNote(note);
      showToast(`Synced "${project.title}" to cloud account`, 'success');
      await loadCloud(cloudAuthSession.token);
    } else {
      setCloudError(res.error || 'Sync failed');
    }
    setCloudBusy(false);
  };

  const handleRestoreCloud = async (id: string) => {
    if (!cloudAuthSession) return;
    setCloudBusy(true);
    setCloudError(null);
    const res = await fetchCloudProject(id, cloudAuthSession.token);
    if (res.ok && res.data) {
      const restoredCount = await restoreCloudProjectAssets(res.data.assetManifest, cloudAuthSession.token);
      await saveProjectToDB(res.data.project);
      dispatch({ type: 'LOAD_PROJECT', project: res.data.project });
      await refreshProjectsList();
      showToast(
        `Restored "${res.data.project.title}"${restoredCount > 0 ? ` + ${restoredCount} media asset(s)` : ''}`,
        'success'
      );
      setCloudBusy(false);
      onClose();
    } else {
      setCloudBusy(false);
      setCloudError(res.error || 'Restore failed');
    }
  };

  const handleDeleteCloud = async (id: string) => {
    if (!cloudAuthSession) return;
    setCloudBusy(true);
    const res = await deleteCloudProject(id, cloudAuthSession.token);
    setCloudBusy(false);
    if (res.ok) {
      setCloudProjects((prev) => prev.filter((p) => p.id !== id));
    } else {
      setCloudError(res.error || 'Delete failed');
    }
  };

  const handleCreateShare = async () => {
    if (!cloudAuthSession) return;
    setCloudBusy(true);
    const manifest = buildAssetManifest(project, assets);
    await pushCloudProject(project, cloudAuthSession.token, manifest);
    const parsedHours = Number(shareExpiryHours);
    const expiresInHours = Number.isFinite(parsedHours) && parsedHours > 0 ? parsedHours : null;
    const res = await createProjectShareLink(project.id, cloudAuthSession.token, { expiresInHours });
    if (res.ok && res.data) {
      const fullUrl = `${window.location.origin}${res.data.sharePath}`;
      setShareUrl(fullUrl);
      navigator.clipboard?.writeText(fullUrl).catch(() => undefined);
      showToast('Share review link created & copied', 'success');
      const sharesRes = await listProjectShareLinks(project.id, cloudAuthSession.token);
      if (sharesRes.ok && sharesRes.data) setShareLinks(sharesRes.data);
    } else {
      setCloudError(res.error || 'Failed to create share link');
    }
    setCloudBusy(false);
  };

  const handleRevokeShare = async (token: string) => {
    if (!cloudAuthSession) return;
    setCloudBusy(true);
    const res = await revokeProjectShareLink(project.id, token, cloudAuthSession.token);
    if (res.ok) {
      setShareLinks((prev) => prev.map((s) => (s.token === token ? { ...s, active: false, revokedAt: Date.now() } : s)));
      if (shareUrl?.includes(token)) setShareUrl(null);
      showToast('Share link revoked', 'info');
    } else {
      setCloudError(res.error || 'Failed to revoke share link');
    }
    setCloudBusy(false);
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloudAuthSession || !commentText.trim()) return;
    setCloudBusy(true);
    const res = await postProjectComment(project.id, currentTime, commentText.trim(), cloudAuthSession.token);
    setCloudBusy(false);
    if (res.ok && res.data) {
      setComments((prev) => [...prev, res.data!].sort((a, b) => a.time - b.time));
      setCommentText('');
    } else {
      setCloudError(res.error || 'Sync the project before posting review comments.');
    }
  };

  const handleToggleResolve = async (commentId: string) => {
    if (!cloudAuthSession) return;
    const res = await toggleProjectCommentResolved(project.id, commentId, cloudAuthSession.token);
    if (res.ok && res.data) setComments(res.data);
  };

  const versions = project.versions ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="projects-modal-title"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl rounded-lg bg-[#12151C] border border-white/15 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <h2 id="projects-modal-title" className="text-sm font-semibold text-[#F1F3F5]">
            Projects, Snapshots & Cloud Review
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close projects modal"
            className="p-1 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.08]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 pt-3 border-b border-white/[0.08] flex items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('local')}
            className={`px-3 py-2 text-xs font-medium border-b-2 transition-colors ${
              tab === 'local'
                ? 'border-blue-500 text-white'
                : 'border-transparent text-[#94A3B8] hover:text-white'
            }`}
          >
            Local Projects ({projectsList.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('versions')}
            className={`px-3 py-2 text-xs font-medium border-b-2 inline-flex items-center gap-1.5 transition-colors ${
              tab === 'versions'
                ? 'border-blue-500 text-white'
                : 'border-transparent text-[#94A3B8] hover:text-white'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Version History ({versions.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('cloud')}
            className={`px-3 py-2 text-xs font-medium border-b-2 inline-flex items-center gap-1.5 transition-colors ${
              tab === 'cloud'
                ? 'border-blue-500 text-white'
                : 'border-transparent text-[#94A3B8] hover:text-white'
            }`}
          >
            <Cloud className="w-3.5 h-3.5" />
            <span>Cloud & Review</span>
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {tab === 'local' && (
            <>
              <div className="space-y-2">
                <form onSubmit={handleCreate} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="New project name..."
                    className="flex-1 rounded-md bg-[#0B0D11] border border-white/10 focus:border-blue-500 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                  />
                  <button
                    type="submit"
                    className="px-3 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    <span>New</span>
                  </button>
                </form>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={importJsonRef}
                    type="file"
                    accept=".clipforge,.json,application/json"
                    className="hidden"
                    onChange={handleImportJson}
                  />
                  <input
                    ref={importZipRef}
                    type="file"
                    accept=".zip,application/zip"
                    className="hidden"
                    onChange={handleImportZip}
                  />
                  <button
                    type="button"
                    disabled={zipBusy}
                    onClick={handleExportZip}
                    title="Export complete ZIP backup with original video, audio & image files"
                    className="px-2.5 py-1.5 rounded-md bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-xs font-medium text-emerald-200 inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    <span>{zipBusy ? 'Working...' : 'Export .zip Backup'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={zipBusy}
                    onClick={() => importZipRef.current?.click()}
                    title="Restore project and original media files from a .zip backup"
                    className="px-2.5 py-1.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs text-[#CBD5E1] inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Restore .zip</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleExportJson}
                    title="Export lightweight project timeline JSON (.clipforge)"
                    className="px-2.5 py-1.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs text-[#CBD5E1] inline-flex items-center gap-1"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>.clipforge</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => importJsonRef.current?.click()}
                    title="Import .clipforge project JSON file"
                    className="px-2.5 py-1.5 rounded-md bg-[#181C25] hover:bg-[#222834] border border-white/10 text-xs text-[#CBD5E1] inline-flex items-center gap-1"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Import JSON</span>
                  </button>
                </div>
              </div>

              {missingAssetIds.length > 0 && (
                <div className="p-2.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    {missingAssetIds.length} media file{missingAssetIds.length === 1 ? ' is' : 's are'} missing locally for this project. Relink them in Media Library or restore from a <code className="font-mono">.zip</code> backup.
                  </span>
                </div>
              )}

              {storageQuota && (
                <div
                  className={`p-2.5 rounded-md border space-y-1.5 ${
                    storageQuota.level === 'critical'
                      ? 'bg-red-500/10 border-red-500/35'
                      : storageQuota.level === 'warning'
                      ? 'bg-amber-500/10 border-amber-500/35'
                      : 'bg-[#0B0D11] border-white/[0.08]'
                  }`}
                >
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="inline-flex items-center gap-1.5 text-[#CBD5E1] font-medium">
                      <HardDrive className="w-3.5 h-3.5 text-blue-400" />
                      <span>Local Browser Storage (IndexedDB)</span>
                    </span>
                    <span className="font-mono text-[#94A3B8]">
                      {storageQuota.usedMB} / {storageQuota.quotaMB} MB ({storageQuota.percentUsed}%)
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className={`h-full transition-all ${
                        storageQuota.level === 'critical'
                          ? 'bg-red-500'
                          : storageQuota.level === 'warning'
                          ? 'bg-amber-400'
                          : 'bg-blue-500'
                      }`}
                      style={{ width: `${Math.max(2, Math.min(100, storageQuota.percentUsed))}%` }}
                    />
                  </div>
                  {storageQuota.level !== 'ok' && (
                    <p className="text-[10px] text-amber-200">
                      Local storage quota is running low. Export a <code className="font-mono">.zip</code> backup and remove unused media assets to free space.
                    </p>
                  )}
                </div>
              )}

              <div className="max-h-72 overflow-y-auto space-y-2">
                {projectsList.length === 0 ? (
                  <p className="text-xs text-[#94A3B8] py-4 text-center">
                    Your current project will appear here automatically once saved.
                  </p>
                ) : (
                  projectsList.map((item) => {
                    const isCurrent = item.id === project.id;
                    return (
                      <div
                        key={item.id}
                        className={`p-3 rounded-md border flex items-center justify-between gap-3 ${
                          isCurrent
                            ? 'bg-blue-600/10 border-blue-500/40'
                            : 'bg-[#181C25] border-white/[0.07]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={async () => {
                            if (!isCurrent) await openProjectById(item.id);
                            onClose();
                          }}
                          className="flex-1 text-left min-w-0"
                        >
                          <p className="text-xs font-semibold text-[#F1F3F5] truncate">
                            {item.title}{' '}
                            {isCurrent && <span className="text-blue-400 font-normal">(Current)</span>}
                          </p>
                          <p className="text-[11px] text-[#94A3B8] font-mono mt-0.5">
                            {item.canvas.width}×{item.canvas.height} · {item.clipCount} clips ·{' '}
                            {new Date(item.updatedAt).toLocaleString()}
                          </p>
                        </button>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => duplicateProjectById(item.id)}
                            title="Duplicate project"
                            aria-label={`Duplicate ${item.title}`}
                            className="p-1.5 rounded text-[#94A3B8] hover:text-white hover:bg-white/[0.08]"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteProjectById(item.id)}
                            title="Delete project"
                            aria-label={`Delete ${item.title}`}
                            className="p-1.5 rounded text-[#94A3B8] hover:text-red-400 hover:bg-red-500/10"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}

          {tab === 'versions' && (
            <>
              <form onSubmit={handleSaveSnapshot} className="flex items-center gap-2">
                <input
                  type="text"
                  value={snapshotLabel}
                  onChange={(e) => setSnapshotLabel(e.target.value)}
                  placeholder="Snapshot label (e.g. Before Color Grade)..."
                  className="flex-1 rounded-md bg-[#0B0D11] border border-white/10 focus:border-blue-500 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                />
                <button
                  type="submit"
                  className="px-3.5 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <History className="w-3.5 h-3.5" />
                  <span>Save Snapshot</span>
                </button>
              </form>

              <div className="max-h-72 overflow-y-auto space-y-2">
                {versions.length === 0 ? (
                  <p className="text-xs text-[#94A3B8] py-6 text-center">
                    No snapshots saved yet. Save a version checkpoint before trying major timeline or AI edits.
                  </p>
                ) : (
                  versions.map((snap) => (
                    <div
                      key={snap.id}
                      className="p-3 rounded-md bg-[#181C25] border border-white/[0.07] flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#F1F3F5] truncate">{snap.label}</p>
                        <p className="text-[11px] text-[#94A3B8] font-mono mt-0.5">
                          {snap.clips.length} clips · {snap.tracks.length} tracks ·{' '}
                          {new Date(snap.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          dispatch({ type: 'RESTORE_VERSION_SNAPSHOT', versionId: snap.id });
                          showToast(`Restored snapshot "${snap.label}"`, 'success');
                        }}
                        className="px-2.5 py-1.5 rounded bg-blue-600/20 hover:bg-blue-600 text-blue-200 hover:text-white text-xs font-medium inline-flex items-center gap-1 transition-colors shrink-0"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Restore</span>
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {tab === 'cloud' && (
            <>
              {!cloudAuthSession ? (
                <div className="space-y-3">
                  <div className="p-3 rounded-md bg-[#0B0D11] border border-white/[0.08] space-y-1">
                    <p className="text-xs font-semibold text-[#F1F3F5]">Optional Cloud Account</p>
                    <p className="text-[11px] text-[#94A3B8] leading-relaxed">
                      Sign in to isolate synced projects, upload media blobs for cross-device restoration, and generate review links. Local IndexedDB editing works 100% offline without signing in.
                    </p>
                  </div>

                  <form onSubmit={handleAuthSubmit} className="p-3.5 rounded-md bg-[#181C25] border border-white/[0.08] space-y-2.5">
                    <div className="flex items-center gap-2 border-b border-white/[0.08] pb-2">
                      <button
                        type="button"
                        onClick={() => setAuthMode('login')}
                        className={`px-2.5 py-1 rounded text-xs font-medium ${
                          authMode === 'login' ? 'bg-blue-600 text-white' : 'text-[#94A3B8]'
                        }`}
                      >
                        Sign In
                      </button>
                      <button
                        type="button"
                        onClick={() => setAuthMode('register')}
                        className={`px-2.5 py-1 rounded text-xs font-medium ${
                          authMode === 'register' ? 'bg-blue-600 text-white' : 'text-[#94A3B8]'
                        }`}
                      >
                        Create Account
                      </button>
                    </div>

                    {authMode === 'register' && (
                      <input
                        type="text"
                        value={authName}
                        onChange={(e) => setAuthName(e.target.value)}
                        placeholder="Display Name"
                        className="w-full rounded bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                      />
                    )}
                    <input
                      type="email"
                      required
                      value={authEmail}
                      onChange={(e) => setAuthEmail(e.target.value)}
                      placeholder="Email address"
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                    />
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={authPassword}
                      onChange={(e) => setAuthPassword(e.target.value)}
                      placeholder="Password (8+ chars, letter & number)"
                      className="w-full rounded bg-[#0B0D11] border border-white/10 px-3 py-2 text-xs text-[#F1F3F5] outline-none"
                    />
                    <button
                      type="submit"
                      disabled={cloudBusy}
                      className="w-full py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold"
                    >
                      {cloudBusy
                        ? 'Authenticating...'
                        : authMode === 'register'
                        ? 'Register & Connect Cloud'
                        : 'Sign In to Cloud'}
                    </button>
                  </form>

                  {cloudError && (
                    <div className="p-3 rounded-md bg-red-500/10 border border-red-500/30 text-xs text-red-200">
                      {cloudError}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Signed-in header */}
                  <div className="px-3 py-2 rounded-md bg-[#0B0D11] border border-white/[0.08] flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <UserCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="text-[#F1F3F5] truncate">
                        {cloudAuthSession.user.name} <span className="text-[#64748B]">({cloudAuthSession.user.email})</span>
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setCloudAuthSession(null);
                        setCloudProjects([]);
                        setComments([]);
                        setShareUrl(null);
                      }}
                      className="text-[11px] text-[#94A3B8] hover:text-white inline-flex items-center gap-1 shrink-0"
                    >
                      <LogOut className="w-3 h-3" />
                      <span>Sign Out</span>
                    </button>
                  </div>

                  {/* Sync & Share bar */}
                  <div className="flex items-center justify-between gap-2 p-3 rounded-md bg-[#181C25] border border-white/[0.08]">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-[#F1F3F5] truncate">
                        Active: {project.title}
                      </p>
                      <p className="text-[11px] text-[#94A3B8]">
                        Uploads timeline JSON + hashed media blobs (≤44MB) to your isolated workspace.
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <select
                        value={shareExpiryHours}
                        onChange={(e) => setShareExpiryHours(e.target.value)}
                        aria-label="Share link expiration"
                        className="rounded-md bg-[#0B0D11] border border-white/10 px-2 py-2 text-[11px] text-[#CBD5E1] outline-none"
                      >
                        <option value="24">24h</option>
                        <option value="168">7d</option>
                        <option value="720">30d</option>
                        <option value="0">No expiry</option>
                      </select>
                      <button
                        type="button"
                        disabled={cloudBusy}
                        onClick={handleCreateShare}
                        title="Create read-only review link"
                        className="px-2.5 py-2 rounded-md bg-[#0B0D11] hover:bg-white/[0.08] border border-white/10 text-xs text-[#CBD5E1] inline-flex items-center gap-1"
                      >
                        <Share2 className="w-3.5 h-3.5 text-sky-400" />
                        <span>Share</span>
                      </button>
                      <button
                        type="button"
                        disabled={cloudBusy}
                        onClick={handlePushCloud}
                        className="px-3 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                      >
                        <CloudUpload className="w-3.5 h-3.5" />
                        <span>{cloudBusy ? 'Syncing...' : 'Sync Now'}</span>
                      </button>
                    </div>
                  </div>

                  {syncNote && (
                    <div className="p-2.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-[11px] text-emerald-200">
                      {syncNote}
                    </div>
                  )}

                  {shareUrl && (
                    <div className="p-2.5 rounded bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200 flex items-center justify-between gap-2">
                      <span className="truncate font-mono">{shareUrl}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(shareUrl);
                          showToast('Share link copied', 'success');
                        }}
                        className="px-2 py-0.5 rounded bg-sky-600/30 hover:bg-sky-600 text-white shrink-0"
                      >
                        Copy
                      </button>
                    </div>
                  )}

                  {shareLinks.length > 0 && (
                    <div className="p-2.5 rounded-md bg-[#0B0D11] border border-white/[0.07] space-y-1.5">
                      <p className="text-[11px] font-medium text-[#CBD5E1]">
                        Review Share Links ({shareLinks.filter((s) => s.active).length} active)
                      </p>
                      <div className="max-h-24 overflow-y-auto space-y-1">
                        {shareLinks.map((s) => (
                          <div
                            key={s.token}
                            className="flex items-center justify-between gap-2 text-[11px] px-2 py-1 rounded bg-[#181C25]"
                          >
                            <span className={`font-mono truncate ${s.active ? 'text-sky-300' : 'text-[#64748B] line-through'}`}>
                              ...{s.token.slice(-10)} ·{' '}
                              {s.revokedAt
                                ? 'Revoked'
                                : s.expiresAt
                                ? `Exp ${new Date(s.expiresAt).toLocaleDateString()}`
                                : 'No expiry'}
                            </span>
                            {s.active && (
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    const url = `${window.location.origin}${s.sharePath}`;
                                    navigator.clipboard?.writeText(url);
                                    showToast('Share link copied', 'success');
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.12] text-[#CBD5E1]"
                                >
                                  Copy
                                </button>
                                <button
                                  type="button"
                                  disabled={cloudBusy}
                                  onClick={() => handleRevokeShare(s.token)}
                                  className="px-1.5 py-0.5 rounded bg-red-500/15 hover:bg-red-500/30 text-red-300"
                                >
                                  Revoke
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {cloudError && (
                    <div className="p-3 rounded-md bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
                      {cloudError}
                    </div>
                  )}

                  {/* Synced Projects */}
                  <div className="max-h-44 overflow-y-auto space-y-2">
                    {cloudProjects.length === 0 && !cloudBusy && !cloudError ? (
                      <p className="text-xs text-[#94A3B8] py-4 text-center">
                        No synced projects in this account yet. Click Sync Now to upload your timeline & assets.
                      </p>
                    ) : (
                      cloudProjects.map((item) => (
                        <div
                          key={item.id}
                          className="p-2.5 rounded-md bg-[#181C25] border border-white/[0.07] flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-[#F1F3F5] truncate">{item.title}</p>
                            <p className="text-[11px] text-[#94A3B8] font-mono mt-0.5">
                              {item.canvas.width}×{item.canvas.height} · {item.clipCount} clips ·{' '}
                              {item.assetManifestCount ?? 0} assets · {new Date(item.updatedAt).toLocaleString()}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={cloudBusy}
                              onClick={() => handleRestoreCloud(item.id)}
                              className="px-2.5 py-1.5 rounded bg-blue-600/20 hover:bg-blue-600 text-blue-200 hover:text-white text-xs font-medium"
                            >
                              Restore
                            </button>
                            <button
                              type="button"
                              disabled={cloudBusy}
                              onClick={() => handleDeleteCloud(item.id)}
                              aria-label={`Delete cloud project ${item.title}`}
                              className="p-1.5 rounded text-[#94A3B8] hover:text-red-400 hover:bg-red-500/10"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* Timeline Review Comments */}
                  <div className="pt-3 border-t border-white/[0.08] space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-[#CBD5E1] inline-flex items-center gap-1.5">
                        <MessageSquare className="w-3.5 h-3.5 text-blue-400" />
                        <span>Timeline Review Comments ({comments.length})</span>
                      </span>
                      <span className="font-mono text-[10px] text-[#94A3B8]">
                        Playhead: {formatTimecode(currentTime)}
                      </span>
                    </div>
                    <form onSubmit={handlePostComment} className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        placeholder={`Add review note at ${formatTimecode(currentTime)}...`}
                        className="flex-1 rounded bg-[#0B0D11] border border-white/10 px-2.5 py-1.5 text-xs text-[#F1F3F5] outline-none"
                      />
                      <button
                        type="submit"
                        disabled={cloudBusy || !commentText.trim()}
                        className="px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-medium"
                      >
                        Post
                      </button>
                    </form>
                    {comments.length > 0 && (
                      <div className="max-h-32 overflow-y-auto space-y-1">
                        {comments.map((c) => (
                          <div
                            key={c.id}
                            className={`p-2 rounded bg-[#0B0D11] border border-white/[0.06] flex items-center justify-between gap-2 text-[11px] ${
                              c.resolved ? 'opacity-55' : ''
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setPlayhead(c.time)}
                              className="text-left min-w-0 flex-1"
                            >
                              <span className="font-mono text-blue-400 mr-1.5">{formatTimecode(c.time)}</span>
                              <span className="text-[#CBD5E1] font-medium mr-1.5">{c.authorName}:</span>
                              <span className={c.resolved ? 'line-through text-[#64748B]' : 'text-[#F1F3F5]'}>
                                {c.text}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleResolve(c.id)}
                              title={c.resolved ? 'Reopen note' : 'Resolve note'}
                              className={`p-1 rounded ${
                                c.resolved ? 'text-emerald-400' : 'text-[#64748B] hover:text-emerald-300'
                              }`}
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
