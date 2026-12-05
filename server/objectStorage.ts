import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface StorageProvider {
  readonly backendName: 'local-fs' | 's3';
  putObject(key: string, bytes: Uint8Array, options?: { contentType?: string }): Promise<void>;
  getObject(key: string): Promise<{ bytes: Buffer; contentType?: string } | null>;
  headObject(key: string): Promise<{ size: number; contentType?: string } | null>;
  deleteObject(key: string): Promise<boolean>;
}

export type ObjectStorageAdapter = StorageProvider;

export interface S3StorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  prefix?: string;
}

const S3_PLACEHOLDER_PATTERNS = [
  /^your[-_]/i,
  /^my[-_]/i,
  /^changeme$/i,
  /^placeholder$/i,
  /^example/i,
  /^<.*>$/,
];

function isPlaceholderCredential(value: string): boolean {
  return S3_PLACEHOLDER_PATTERNS.some((re) => re.test(value.trim()));
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeObjectKey(rawKey: string): string {
  const cleaned = String(rawKey || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const segments = cleaned.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error('Invalid object storage key');
  }
  return segments.join('/');
}

async function atomicWriteBytes(targetPath: string, data: Uint8Array): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export class LocalStorageProvider implements StorageProvider {
  public readonly backendName = 'local-fs' as const;
  private readonly resolvedBase: string;

  constructor(baseDir: string) {
    this.resolvedBase = path.resolve(baseDir);
  }

  private resolveKeyPath(rawKey: string): string {
    const key = normalizeObjectKey(rawKey);
    const full = path.resolve(this.resolvedBase, key);
    if (!full.startsWith(this.resolvedBase + path.sep)) {
      throw new Error('Invalid storage path');
    }
    return full;
  }

  async putObject(key: string, bytes: Uint8Array): Promise<void> {
    const target = this.resolveKeyPath(key);
    await atomicWriteBytes(target, bytes);
  }

  async getObject(key: string): Promise<{ bytes: Buffer; contentType?: string } | null> {
    try {
      const target = this.resolveKeyPath(key);
      const bytes = await fs.readFile(target);
      return { bytes };
    } catch {
      return null;
    }
  }

  async headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
    try {
      const target = this.resolveKeyPath(key);
      const st = await fs.stat(target);
      return { size: st.size };
    } catch {
      return null;
    }
  }

  async deleteObject(key: string): Promise<boolean> {
    try {
      const target = this.resolveKeyPath(key);
      await fs.unlink(target);
      return true;
    } catch {
      return false;
    }
  }
}

export function createLocalFileObjectStorage(baseDir: string): StorageProvider {
  return new LocalStorageProvider(baseDir);
}

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986Path(pathStr: string): string {
  return pathStr
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

export class S3StorageProvider implements StorageProvider {
  public readonly backendName = 's3' as const;
  private readonly region: string;
  private readonly bucket: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly endpoint: string;
  private readonly forcePathStyle: boolean;
  private readonly prefix: string;

  constructor(config: S3StorageConfig) {
    this.region = (config.region || 'us-east-1').trim() || 'us-east-1';
    this.bucket = config.bucket.trim();
    if (!this.bucket) throw new Error('S3_BUCKET is required for S3-compatible storage');
    this.accessKeyId = config.accessKeyId.trim();
    this.secretAccessKey = config.secretAccessKey.trim();
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new Error('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required for S3-compatible storage');
    }

    const rawEndpoint = (config.endpoint || `https://s3.${this.region}.amazonaws.com`).trim().replace(/\/+$/, '');
    if (!isValidHttpUrl(rawEndpoint)) {
      throw new Error('S3_ENDPOINT must be a valid http:// or https:// URL');
    }
    this.endpoint = rawEndpoint;
    this.forcePathStyle = config.forcePathStyle ?? true;
    this.prefix = config.prefix ? normalizeObjectKey(config.prefix) : '';
  }

  private buildUrlAndKey(rawKey: string): { url: URL; objectPath: string } {
    const cleanKey = normalizeObjectKey(rawKey);
    const fullKey = this.prefix ? `${this.prefix}/${cleanKey}` : cleanKey;
    const baseUrl = new URL(this.endpoint);

    if (this.forcePathStyle) {
      const basePath = baseUrl.pathname.replace(/\/+$/, '');
      const joinedPath = `${basePath}/${this.bucket}/${fullKey}`;
      baseUrl.pathname = encodeRfc3986Path(joinedPath);
      return { url: baseUrl, objectPath: fullKey };
    }

    baseUrl.hostname = `${this.bucket}.${baseUrl.hostname}`;
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    baseUrl.pathname = encodeRfc3986Path(`${basePath}/${fullKey}`);
    return { url: baseUrl, objectPath: fullKey };
  }

  private signRequest(
    method: 'PUT' | 'GET' | 'HEAD' | 'DELETE',
    url: URL,
    payloadHash: string,
    extraHeaders: Record<string, string> = {},
    now = new Date()
  ): Record<string, string> {
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const host = url.host;

    const headersToSign: Record<string, string> = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headersToSign[k.toLowerCase()] = v.trim();
    }

    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedHeaderNames.map((k) => `${k}:${headersToSign[k]}\n`).join('');
    const signedHeaders = sortedHeaderNames.join(';');

    const canonicalQuery = Array.from(url.searchParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');

    const canonicalRequest = [
      method,
      url.pathname || '/',
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const finalHeaders: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      finalHeaders[k] = v;
    }
    return finalHeaders;
  }

  async putObject(key: string, bytes: Uint8Array, options?: { contentType?: string }): Promise<void> {
    const { url } = this.buildUrlAndKey(key);
    const payloadHash = sha256Hex(bytes);
    const contentType = options?.contentType || 'application/octet-stream';
    const headers = this.signRequest('PUT', url, payloadHash, { 'Content-Type': contentType });
    const res = await fetch(url.toString(), {
      method: 'PUT',
      headers,
      body: Buffer.from(bytes),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`S3 putObject failed (${res.status}): ${msg.slice(0, 200)}`);
    }
  }

  async getObject(key: string): Promise<{ bytes: Buffer; contentType?: string } | null> {
    const { url } = this.buildUrlAndKey(key);
    const payloadHash = sha256Hex('');
    const headers = this.signRequest('GET', url, payloadHash);
    const res = await fetch(url.toString(), { method: 'GET', headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 getObject failed (${res.status})`);
    }
    const arr = new Uint8Array(await res.arrayBuffer());
    return {
      bytes: Buffer.from(arr),
      contentType: res.headers.get('content-type') || undefined,
    };
  }

  async headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
    const { url } = this.buildUrlAndKey(key);
    const payloadHash = sha256Hex('');
    const headers = this.signRequest('HEAD', url, payloadHash);
    const res = await fetch(url.toString(), { method: 'HEAD', headers });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 headObject failed (${res.status})`);
    }
    return {
      size: Number(res.headers.get('content-length')) || 0,
      contentType: res.headers.get('content-type') || undefined,
    };
  }

  async deleteObject(key: string): Promise<boolean> {
    const { url } = this.buildUrlAndKey(key);
    const payloadHash = sha256Hex('');
    const headers = this.signRequest('DELETE', url, payloadHash);
    const res = await fetch(url.toString(), { method: 'DELETE', headers });
    if (res.status === 404) return false;
    if (!res.ok && res.status !== 204) {
      throw new Error(`S3 deleteObject failed (${res.status})`);
    }
    return true;
  }
}

export function createS3CompatibleObjectStorage(config: S3StorageConfig): StorageProvider {
  return new S3StorageProvider(config);
}

export function hasValidS3EnvConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const bucket = (env.S3_BUCKET || '').trim();
  const accessKeyId = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  const endpoint = (env.S3_ENDPOINT || '').trim();

  if (!bucket || !accessKeyId || !secretAccessKey) return false;
  if (isPlaceholderCredential(bucket) || isPlaceholderCredential(accessKeyId) || isPlaceholderCredential(secretAccessKey)) {
    return false;
  }
  if (endpoint && !isValidHttpUrl(endpoint)) return false;
  return true;
}

export function createObjectStorageFromEnv(
  localBaseDir: string,
  env: NodeJS.ProcessEnv = process.env
): StorageProvider {
  if (hasValidS3EnvConfig(env)) {
    try {
      return new S3StorageProvider({
        endpoint: (env.S3_ENDPOINT || '').trim() || undefined,
        region: (env.S3_REGION || 'us-east-1').trim(),
        bucket: (env.S3_BUCKET || '').trim(),
        accessKeyId: (env.S3_ACCESS_KEY_ID || '').trim(),
        secretAccessKey: (env.S3_SECRET_ACCESS_KEY || '').trim(),
        forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
        prefix: (env.S3_PREFIX || 'clipforge').trim(),
      });
    } catch {
      // Automatically fall back to LocalStorageProvider when S3 config cannot initialize
    }
  }

  return new LocalStorageProvider(localBaseDir);
}
