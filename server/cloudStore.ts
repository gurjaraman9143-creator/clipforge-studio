import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createObjectStorageFromEnv, type ObjectStorageAdapter } from './objectStorage.ts';

export interface CloudUserPublic {
  id: string;
  email: string;
  name: string;
  createdAt: number;
}

interface StoredUserRecord extends CloudUserPublic {
  passwordSalt: string;
  passwordHash: string;
  scryptParams?: { N: number; r: number; p: number };
  failedLoginAttempts?: number;
  lockedUntil?: number;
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

interface AssetMetaRecord {
  hash: string;
  sha256: string;
  name: string;
  mimeType: string;
  size: number;
  ownerUserIds: string[];
  updatedAt: number;
}

export interface ShareRecord {
  token: string;
  ownerUserId: string;
  projectId: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  label?: string;
}

export interface ShareLinkSummary {
  token: string;
  projectId: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  active: boolean;
  label?: string;
}

export interface CloudStoreOptions {
  sessionSecret?: string;
  requireStableSecret?: boolean;
  objectStorage?: ObjectStorageAdapter;
  maxFailedLogins?: number;
  lockoutDurationMs?: number;
}

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  'qwerty123',
  'admin123',
  'letmein1',
  'welcome1',
]);

export function validatePasswordStrength(password: string, email = ''): void {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }
  if (password.length > 128) {
    throw new Error('Password must be at most 128 characters.');
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasDigitOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password);
  if (!hasLetter || !hasDigitOrSymbol) {
    throw new Error('Password must include at least one letter and one number or symbol.');
  }
  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    throw new Error('Please choose a stronger, less common password.');
  }
  const emailLocal = email.split('@')[0]?.toLowerCase() || '';
  if (emailLocal.length >= 4 && lower === emailLocal) {
    throw new Error('Password cannot be identical to your email username.');
  }
}

export function validateAndNormalizeAssetHash(rawHash: string, bytes: Uint8Array): {
  normalizedHash: string;
  sha256: string;
} {
  const trimmed = String(rawHash || '').trim().toLowerCase();
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  const exactMatch = /^[a-f0-9]{64}$/.test(trimmed);
  if (exactMatch) {
    if (trimmed !== actualSha256) {
      throw new Error('Asset hash mismatch: uploaded content does not match SHA-256 digest.');
    }
    return { normalizedHash: trimmed, sha256: actualSha256 };
  }

  const sizedMatch = /^([a-f0-9]{64})_(\d+)$/.exec(trimmed);
  if (sizedMatch) {
    const [, hexPart, sizePart] = sizedMatch;
    if (hexPart !== actualSha256 || Number(sizePart) !== bytes.byteLength) {
      throw new Error('Asset hash mismatch: uploaded content or byte size does not match SHA-256 digest.');
    }
    return { normalizedHash: `${actualSha256}_${bytes.byteLength}`, sha256: actualSha256 };
  }

  throw new Error('Invalid asset hash format. Expected SHA-256 hex digest.');
}

function sanitizeId(raw: string, label = 'ID'): string {
  const clean = path.basename(String(raw || '')).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean || clean.length > 128) {
    throw new Error(`Invalid ${label}`);
  }
  return clean;
}

function assertSubpath(baseDir: string, targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(path.resolve(baseDir) + path.sep)) {
    throw new Error('Invalid storage path');
  }
  return resolved;
}

function hashPassword(
  password: string,
  saltHex?: string,
  params = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }
): { salt: string; hash: string; scryptParams: { N: number; r: number; p: number } } {
  const salt = saltHex || crypto.randomBytes(32).toString('hex');
  const derived = crypto
    .scryptSync(password, salt, 64, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: SCRYPT_MAXMEM,
    })
    .toString('hex');
  return { salt, hash: derived, scryptParams: params };
}

function verifyPassword(
  password: string,
  salt: string,
  expectedHex: string,
  params?: { N: number; r: number; p: number }
): boolean {
  const opts = params
    ? { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM }
    : { N: 16384, r: 8, p: 1, maxmem: SCRYPT_MAXMEM };
  const derived = crypto.scryptSync(password, salt, 64, opts);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function createCloudStore(
  baseDir = path.resolve(process.cwd(), '.clipforge-cloud'),
  options: CloudStoreOptions = {}
) {
  const requireStableSecret = options.requireStableSecret ?? process.env.NODE_ENV === 'production';
  const maxFailedLogins = Math.max(2, options.maxFailedLogins ?? 5);
  const lockoutDurationMs = Math.max(1000, options.lockoutDurationMs ?? 5 * 60 * 1000);

  const resolveSigningSecret = (): string => {
    const explicit = options.sessionSecret?.trim();
    if (explicit) {
      if (requireStableSecret && explicit.length < 32) {
        throw new Error('SESSION_SECRET must be at least 32 characters in production.');
      }
      return explicit;
    }
    const envSecret = (process.env.SESSION_SECRET || '').trim();
    if (envSecret) {
      if (requireStableSecret && envSecret.length < 32) {
        throw new Error('SESSION_SECRET must be at least 32 characters in production.');
      }
      return envSecret;
    }
    if (requireStableSecret) {
      throw new Error(
        'SESSION_SECRET environment variable (minimum 32 characters) is required when NODE_ENV=production.'
      );
    }
    return EPHEMERAL_FALLBACK_SECRET;
  };

  // Fail fast at initialization if production lacks a stable SESSION_SECRET
  resolveSigningSecret();

  const usersFile = path.join(baseDir, 'users.json');
  const assetsDir = path.join(baseDir, 'assets');
  const sharesDir = path.join(baseDir, 'shares');
  const objectStorage: ObjectStorageAdapter =
    options.objectStorage ?? createObjectStorageFromEnv(path.join(baseDir, 'objects'));

  // Per-key async lock queue for serialized read-modify-write safety
  const lockChains = new Map<string, Promise<void>>();
  const withLock = async <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = lockChains.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => nextGate);
    lockChains.set(lockKey, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (lockChains.get(lockKey) === queued) {
        lockChains.delete(lockKey);
      }
    }
  };

  const userProjectsDir = (userId: string) => {
    const uid = sanitizeId(userId, 'userId');
    return assertSubpath(baseDir, path.join(baseDir, 'users', uid, 'projects'));
  };

  const userCommentsDir = (userId: string) => {
    const uid = sanitizeId(userId, 'userId');
    return assertSubpath(baseDir, path.join(baseDir, 'users', uid, 'comments'));
  };

  const readUsers = async (): Promise<StoredUserRecord[]> => {
    try {
      const raw = await fs.readFile(usersFile, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as StoredUserRecord[]) : [];
    } catch {
      return [];
    }
  };

  const writeUsers = async (users: StoredUserRecord[]): Promise<void> => {
    await fs.mkdir(baseDir, { recursive: true });
    await atomicWriteText(usersFile, JSON.stringify(users, null, 2));
  };

  const signToken = (user: CloudUserPublic): string => {
    const secret = resolveSigningSecret();
    const payloadObj = {
      uid: user.id,
      email: user.email,
      name: user.name,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    };
    const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  };

  const verifyToken = (token: string | undefined | null): CloudUserPublic | null => {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const secret = resolveSigningSecret();
    const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        uid?: string;
        email?: string;
        name?: string;
        exp?: number;
      };
      if (!decoded.uid || !decoded.email || !decoded.exp || decoded.exp < Date.now()) {
        return null;
      }
      return {
        id: decoded.uid,
        email: decoded.email,
        name: decoded.name || decoded.email.split('@')[0],
        createdAt: 0,
      };
    } catch {
      return null;
    }
  };

  const registerUser = async (input: {
    email: string;
    password: string;
    name?: string;
  }): Promise<{ user: CloudUserPublic; token: string }> => {
    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    const name = String(input.name || '').trim() || email.split('@')[0] || 'Creator';

    if (!EMAIL_REGEX.test(email) || email.length > 254) {
      throw new Error('Valid email address is required.');
    }
    validatePasswordStrength(password, email);

    return withLock('users', async () => {
      const users = await readUsers();
      if (users.some((u) => u.email === email)) {
        throw new Error('An account with this email already exists.');
      }

      const { salt, hash, scryptParams } = hashPassword(password);
      const user: StoredUserRecord = {
        id: `usr_${crypto.randomBytes(8).toString('hex')}`,
        email,
        name: name.slice(0, 48),
        createdAt: Date.now(),
        passwordSalt: salt,
        passwordHash: hash,
        scryptParams,
        failedLoginAttempts: 0,
      };
      users.push(user);
      await writeUsers(users);

      const pub: CloudUserPublic = {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt,
      };
      return { user: pub, token: signToken(pub) };
    });
  };

  const loginUser = async (input: {
    email: string;
    password: string;
  }): Promise<{ user: CloudUserPublic; token: string }> => {
    const email = String(input.email || '').trim().toLowerCase();
    const password = String(input.password || '');
    if (!email || !password || password.length > 128) {
      throw new Error('Invalid email or password.');
    }

    return withLock('users', async () => {
      const users = await readUsers();
      const idx = users.findIndex((u) => u.email === email);
      if (idx === -1) {
        throw new Error('Invalid email or password.');
      }
      const found = users[idx];
      const now = Date.now();
      if (found.lockedUntil && found.lockedUntil > now) {
        const waitSec = Math.max(1, Math.ceil((found.lockedUntil - now) / 1000));
        throw new Error(`Account temporarily locked due to repeated failed attempts. Retry in ${waitSec}s.`);
      }

      const valid = verifyPassword(password, found.passwordSalt, found.passwordHash, found.scryptParams);
      if (!valid) {
        const attempts = (found.failedLoginAttempts ?? 0) + 1;
        users[idx] = {
          ...found,
          failedLoginAttempts: attempts,
          lockedUntil: attempts >= maxFailedLogins ? now + lockoutDurationMs : undefined,
        };
        await writeUsers(users);
        throw new Error('Invalid email or password.');
      }

      if ((found.failedLoginAttempts ?? 0) > 0 || found.lockedUntil) {
        users[idx] = {
          ...found,
          failedLoginAttempts: 0,
          lockedUntil: undefined,
        };
        await writeUsers(users);
      }

      const pub: CloudUserPublic = {
        id: found.id,
        email: found.email,
        name: found.name,
        createdAt: found.createdAt,
      };
      return { user: pub, token: signToken(pub) };
    });
  };

  const listProjects = async (userId: string) => {
    const dir = userProjectsDir(userId);
    await fs.mkdir(dir, { recursive: true });
    const files = await fs.readdir(dir);
    const summaries = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(dir, f), 'utf8');
        const parsed = JSON.parse(raw) as {
          project: {
            id: string;
            title: string;
            createdAt?: number;
            updatedAt: number;
            canvas: unknown;
            clips?: unknown[];
          };
          assetManifest?: CloudAssetManifestEntry[];
        };
        const p = parsed.project;
        if (!p || !p.id) continue;
        summaries.push({
          id: p.id,
          title: p.title,
          createdAt: p.createdAt || p.updatedAt || Date.now(),
          updatedAt: p.updatedAt,
          canvas: p.canvas,
          clipCount: Array.isArray(p.clips) ? p.clips.length : 0,
          assetManifestCount: Array.isArray(parsed.assetManifest) ? parsed.assetManifest.length : 0,
        });
      } catch {
        // skip corrupt project record
      }
    }
    summaries.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return summaries;
  };

  const saveProject = async (
    userId: string,
    project: { id: string; tracks: unknown[]; clips: unknown[] },
    assetManifest: CloudAssetManifestEntry[] = []
  ) => {
    const uid = sanitizeId(userId, 'userId');
    const id = sanitizeId(project.id, 'projectId');
    return withLock(`project:${uid}:${id}`, async () => {
      const dir = userProjectsDir(uid);
      await fs.mkdir(dir, { recursive: true });
      const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
      const stamped = { ...project, id, updatedAt: Date.now() };
      await atomicWriteText(filePath, JSON.stringify({ project: stamped, assetManifest }, null, 2));
      return { id, updatedAt: stamped.updatedAt };
    });
  };

  const getProject = async (
    userId: string,
    projectId: string
  ): Promise<{ project: Record<string, unknown>; assetManifest: CloudAssetManifestEntry[] } | null> => {
    try {
      const id = sanitizeId(projectId, 'projectId');
      const dir = userProjectsDir(userId);
      const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        project: Record<string, unknown>;
        assetManifest?: CloudAssetManifestEntry[];
      };
      return {
        project: parsed.project,
        assetManifest: Array.isArray(parsed.assetManifest) ? parsed.assetManifest : [],
      };
    } catch {
      return null;
    }
  };

  const deleteProject = async (userId: string, projectId: string): Promise<boolean> => {
    const uid = sanitizeId(userId, 'userId');
    const id = sanitizeId(projectId, 'projectId');
    return withLock(`project:${uid}:${id}`, async () => {
      const dir = userProjectsDir(uid);
      const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
      try {
        await fs.unlink(filePath);
        return true;
      } catch {
        return false;
      }
    });
  };

  const putAsset = async (
    userId: string,
    rawHash: string,
    bytes: Uint8Array,
    metaInput: { name: string; mimeType: string }
  ): Promise<{ hash: string; sha256: string; size: number; deduplicated: boolean }> => {
    const uid = sanitizeId(userId, 'userId');
    const { normalizedHash, sha256 } = validateAndNormalizeAssetHash(rawHash, bytes);
    const hash = sanitizeId(normalizedHash, 'assetHash');

    return withLock(`asset:${hash}`, async () => {
      await fs.mkdir(assetsDir, { recursive: true });
      const metaPath = assertSubpath(assetsDir, path.join(assetsDir, `${hash}.meta.json`));
      const objectKey = `assets/${hash}.bin`;

      let existingMeta: AssetMetaRecord | null = null;
      try {
        existingMeta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as AssetMetaRecord;
      } catch {
        existingMeta = null;
      }

      const existingObject = existingMeta ? await objectStorage.headObject(objectKey) : null;
      const deduplicated = Boolean(existingMeta && existingObject);
      if (!deduplicated) {
        await objectStorage.putObject(objectKey, bytes, {
          contentType: metaInput.mimeType || 'application/octet-stream',
        });
      }

      const ownerSet = new Set(existingMeta?.ownerUserIds ?? []);
      ownerSet.add(uid);
      const nextMeta: AssetMetaRecord = {
        hash,
        sha256,
        name: existingMeta?.name || metaInput.name || `asset_${hash.slice(0, 8)}`,
        mimeType: existingMeta?.mimeType || metaInput.mimeType || 'application/octet-stream',
        size: bytes.byteLength,
        ownerUserIds: Array.from(ownerSet),
        updatedAt: Date.now(),
      };
      await atomicWriteText(metaPath, JSON.stringify(nextMeta, null, 2));
      return { hash, sha256, size: nextMeta.size, deduplicated };
    });
  };

  const getAsset = async (
    userId: string,
    rawHash: string
  ): Promise<{ bytes: Buffer; meta: AssetMetaRecord } | null> => {
    const uid = sanitizeId(userId, 'userId');
    const hash = sanitizeId(String(rawHash || '').toLowerCase(), 'assetHash');
    const metaPath = assertSubpath(assetsDir, path.join(assetsDir, `${hash}.meta.json`));
    const objectKey = `assets/${hash}.bin`;
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as AssetMetaRecord;
      if (!meta.ownerUserIds.includes(uid)) {
        return null;
      }
      const obj = await objectStorage.getObject(objectKey);
      if (!obj) return null;
      return { bytes: obj.bytes, meta };
    } catch {
      return null;
    }
  };

  const listComments = async (userId: string, projectId: string): Promise<TimelineReviewComment[]> => {
    const id = sanitizeId(projectId, 'projectId');
    const dir = userCommentsDir(userId);
    const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as TimelineReviewComment[]) : [];
    } catch {
      return [];
    }
  };

  const addComment = async (
    userId: string,
    projectId: string,
    input: { authorName: string; time: number; text: string }
  ): Promise<TimelineReviewComment> => {
    const uid = sanitizeId(userId, 'userId');
    const id = sanitizeId(projectId, 'projectId');
    return withLock(`comments:${uid}:${id}`, async () => {
      const existingProject = await getProject(uid, id);
      if (!existingProject) {
        throw new Error('Project not found');
      }
      const dir = userCommentsDir(uid);
      await fs.mkdir(dir, { recursive: true });
      const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
      const list = await listComments(uid, id);
      const comment: TimelineReviewComment = {
        id: `cmt_${crypto.randomBytes(6).toString('hex')}`,
        authorName: String(input.authorName || 'Reviewer').slice(0, 48),
        time: Math.max(0, Number(input.time) || 0),
        text: String(input.text || '').trim().slice(0, 500),
        createdAt: Date.now(),
        resolved: false,
      };
      if (!comment.text) throw new Error('Comment text is required.');
      const next = [...list, comment].sort((a, b) => a.time - b.time);
      await atomicWriteText(filePath, JSON.stringify(next, null, 2));
      return comment;
    });
  };

  const toggleCommentResolved = async (
    userId: string,
    projectId: string,
    commentId: string
  ): Promise<TimelineReviewComment[]> => {
    const uid = sanitizeId(userId, 'userId');
    const id = sanitizeId(projectId, 'projectId');
    return withLock(`comments:${uid}:${id}`, async () => {
      const dir = userCommentsDir(uid);
      const filePath = assertSubpath(dir, path.join(dir, `${id}.json`));
      const list = await listComments(uid, id);
      const next = list.map((c) => (c.id === commentId ? { ...c, resolved: !c.resolved } : c));
      await fs.mkdir(dir, { recursive: true });
      await atomicWriteText(filePath, JSON.stringify(next, null, 2));
      return next;
    });
  };

  const isShareActive = (rec: ShareRecord, now = Date.now()): boolean => {
    if (rec.revokedAt !== null && rec.revokedAt !== undefined) return false;
    if (rec.expiresAt !== null && rec.expiresAt !== undefined && rec.expiresAt <= now) return false;
    return true;
  };

  const createShareLink = async (
    userId: string,
    projectId: string,
    opts: { expiresInHours?: number | null; label?: string } = {}
  ): Promise<ShareRecord> => {
    const uid = sanitizeId(userId, 'userId');
    const pid = sanitizeId(projectId, 'projectId');
    const existing = await getProject(uid, pid);
    if (!existing) throw new Error('Project not found');

    await fs.mkdir(sharesDir, { recursive: true });
    const token = crypto.randomBytes(12).toString('hex');
    const sharePath = assertSubpath(sharesDir, path.join(sharesDir, `${token}.json`));
    const now = Date.now();
    const hours =
      typeof opts.expiresInHours === 'number' && Number.isFinite(opts.expiresInHours) && opts.expiresInHours > 0
        ? Math.min(8760, Math.max(0.001, opts.expiresInHours))
        : null;
    const record: ShareRecord = {
      token,
      ownerUserId: uid,
      projectId: pid,
      createdAt: now,
      expiresAt: hours ? Math.round(now + hours * 3600 * 1000) : null,
      revokedAt: null,
      label: typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim().slice(0, 64) : undefined,
    };
    await atomicWriteText(sharePath, JSON.stringify(record, null, 2));
    return record;
  };

  const listShareLinks = async (userId: string, projectId: string): Promise<ShareLinkSummary[]> => {
    const uid = sanitizeId(userId, 'userId');
    const pid = sanitizeId(projectId, 'projectId');
    await fs.mkdir(sharesDir, { recursive: true });
    const files = await fs.readdir(sharesDir);
    const out: ShareLinkSummary[] = [];
    const now = Date.now();
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(await fs.readFile(path.join(sharesDir, f), 'utf8')) as ShareRecord;
        if (rec.ownerUserId !== uid || rec.projectId !== pid) continue;
        out.push({
          token: rec.token,
          projectId: rec.projectId,
          createdAt: rec.createdAt,
          expiresAt: rec.expiresAt ?? null,
          revokedAt: rec.revokedAt ?? null,
          active: isShareActive(rec, now),
          label: rec.label,
        });
      } catch {
        // skip corrupt share record
      }
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  };

  const revokeShareLink = async (
    userId: string,
    projectId: string,
    rawToken: string
  ): Promise<ShareLinkSummary | null> => {
    const uid = sanitizeId(userId, 'userId');
    const pid = sanitizeId(projectId, 'projectId');
    const token = sanitizeId(rawToken, 'shareToken');
    return withLock(`share:${token}`, async () => {
      const sharePath = assertSubpath(sharesDir, path.join(sharesDir, `${token}.json`));
      try {
        const rec = JSON.parse(await fs.readFile(sharePath, 'utf8')) as ShareRecord;
        if (rec.ownerUserId !== uid || rec.projectId !== pid) {
          return null;
        }
        const updated: ShareRecord = {
          ...rec,
          revokedAt: rec.revokedAt ?? Date.now(),
        };
        await atomicWriteText(sharePath, JSON.stringify(updated, null, 2));
        return {
          token: updated.token,
          projectId: updated.projectId,
          createdAt: updated.createdAt,
          expiresAt: updated.expiresAt ?? null,
          revokedAt: updated.revokedAt,
          active: false,
          label: updated.label,
        };
      } catch {
        return null;
      }
    });
  };

  const getShareReview = async (rawToken: string) => {
    const token = sanitizeId(rawToken, 'shareToken');
    const sharePath = assertSubpath(sharesDir, path.join(sharesDir, `${token}.json`));
    try {
      const rec = JSON.parse(await fs.readFile(sharePath, 'utf8')) as ShareRecord;
      if (!isShareActive(rec)) {
        return null;
      }
      const proj = await getProject(rec.ownerUserId, rec.projectId);
      if (!proj) return null;
      const comments = await listComments(rec.ownerUserId, rec.projectId);
      const p = proj.project as {
        id: string;
        title: string;
        canvas: unknown;
        clips: unknown[];
        markers?: unknown[];
        updatedAt: number;
      };
      return {
        shareToken: token,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt ?? null,
        projectSummary: {
          id: p.id,
          title: p.title,
          canvas: p.canvas,
          clipCount: Array.isArray(p.clips) ? p.clips.length : 0,
          markers: p.markers ?? [],
          updatedAt: p.updatedAt,
        },
        comments,
      };
    } catch {
      return null;
    }
  };

  const addCommentByShareToken = async (
    rawToken: string,
    input: { authorName: string; time: number; text: string }
  ): Promise<TimelineReviewComment> => {
    const token = sanitizeId(rawToken, 'shareToken');
    const sharePath = assertSubpath(sharesDir, path.join(sharesDir, `${token}.json`));
    let rec: ShareRecord;
    try {
      rec = JSON.parse(await fs.readFile(sharePath, 'utf8')) as ShareRecord;
    } catch {
      throw new Error('Share link not found.');
    }
    if (rec.revokedAt) {
      throw new Error('This share link has been revoked.');
    }
    if (rec.expiresAt && rec.expiresAt <= Date.now()) {
      throw new Error('This share link has expired.');
    }
    return addComment(rec.ownerUserId, rec.projectId, input);
  };

  return {
    storageBackend: objectStorage.backendName,
    registerUser,
    loginUser,
    verifyToken,
    listProjects,
    saveProject,
    getProject,
    deleteProject,
    putAsset,
    getAsset,
    listComments,
    addComment,
    toggleCommentResolved,
    createShareLink,
    listShareLinks,
    revokeShareLink,
    getShareReview,
    addCommentByShareToken,
  };
}
