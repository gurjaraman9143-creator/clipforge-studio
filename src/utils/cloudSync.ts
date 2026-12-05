import type { MediaAsset, ProjectData, ProjectSummary } from '../types/editor';
import { migrateProject } from './migrations';

export interface CloudUser {
  id: string;
  email: string;
  name: string;
  createdAt?: number;
}

export interface CloudAuthSession {
  user: CloudUser;
  token: string;
}

export interface CloudAssetManifestEntry {
  assetId: string;
  hash: string;
  name: string;
  type: 'video' | 'image' | 'audio';
  mimeType: string;
  size: number;
  duration: number;
  width: number;
  height: number;
}

export interface TimelineReviewComment {
  id: string;
  authorName: string;
  time: number;
  text: string;
  createdAt: number;
  resolved: boolean;
}

export interface CloudSyncResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface SaveCloudProjectRequest {
  project: ProjectData;
  assetManifest?: CloudAssetManifestEntry[];
}

export function buildSaveCloudProjectBody(
  project: ProjectData,
  assetManifest?: CloudAssetManifestEntry[]
): SaveCloudProjectRequest {
  return assetManifest && assetManifest.length > 0 ? { project, assetManifest } : { project };
}

export function buildAssetManifest(project: ProjectData, assets: MediaAsset[]): CloudAssetManifestEntry[] {
  const usedIds = new Set<string>(project.assetIds ?? []);
  for (const c of project.clips) {
    if (c.assetId) usedIds.add(c.assetId);
  }
  const manifest: CloudAssetManifestEntry[] = [];
  for (const a of assets) {
    if (!usedIds.has(a.id) || a.missing || !a.hash) continue;
    manifest.push({
      assetId: a.id,
      hash: a.hash,
      name: a.name,
      type: a.type,
      mimeType: a.mimeType,
      size: a.size,
      duration: a.duration,
      width: a.width,
      height: a.height,
    });
  }
  return manifest;
}

export async function registerCloudAccount(
  email: string,
  password: string,
  name?: string
): Promise<CloudSyncResponse<CloudAuthSession>> {
  try {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    });
    const json = (await res.json().catch(() => ({}))) as Partial<CloudAuthSession> & { error?: string };
    if (!res.ok || !json.token || !json.user) {
      return { ok: false, error: json.error || `Registration failed (${res.status})` };
    }
    return { ok: true, data: { token: json.token, user: json.user } };
  } catch {
    return { ok: false, error: 'Cloud authentication server unreachable' };
  }
}

export async function loginCloudAccount(
  email: string,
  password: string
): Promise<CloudSyncResponse<CloudAuthSession>> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const json = (await res.json().catch(() => ({}))) as Partial<CloudAuthSession> & { error?: string };
    if (!res.ok || !json.token || !json.user) {
      return { ok: false, error: json.error || `Sign in failed (${res.status})` };
    }
    return { ok: true, data: { token: json.token, user: json.user } };
  } catch {
    return { ok: false, error: 'Cloud authentication server unreachable' };
  }
}

export async function listCloudProjects(
  authToken?: string | null
): Promise<CloudSyncResponse<(ProjectSummary & { assetManifestCount?: number })[]>> {
  try {
    const headers: Record<string, string> = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch('/api/cloud/projects', { headers });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error || `Server returned ${res.status}` };
    }
    const json = (await res.json()) as {
      projects?: (ProjectSummary & { assetManifestCount?: number })[];
    };
    return { ok: true, data: json.projects ?? [] };
  } catch {
    return { ok: false, error: 'Cloud sync server unavailable' };
  }
}

export async function uploadCloudAsset(
  asset: MediaAsset,
  authToken: string
): Promise<CloudSyncResponse<{ hash: string; deduplicated: boolean }>> {
  if (!asset.hash || asset.missing || !asset.blob) {
    return { ok: false, error: 'Asset binary unavailable' };
  }
  if (asset.size > 44 * 1024 * 1024) {
    return { ok: false, error: `"${asset.name}" exceeds 44MB cloud asset upload cap` };
  }
  try {
    const res = await fetch(`/api/cloud/assets/${encodeURIComponent(asset.hash)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Asset-Name': asset.name,
        'X-Asset-Mime': asset.mimeType || 'application/octet-stream',
      },
      body: asset.blob,
    });
    const json = (await res.json().catch(() => ({}))) as {
      hash?: string;
      deduplicated?: boolean;
      error?: string;
    };
    if (!res.ok) {
      return { ok: false, error: json.error || `Asset upload failed (${res.status})` };
    }
    return { ok: true, data: { hash: json.hash || asset.hash, deduplicated: Boolean(json.deduplicated) } };
  } catch {
    return { ok: false, error: 'Failed to upload asset blob' };
  }
}

export async function downloadCloudAssetBlob(
  hash: string,
  authToken: string
): Promise<CloudSyncResponse<{ blob: Blob; name?: string; mimeType?: string }>> {
  try {
    const res = await fetch(`/api/cloud/assets/${encodeURIComponent(hash)}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error || `Asset fetch failed (${res.status})` };
    }
    const blob = await res.blob();
    const rawName = res.headers.get('X-Asset-Name');
    return {
      ok: true,
      data: {
        blob,
        name: rawName ? decodeURIComponent(rawName) : undefined,
        mimeType: res.headers.get('Content-Type') || blob.type,
      },
    };
  } catch {
    return { ok: false, error: 'Failed to download asset blob' };
  }
}

export async function pushCloudProject(
  project: ProjectData,
  authToken?: string | null,
  assetManifest?: CloudAssetManifestEntry[]
): Promise<CloudSyncResponse<{ id: string; updatedAt: number }>> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch('/api/cloud/projects', {
      method: 'POST',
      headers,
      body: JSON.stringify(buildSaveCloudProjectBody(project, assetManifest)),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error || `Failed (${res.status})` };
    }
    const json = (await res.json()) as { id: string; updatedAt: number };
    return { ok: true, data: json };
  } catch {
    return { ok: false, error: 'Cloud sync server unreachable' };
  }
}

export async function fetchCloudProject(
  projectId: string,
  authToken?: string | null
): Promise<CloudSyncResponse<{ project: ProjectData; assetManifest: CloudAssetManifestEntry[] }>> {
  try {
    const headers: Record<string, string> = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}`, { headers });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error || `Failed (${res.status})` };
    }
    const json = (await res.json()) as {
      project?: ProjectData;
      assetManifest?: CloudAssetManifestEntry[];
    };
    if (!json.project) return { ok: false, error: 'Project missing in response' };
    return {
      ok: true,
      data: {
        project: migrateProject(json.project),
        assetManifest: Array.isArray(json.assetManifest) ? json.assetManifest : [],
      },
    };
  } catch {
    return { ok: false, error: 'Cloud sync server unreachable' };
  }
}

export async function deleteCloudProject(
  projectId: string,
  authToken?: string | null
): Promise<CloudSyncResponse<void>> {
  try {
    const headers: Record<string, string> = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers,
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error || `Failed (${res.status})` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Cloud sync server unreachable' };
  }
}

export interface ShareLinkInfo {
  token: string;
  projectId: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  active: boolean;
  sharePath: string;
  label?: string;
}

export async function createProjectShareLink(
  projectId: string,
  authToken: string,
  options?: { expiresInHours?: number | null; label?: string }
): Promise<CloudSyncResponse<{ shareToken: string; sharePath: string; expiresAt: number | null }>> {
  try {
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}/share`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expiresInHours: options?.expiresInHours ?? null,
        label: options?.label,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      shareToken?: string;
      sharePath?: string;
      expiresAt?: number | null;
      error?: string;
    };
    if (!res.ok || !json.shareToken) {
      return { ok: false, error: json.error || 'Failed to create share link' };
    }
    return {
      ok: true,
      data: {
        shareToken: json.shareToken,
        sharePath: json.sharePath || '',
        expiresAt: json.expiresAt ?? null,
      },
    };
  } catch {
    return { ok: false, error: 'Share endpoint unreachable' };
  }
}

export async function listProjectShareLinks(
  projectId: string,
  authToken: string
): Promise<CloudSyncResponse<ShareLinkInfo[]>> {
  try {
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}/shares`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const json = (await res.json().catch(() => ({}))) as {
      shares?: ShareLinkInfo[];
      error?: string;
    };
    if (!res.ok) return { ok: false, error: json.error || 'Failed to list share links' };
    return { ok: true, data: json.shares ?? [] };
  } catch {
    return { ok: false, error: 'Share endpoint unreachable' };
  }
}

export async function revokeProjectShareLink(
  projectId: string,
  token: string,
  authToken: string
): Promise<CloudSyncResponse<void>> {
  try {
    const res = await fetch(
      `/api/cloud/projects/${encodeURIComponent(projectId)}/shares/${encodeURIComponent(token)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      }
    );
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) return { ok: false, error: json.error || 'Failed to revoke share link' };
    return { ok: true };
  } catch {
    return { ok: false, error: 'Share endpoint unreachable' };
  }
}

export async function listProjectComments(
  projectId: string,
  authToken: string
): Promise<CloudSyncResponse<TimelineReviewComment[]>> {
  try {
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}/comments`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const json = (await res.json().catch(() => ({}))) as {
      comments?: TimelineReviewComment[];
      error?: string;
    };
    if (!res.ok) return { ok: false, error: json.error || 'Failed to load comments' };
    return { ok: true, data: json.comments ?? [] };
  } catch {
    return { ok: false, error: 'Comments endpoint unreachable' };
  }
}

export async function postProjectComment(
  projectId: string,
  time: number,
  text: string,
  authToken: string
): Promise<CloudSyncResponse<TimelineReviewComment>> {
  try {
    const res = await fetch(`/api/cloud/projects/${encodeURIComponent(projectId)}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ time, text }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      comment?: TimelineReviewComment;
      error?: string;
    };
    if (!res.ok || !json.comment) {
      return { ok: false, error: json.error || 'Failed to post comment' };
    }
    return { ok: true, data: json.comment };
  } catch {
    return { ok: false, error: 'Comments endpoint unreachable' };
  }
}

export async function toggleProjectCommentResolved(
  projectId: string,
  commentId: string,
  authToken: string
): Promise<CloudSyncResponse<TimelineReviewComment[]>> {
  try {
    const res = await fetch(
      `/api/cloud/projects/${encodeURIComponent(projectId)}/comments/${encodeURIComponent(commentId)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${authToken}` },
      }
    );
    const json = (await res.json().catch(() => ({}))) as {
      comments?: TimelineReviewComment[];
      error?: string;
    };
    if (!res.ok) return { ok: false, error: json.error || 'Failed to update comment' };
    return { ok: true, data: json.comments ?? [] };
  } catch {
    return { ok: false, error: 'Comments endpoint unreachable' };
  }
}
