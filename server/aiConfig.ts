import { GoogleGenAI } from '@google/genai';

export const AI_MODELS = {
  assistant: process.env.CLIPFORGE_AI_MODEL_ASSISTANT || 'gemini-4-hydrogen',
  storyboard: process.env.CLIPFORGE_AI_MODEL_STORYBOARD || 'gemini-4-hydrogen',
  multimodal: process.env.CLIPFORGE_AI_MODEL_MULTIMODAL || 'gemini-4-hydrogen',
  transcribe: process.env.CLIPFORGE_AI_MODEL_TRANSCRIBE || 'gemini-3.5-transcribe',
  ttsFast: process.env.CLIPFORGE_AI_MODEL_TTS_FAST || 'gemini-3.8-flash-lite-tts',
  ttsStudio: process.env.CLIPFORGE_AI_MODEL_TTS_STUDIO || 'gemini-3.8-flash-tts',
} as const;

const PAID_ONLY_MODEL_PATTERNS = [
  /^gemini-4-carbon/i,
  /^gemini-4-neon/i,
  /^gemini-4-argon/i,
  /^gemini-.*-image/i,
  /^gemini-omni-/i,
  /^genie-/i,
  /^lyria-/i,
  /^veo-/i,
  /^imagen-/i,
];

export function isFreeTierCompatibleModel(modelName: string): boolean {
  const clean = String(modelName || '').trim();
  if (!clean) return false;
  return !PAID_ONLY_MODEL_PATTERNS.some((re) => re.test(clean));
}

let cachedClient: GoogleGenAI | null = null;
let cachedClientKey = '';
let cachedTtsClient: GoogleGenAI | null = null;
let cachedTtsKey = '';
let overrideClientForTesting: GoogleGenAI | null = null;

export function setAiClientOverrideForTesting(client: GoogleGenAI | null): void {
  overrideClientForTesting = client;
}

export function getApiKey(): string {
  if (overrideClientForTesting) return 'test-override-configured';
  return (process.env.GEMINI_API_KEY || '').trim();
}

export function getGenAIClient(): GoogleGenAI {
  if (overrideClientForTesting) return overrideClientForTesting;
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  if (!cachedClient || cachedClientKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedClientKey = apiKey;
  }
  return cachedClient;
}

export function getTtsClient(): GoogleGenAI {
  if (overrideClientForTesting) return overrideClientForTesting;
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  if (!cachedTtsClient || cachedTtsKey !== apiKey) {
    cachedTtsClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedTtsKey = apiKey;
  }
  return cachedTtsClient;
}

export interface ClassifiedAiError {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
}

export function classifyGeminiError(err: unknown): ClassifiedAiError {
  const rawMessage = err instanceof Error ? err.message : String(err || 'AI request failed');
  const lower = rawMessage.toLowerCase();

  if (!getApiKey() || lower.includes('not configured')) {
    return {
      status: 503,
      code: 'API_KEY_MISSING',
      message: 'GEMINI_API_KEY is not configured in server secrets. Local timeline editing, effects, and video export continue working offline.',
      retryable: false,
    };
  }
  if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      status: 429,
      code: 'QUOTA_EXCEEDED',
      message: 'Free-tier Gemini API quota or rate limit reached. Wait a moment before retrying AI tools — local timeline editing, effects, and export stay 100% available.',
      retryable: true,
    };
  }
  if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('api_key_invalid')) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Gemini API key was rejected or lacks permission. Verify GEMINI_API_KEY in Settings > Secrets, or continue editing locally offline.',
      retryable: false,
    };
  }
  if (lower.includes('404') || lower.includes('not_found') || lower.includes('model')) {
    return {
      status: 502,
      code: 'MODEL_UNAVAILABLE',
      message: `Requested Gemini model unavailable: ${rawMessage}`,
      retryable: false,
    };
  }
  if (lower.includes('400') || lower.includes('invalid_argument')) {
    return {
      status: 400,
      code: 'INVALID_ARGUMENT',
      message: rawMessage,
      retryable: false,
    };
  }
  if (lower.includes('503') || lower.includes('502') || lower.includes('500') || lower.includes('unavailable') || lower.includes('timeout')) {
    return {
      status: 502,
      code: 'UPSTREAM_TRANSIENT',
      message: rawMessage,
      retryable: true,
    };
  }
  return {
    status: 500,
    code: 'AI_ERROR',
    message: rawMessage,
    retryable: false,
  };
}

export async function withGeminiRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const classified = classifyGeminiError(err);
      if (!classified.retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      const backoffMs = 450 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastErr;
}

/**
 * Safely parses JSON returned by an LLM, stripping optional markdown code fences
 * and surfacing null on malformed output without throwing uncaught SyntaxError.
 */
export function safeParseAiJson<T>(rawText: string | undefined | null): T | null {
  if (!rawText || typeof rawText !== 'string') return null;
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Attempt extracting outermost JSON object or array
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(cleaned.slice(firstObj, lastObj + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
