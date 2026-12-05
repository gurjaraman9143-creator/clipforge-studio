import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { ThinkingLevel, Type } from '@google/genai';
import {
  AI_MODELS,
  classifyGeminiError,
  getApiKey,
  getGenAIClient,
  getTtsClient,
  safeParseAiJson,
  withGeminiRetry,
} from './server/aiConfig.ts';
import {
  createCloudStore,
  type CloudAssetManifestEntry,
  type CloudStoreOptions,
  type CloudUserPublic,
} from './server/cloudStore.ts';
import { createRateLimiter } from './server/rateLimiter.ts';
import {
  base64ToUint8Array,
  normalizeTtsAudioPayload,
  uint8ArrayToBase64,
} from './src/utils/wavUtils.ts';

function resolveCliFlag(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag && args[i + 1] && !args[i + 1].startsWith('-')) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function resolvePort(): number {
  const cliPort = Number(resolveCliFlag('--port'));
  if (Number.isFinite(cliPort) && cliPort > 0) return cliPort;
  const npmPort = Number(process.env.npm_config_port);
  if (Number.isFinite(npmPort) && npmPort > 0) return npmPort;
  const envPort = Number(process.env.PORT);
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return 3000;
}

function resolveHost(): string {
  return resolveCliFlag('--host') || process.env.HOST || '0.0.0.0';
}

const PORT = resolvePort();
const HOST = resolveHost();
const IS_PROD = process.env.NODE_ENV === 'production';
const ALLOWED_TTS_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);

interface AuthedRequest extends Request {
  cloudUser?: CloudUserPublic;
}

export interface CreateClipForgeAppOptions {
  cloudBaseDir?: string;
  cloudStoreOptions?: CloudStoreOptions;
  authRateLimitMax?: number;
  aiRateLimitMax?: number;
  shareCommentRateLimitMax?: number;
  rateLimitWindowMs?: number;
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}

const COMMAND_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    action: {
      type: Type.STRING,
      description:
        'One of: add_text_clip, add_shape_clip, add_asset_clip, split_clip, trim_clip, delete_clip, update_clip_transform, set_clip_keyframes, update_clip_color, update_clip_transition, update_clip_audio, set_aspect_ratio, add_marker',
    },
    startTime: { type: Type.NUMBER },
    duration: { type: Type.NUMBER },
    text: { type: Type.STRING },
    style: { type: Type.STRING },
    color: { type: Type.STRING },
    fontSize: { type: Type.NUMBER },
    animation: { type: Type.STRING },
    kind: { type: Type.STRING },
    fillColor: { type: Type.STRING },
    assetId: { type: Type.STRING },
    trimStart: { type: Type.NUMBER },
    trackType: { type: Type.STRING },
    clipId: { type: Type.STRING },
    splitTime: { type: Type.NUMBER },
    ripple: { type: Type.BOOLEAN },
    x: { type: Type.NUMBER },
    y: { type: Type.NUMBER },
    scale: { type: Type.NUMBER },
    rotation: { type: Type.NUMBER },
    replaceExisting: { type: Type.BOOLEAN },
    keyframes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          time: { type: Type.NUMBER },
          property: { type: Type.STRING },
          value: { type: Type.NUMBER },
          easing: { type: Type.STRING },
        },
        required: ['time', 'property', 'value'],
      },
    },
    brightness: { type: Type.NUMBER },
    contrast: { type: Type.NUMBER },
    saturation: { type: Type.NUMBER },
    exposure: { type: Type.NUMBER },
    temperature: { type: Type.NUMBER },
    vignette: { type: Type.NUMBER },
    lutPreset: { type: Type.STRING },
    inType: { type: Type.STRING },
    inDuration: { type: Type.NUMBER },
    outType: { type: Type.STRING },
    outDuration: { type: Type.NUMBER },
    volume: { type: Type.NUMBER },
    muted: { type: Type.BOOLEAN },
    fadeIn: { type: Type.NUMBER },
    fadeOut: { type: Type.NUMBER },
    duckingEnabled: { type: Type.BOOLEAN },
    preset: { type: Type.STRING },
    time: { type: Type.NUMBER },
    label: { type: Type.STRING },
  },
  required: ['action'],
};

export function createClipForgeApp(options: CreateClipForgeAppOptions = {}) {
  const cloudStore = createCloudStore(options.cloudBaseDir, options.cloudStoreOptions);
  const windowMs = options.rateLimitWindowMs ?? 60_000;
  const authLimiter = createRateLimiter({
    windowMs,
    maxRequests: options.authRateLimitMax ?? 12,
    label: 'authentication requests',
    keyPrefix: 'auth',
  });
  const aiLimiter = createRateLimiter({
    windowMs,
    maxRequests: options.aiRateLimitMax ?? 20,
    label: 'AI requests',
    keyPrefix: 'ai',
  });
  const shareCommentLimiter = createRateLimiter({
    windowMs,
    maxRequests: options.shareCommentRateLimitMax ?? 15,
    label: 'review comments',
    keyPrefix: 'share-comment',
  });

  function requireCloudAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
    const token = extractBearerToken(req);
    const user = cloudStore.verifyToken(token);
    if (!user) {
      res.status(401).json({ error: 'Authentication required. Sign in to access Cloud Sync.' });
      return;
    }
    req.cloudUser = user;
    next();
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '28mb' }));

  // Apply sliding-window rate limiting to AI generation/analysis routes (excluding health status)
  app.use('/api/ai/assistant', aiLimiter.middleware());
  app.use('/api/ai/script-to-video', aiLimiter.middleware());
  app.use('/api/ai/auto-edit', aiLimiter.middleware());
  app.use('/api/ai/transcribe', aiLimiter.middleware());
  app.use('/api/ai/auto-reframe', aiLimiter.middleware());
  app.use('/api/ai/object-detect', aiLimiter.middleware());
  app.use('/api/ai/tts', aiLimiter.middleware());

  // AI Health & Capability Status (never exposes key material)
  app.get('/api/ai/status', (_req: Request, res: Response) => {
    const configured = Boolean(getApiKey());
    res.json({
      configured,
      freeTierCompatible: true,
      storageBackend: cloudStore.storageBackend,
      models: {
        assistant: AI_MODELS.assistant,
        transcribe: AI_MODELS.transcribe,
        tts: AI_MODELS.ttsFast,
        ttsStudio: AI_MODELS.ttsStudio,
      },
    });
  });

  // 1. Conversational Video Copilot / Assistant
  app.post('/api/ai/assistant', async (req: Request, res: Response) => {
    try {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      const projectContext = req.body?.projectContext ?? {};
      const history = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];

      if (!prompt) {
        res.status(400).json({ error: 'Prompt is required.' });
        return;
      }

      const ai = getGenAIClient();
      const systemPrompt = [
        'You are ClipForge Studio Copilot, a senior non-linear video editing assistant.',
        'Analyze the user request and the current project context JSON (clips, tracks, assets, canvas, currentTime, selectedClipId, markers).',
        'Propose helpful editing advice AND concrete structured timeline commands using exact clipId/assetId values from projectContext when targeting existing items.',
        'Available lutPreset values: none, cinematic-teal-orange, kodak-warm, noir-bw, bleach-bypass, vibrant-pop.',
        'Available transition types: none, fade, cross-dissolve, slide-left, slide-up, zoom, whip-pan, flash-cut, spin-in, wipe-left, wipe-up, dissolve-blur.',
        'Available text animation presets: none, typewriter, slide-reveal, kinetic-pop, glitch-in, logo-spin.',
        'Available keyframe properties for set_clip_keyframes: x, y, scale, rotation, opacity, volume, blur, vignette.',
        'Available shape kinds: rectangle, rounded-rect, circle, triangle, star, arrow, badge-play, badge-pin, badge-check.',
      ].join(' ');

      const conversationText = history
        .map((m: { role?: string; text?: string }) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.text || '')}`)
        .join('\n');

      const fullPrompt = `${systemPrompt}\n\nProject Context:\n${JSON.stringify(projectContext)}\n\n${
        conversationText ? `Recent History:\n${conversationText}\n\n` : ''
      }User Request: ${prompt}`;

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.assistant,
          contents: fullPrompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                reply: { type: Type.STRING },
                planSummary: { type: Type.STRING },
                commands: {
                  type: Type.ARRAY,
                  items: COMMAND_SCHEMA,
                },
              },
              required: ['reply', 'planSummary', 'commands'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{
        reply?: string;
        planSummary?: string;
        commands?: unknown[];
      }>(response.text);

      if (!parsed) {
        res.status(502).json({ error: 'AI returned a malformed response. Please retry your request.' });
        return;
      }

      res.json({
        reply: typeof parsed.reply === 'string' && parsed.reply ? parsed.reply : 'Editing plan ready.',
        planSummary: typeof parsed.planSummary === 'string' ? parsed.planSummary : '',
        commands: Array.isArray(parsed.commands) ? parsed.commands : [],
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 2. Script-to-Video Generator
  app.post('/api/ai/script-to-video', async (req: Request, res: Response) => {
    try {
      const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
      const tone = typeof req.body?.tone === 'string' ? req.body.tone : 'cinematic';
      const targetDuration = Number(req.body?.targetDuration) || 20;
      const language = typeof req.body?.language === 'string' ? req.body.language : 'English';
      const availableAssets = Array.isArray(req.body?.assets) ? req.body.assets : [];

      if (!topic) {
        res.status(400).json({ error: 'Topic or prompt is required.' });
        return;
      }

      const ai = getGenAIClient();
      const prompt = [
        `Create a structured multi-scene video script & storyboard in ${language} with a ${tone} tone totaling ~${targetDuration} seconds.`,
        `Topic: ${topic}`,
        `Available media assets in project (use add_asset_clip ONLY if an asset matches well, and always build rich title/subtitle/shape/marker commands): ${JSON.stringify(
          availableAssets
        )}`,
        'Return scenes with title, narration, visualPrompt, duration (seconds), transition, and textOverlay, plus ready-to-apply ClipForge timeline commands (add_text_clip, add_marker, and optional add_shape_clip / add_asset_clip) sequenced cleanly without overlapping timestamps.',
      ].join('\n');

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.storyboard,
          contents: prompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                musicMood: { type: Type.STRING },
                fullNarration: { type: Type.STRING },
                scenes: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      narration: { type: Type.STRING },
                      visualPrompt: { type: Type.STRING },
                      duration: { type: Type.NUMBER },
                      transition: { type: Type.STRING },
                      textOverlay: { type: Type.STRING },
                    },
                    required: ['title', 'narration', 'visualPrompt', 'duration', 'textOverlay'],
                  },
                },
                commands: {
                  type: Type.ARRAY,
                  items: COMMAND_SCHEMA,
                },
              },
              required: ['title', 'musicMood', 'fullNarration', 'scenes', 'commands'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{
        title?: string;
        musicMood?: string;
        fullNarration?: string;
        scenes?: unknown[];
        commands?: unknown[];
      }>(response.text);

      if (!parsed) {
        res.status(502).json({ error: 'Storyboard model returned malformed JSON. Please retry.' });
        return;
      }

      res.json({
        title: parsed.title || 'AI Video Storyboard',
        musicMood: parsed.musicMood || tone,
        fullNarration: parsed.fullNarration || '',
        scenes: Array.isArray(parsed.scenes) ? parsed.scenes : [],
        commands: Array.isArray(parsed.commands) ? parsed.commands : [],
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 3. Multimodal AI Auto-Editing (analyzes sampled timeline frames + clip metadata)
  app.post('/api/ai/auto-edit', async (req: Request, res: Response) => {
    try {
      const goal =
        typeof req.body?.goal === 'string' && req.body.goal.trim()
          ? req.body.goal.trim()
          : 'Tighten pacing, enhance color grade, add markers & title overlays';
      const projectContext = req.body?.projectContext ?? {};
      const frames = Array.isArray(req.body?.frames) ? req.body.frames.slice(0, 8) : [];

      const ai = getGenAIClient();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
        {
          text: [
            'You are a professional video editor analyzing sampled frames and timeline metadata.',
            `Editing Goal: ${goal}`,
            `Project Timeline Context: ${JSON.stringify(projectContext)}`,
            'Inspect the attached frames in chronological order. Identify key highlights, pacing/pause improvements, color grading upgrades, transitions, and chapter markers.',
            'Output concrete valid timeline commands targeting existing clipIds in projectContext.',
          ].join('\n'),
        },
      ];

      for (const f of frames) {
        if (f && typeof f.jpegBase64 === 'string' && f.jpegBase64.length > 20) {
          parts.push({ text: `Sampled frame at ${Number(f.time || 0).toFixed(2)}s:` });
          parts.push({
            inlineData: {
              mimeType: 'image/jpeg',
              data: f.jpegBase64,
            },
          });
        }
      }

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.multimodal,
          contents: [{ role: 'user', parts }],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                analysis: { type: Type.STRING },
                highlights: { type: Type.ARRAY, items: { type: Type.STRING } },
                pauseSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
                commands: { type: Type.ARRAY, items: COMMAND_SCHEMA },
              },
              required: ['analysis', 'highlights', 'pauseSuggestions', 'commands'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{
        analysis?: string;
        highlights?: string[];
        pauseSuggestions?: string[];
        commands?: unknown[];
      }>(response.text);

      if (!parsed) {
        res.status(502).json({ error: 'Auto-edit analysis returned malformed JSON. Please retry.' });
        return;
      }

      res.json({
        analysis: parsed.analysis || '',
        highlights: Array.isArray(parsed.highlights) ? parsed.highlights : [],
        pauseSuggestions: Array.isArray(parsed.pauseSuggestions) ? parsed.pauseSuggestions : [],
        commands: Array.isArray(parsed.commands) ? parsed.commands : [],
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 4. AI Subtitles & Speech Transcription (Hindi, English, Hinglish)
  app.post('/api/ai/transcribe', async (req: Request, res: Response) => {
    try {
      const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64 : '';
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/wav';
      const language = typeof req.body?.language === 'string' ? req.body.language : 'auto';

      if (!audioBase64 || audioBase64.length < 32) {
        res.status(400).json({ error: 'Valid audio payload is required for transcription.' });
        return;
      }

      const ai = getGenAIClient();
      const langInstruction =
        language === 'hi'
          ? 'Transcribe spoken Hindi accurately in Devanagari script with natural phrase timestamps and per-word timestamps.'
          : language === 'hinglish'
          ? 'Transcribe spoken Hindi/English mix in clean readable Latin-script Hinglish with natural phrase timestamps and per-word timestamps.'
          : language === 'en'
          ? 'Transcribe spoken English accurately with natural subtitle cue timestamps and per-word timestamps.'
          : 'Auto-detect spoken language (Hindi, English, or Hinglish) and transcribe with accurate subtitle cue timestamps and per-word timestamps.';

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.transcribe,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `${langInstruction} Return timestamped subtitle cues (startTime and endTime in seconds) along with optional words array ({ word, startTime, endTime }). If the audio is silent or music-only, return an empty cues array.`,
                },
                {
                  inlineData: {
                    mimeType,
                    data: audioBase64,
                  },
                },
              ],
            },
          ],
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedLanguage: { type: Type.STRING },
                cues: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      startTime: { type: Type.NUMBER },
                      endTime: { type: Type.NUMBER },
                      text: { type: Type.STRING },
                      language: { type: Type.STRING },
                      words: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            word: { type: Type.STRING },
                            startTime: { type: Type.NUMBER },
                            endTime: { type: Type.NUMBER },
                          },
                          required: ['word', 'startTime', 'endTime'],
                        },
                      },
                    },
                    required: ['startTime', 'endTime', 'text'],
                  },
                },
              },
              required: ['detectedLanguage', 'cues'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{ detectedLanguage?: string; cues?: unknown[] }>(response.text);
      if (!parsed) {
        res.status(502).json({ error: 'Transcription model returned malformed JSON. Please retry.' });
        return;
      }

      res.json({
        detectedLanguage: parsed.detectedLanguage || language,
        cues: Array.isArray(parsed.cues) ? parsed.cues : [],
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 4b. AI Auto Reframe (Subject Saliency across frames -> focal coordinates for 9:16 / 1:1 / 4:5)
  app.post('/api/ai/auto-reframe', async (req: Request, res: Response) => {
    try {
      const targetAspect = typeof req.body?.targetAspect === 'string' ? req.body.targetAspect : '9:16';
      const frames = Array.isArray(req.body?.frames) ? req.body.frames.slice(0, 10) : [];
      if (frames.length === 0) {
        res.status(400).json({ error: 'At least one sampled timeline frame is required for Auto Reframe.' });
        return;
      }

      const ai = getGenAIClient();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
        {
          text: [
            `Analyze these chronological video frames to reframe for ${targetAspect} aspect ratio.`,
            'For each frame timestamp, return normalized subject center coordinates (normX: 0..1 left-to-right, normY: 0..1 top-to-bottom) focusing on the main speaker, face, or primary subject of action, plus recommended zoomScale (1.0..1.35).',
          ].join(' '),
        },
      ];

      for (const f of frames) {
        if (f && typeof f.jpegBase64 === 'string' && f.jpegBase64.length > 20) {
          parts.push({ text: `Frame at time ${Number(f.time || 0).toFixed(2)}s:` });
          parts.push({ inlineData: { mimeType: 'image/jpeg', data: f.jpegBase64 } });
        }
      }

      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.multimodal,
          contents: [{ role: 'user', parts }],
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                subjectSummary: { type: Type.STRING },
                focalPoints: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      time: { type: Type.NUMBER },
                      normX: { type: Type.NUMBER },
                      normY: { type: Type.NUMBER },
                      zoomScale: { type: Type.NUMBER },
                    },
                    required: ['time', 'normX', 'normY', 'zoomScale'],
                  },
                },
              },
              required: ['subjectSummary', 'focalPoints'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{
        subjectSummary?: string;
        focalPoints?: Array<{ time: number; normX: number; normY: number; zoomScale: number }>;
      }>(response.text);
      if (!parsed) {
        res.status(502).json({ error: 'Auto Reframe returned malformed JSON. Please retry.' });
        return;
      }

      res.json({
        subjectSummary: parsed.subjectSummary || 'Primary subject centered',
        focalPoints: Array.isArray(parsed.focalPoints) ? parsed.focalPoints : [],
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 4c. AI Object Detection -> returns normalized bounding ROI to seed Local 2D Motion Tracker
  app.post('/api/ai/object-detect', async (req: Request, res: Response) => {
    try {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      const frame = req.body?.frame as { time?: number; jpegBase64?: string } | undefined;
      if (!prompt || !frame?.jpegBase64 || frame.jpegBase64.length < 20) {
        res.status(400).json({ error: 'Both a target object prompt and a valid video frame are required.' });
        return;
      }

      const ai = getGenAIClient();
      const response = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: AI_MODELS.multimodal,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `Locate the visual object described as "${prompt}" in this video frame. Return found (boolean), label (string), normalized bounding center cx (0..1), cy (0..1), normalized width (0.04..0.8), height (0.04..0.8), and confidenceNote.`,
                },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: frame.jpegBase64,
                  },
                },
              ],
            },
          ],
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                found: { type: Type.BOOLEAN },
                label: { type: Type.STRING },
                cx: { type: Type.NUMBER },
                cy: { type: Type.NUMBER },
                width: { type: Type.NUMBER },
                height: { type: Type.NUMBER },
                confidenceNote: { type: Type.STRING },
              },
              required: ['found', 'label', 'cx', 'cy', 'width', 'height'],
            },
          },
        })
      );

      const parsed = safeParseAiJson<{
        found?: boolean;
        label?: string;
        cx?: number;
        cy?: number;
        width?: number;
        height?: number;
        confidenceNote?: string;
      }>(response.text);
      if (!parsed) {
        res.status(502).json({ error: 'Object detection returned malformed JSON. Please retry.' });
        return;
      }

      res.json({
        found: Boolean(parsed.found),
        label: parsed.label || prompt,
        cx: Number(parsed.cx ?? 0.5),
        cy: Number(parsed.cy ?? 0.5),
        width: Number(parsed.width ?? 0.16),
        height: Number(parsed.height ?? 0.16),
        confidenceNote: parsed.confidenceNote || '',
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 5. AI Voice Studio (Gemini TTS -> validated WAV or native MIME type)
  app.post('/api/ai/tts', async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const rawVoice = typeof req.body?.voiceName === 'string' ? req.body.voiceName : 'Kore';
      const voiceName = ALLOWED_TTS_VOICES.has(rawVoice) ? rawVoice : 'Kore';
      const stylePrompt = typeof req.body?.stylePrompt === 'string' ? req.body.stylePrompt.trim() : '';
      const qualityModel = req.body?.quality === 'studio' ? AI_MODELS.ttsStudio : AI_MODELS.ttsFast;

      if (!text) {
        res.status(400).json({ error: 'Script text is required for voice synthesis.' });
        return;
      }

      const ttsAi = getTtsClient();
      const userPart = stylePrompt
        ? { text, speechMetadata: { style: stylePrompt } }
        : { text };

      const response = await withGeminiRetry(() =>
        ttsAi.models.generateContent({
          model: qualityModel,
          contents: [{ role: 'user', parts: [userPart] }],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        })
      );

      const audioPart = response.candidates?.[0]?.content?.parts?.find(
        (p) => Boolean(p?.inlineData?.data)
      );
      const rawBase64 = audioPart?.inlineData?.data;
      const rawMimeType = audioPart?.inlineData?.mimeType || 'audio/wav';

      if (!rawBase64) {
        res.status(502).json({ error: 'TTS model returned no audio data.' });
        return;
      }

      const rawBytes = base64ToUint8Array(rawBase64);
      const normalized = normalizeTtsAudioPayload(rawBytes, rawMimeType);

      res.json({
        audioBase64: uint8ArrayToBase64(normalized.bytes),
        mimeType: normalized.mimeType,
        extension: normalized.extension,
        wasWrappedPcm: normalized.wasWrappedPcm,
        voiceName,
        model: qualityModel,
      });
    } catch (err) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  // 6. Optional Cloud Auth, Per-User Project Storage, Deduplicated Asset Store & Review Sharing
  app.post('/api/auth/register', authLimiter.middleware(), async (req: Request, res: Response) => {
    try {
      const result = await cloudStore.registerUser({
        email: String(req.body?.email || ''),
        password: String(req.body?.password || ''),
        name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Registration failed' });
    }
  });

  app.post('/api/auth/login', authLimiter.middleware(), async (req: Request, res: Response) => {
    try {
      const result = await cloudStore.loginUser({
        email: String(req.body?.email || ''),
        password: String(req.body?.password || ''),
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      const status = msg.toLowerCase().includes('locked') ? 429 : 401;
      res.status(status).json({ error: msg });
    }
  });

  app.get('/api/auth/me', requireCloudAuth, (req: AuthedRequest, res: Response) => {
    res.json({ user: req.cloudUser });
  });

  app.get('/api/cloud/projects', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const projects = await cloudStore.listProjects(req.cloudUser!.id);
      res.json({ projects, storageMode: 'authenticated-cloud-store' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list cloud projects' });
    }
  });

  app.get('/api/cloud/projects/:id', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const data = await cloudStore.getProject(req.cloudUser!.id, String(req.params.id));
      if (!data) {
        res.status(404).json({ error: 'Cloud project not found for this account.' });
        return;
      }
      res.json(data);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid project ID' });
    }
  });

  app.post('/api/cloud/projects', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const project = req.body?.project;
      const assetManifest = Array.isArray(req.body?.assetManifest)
        ? (req.body.assetManifest as CloudAssetManifestEntry[])
        : [];
      if (
        !project ||
        typeof project !== 'object' ||
        typeof project.id !== 'string' ||
        !Array.isArray(project.tracks) ||
        !Array.isArray(project.clips)
      ) {
        res.status(400).json({ error: 'Request body must contain { project } with valid id, tracks, and clips.' });
        return;
      }
      const saved = await cloudStore.saveProject(req.cloudUser!.id, project, assetManifest);
      res.json({ ok: true, id: saved.id, updatedAt: saved.updatedAt });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save cloud project' });
    }
  });

  app.delete('/api/cloud/projects/:id', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const deleted = await cloudStore.deleteProject(req.cloudUser!.id, String(req.params.id));
      if (!deleted) {
        res.status(404).json({ error: 'Cloud project not found for this account.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid ID' });
    }
  });

  // Media Asset Object Store (deduplicated by hash, per-user authorized)
  app.put(
    '/api/cloud/assets/:hash',
    requireCloudAuth,
    express.raw({ type: 'application/octet-stream', limit: '45mb' }),
    async (req: AuthedRequest, res: Response) => {
      try {
        const hash = String(req.params.hash || '');
        let bytes: Uint8Array | null = null;
        let name = String(req.headers['x-asset-name'] || 'media.bin');
        let mimeType = String(req.headers['x-asset-mime'] || 'application/octet-stream');

        if (Buffer.isBuffer(req.body)) {
          bytes = new Uint8Array(req.body);
        } else if (req.body && typeof req.body === 'object' && typeof req.body.base64 === 'string') {
          bytes = base64ToUint8Array(req.body.base64);
          if (typeof req.body.name === 'string') name = req.body.name;
          if (typeof req.body.mimeType === 'string') mimeType = req.body.mimeType;
        }

        if (!bytes || bytes.byteLength === 0) {
          res.status(400).json({ error: 'Binary asset payload or base64 body is required.' });
          return;
        }

        const stored = await cloudStore.putAsset(req.cloudUser!.id, hash, bytes, { name, mimeType });
        res.json({ ok: true, ...stored });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Asset upload failed' });
      }
    }
  );

  app.get('/api/cloud/assets/:hash', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const asset = await cloudStore.getAsset(req.cloudUser!.id, String(req.params.hash));
      if (!asset) {
        res.status(404).json({ error: 'Cloud asset not found or access denied.' });
        return;
      }
      res.setHeader('Content-Type', asset.meta.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(asset.bytes.byteLength));
      res.setHeader('X-Asset-Name', encodeURIComponent(asset.meta.name));
      res.send(asset.bytes);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Asset fetch failed' });
    }
  });

  // Timeline Review Comments & Share Links
  app.get('/api/cloud/projects/:id/comments', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const comments = await cloudStore.listComments(req.cloudUser!.id, String(req.params.id));
      res.json({ comments });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to load comments' });
    }
  });

  app.post('/api/cloud/projects/:id/comments', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const comment = await cloudStore.addComment(req.cloudUser!.id, String(req.params.id), {
        authorName: req.cloudUser!.name,
        time: Number(req.body?.time) || 0,
        text: String(req.body?.text || ''),
      });
      res.status(201).json({ comment });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add comment' });
    }
  });

  app.patch(
    '/api/cloud/projects/:id/comments/:commentId',
    requireCloudAuth,
    async (req: AuthedRequest, res: Response) => {
      try {
        const comments = await cloudStore.toggleCommentResolved(
          req.cloudUser!.id,
          String(req.params.id),
          String(req.params.commentId)
        );
        res.json({ comments });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update comment' });
      }
    }
  );

  app.get('/api/cloud/projects/:id/shares', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const shares = await cloudStore.listShareLinks(req.cloudUser!.id, String(req.params.id));
      res.json({
        shares: shares.map((s) => ({
          ...s,
          sharePath: `/api/cloud/share/${s.token}`,
        })),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list share links' });
    }
  });

  app.post('/api/cloud/projects/:id/share', requireCloudAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const rawHours = req.body?.expiresInHours;
      const expiresInHours =
        typeof rawHours === 'number' && Number.isFinite(rawHours) && rawHours > 0 ? rawHours : null;
      const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
      const share = await cloudStore.createShareLink(req.cloudUser!.id, String(req.params.id), {
        expiresInHours,
        label,
      });
      res.status(201).json({
        shareToken: share.token,
        sharePath: `/api/cloud/share/${share.token}`,
        createdAt: share.createdAt,
        expiresAt: share.expiresAt,
        revokedAt: share.revokedAt,
        active: true,
        label: share.label,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create share link' });
    }
  });

  const handleRevokeShare = async (req: AuthedRequest, res: Response) => {
    try {
      const updated = await cloudStore.revokeShareLink(
        req.cloudUser!.id,
        String(req.params.id),
        String(req.params.token)
      );
      if (!updated) {
        res.status(404).json({ error: 'Share link not found for this project.' });
        return;
      }
      res.json({ ok: true, share: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to revoke share link' });
    }
  };

  app.delete('/api/cloud/projects/:id/shares/:token', requireCloudAuth, handleRevokeShare);
  app.post('/api/cloud/projects/:id/shares/:token/revoke', requireCloudAuth, handleRevokeShare);

  app.get('/api/cloud/share/:shareToken', async (req: Request, res: Response) => {
    try {
      const review = await cloudStore.getShareReview(String(req.params.shareToken));
      if (!review) {
        res.status(404).json({ error: 'Share review link not found, revoked, or expired.' });
        return;
      }
      res.json(review);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid share token' });
    }
  });

  app.post('/api/cloud/share/:shareToken/comments', shareCommentLimiter.middleware(), async (req: Request, res: Response) => {
    try {
      const comment = await cloudStore.addCommentByShareToken(String(req.params.shareToken), {
        authorName: String(req.body?.authorName || 'Guest Reviewer'),
        time: Number(req.body?.time) || 0,
        text: String(req.body?.text || ''),
      });
      res.status(201).json({ comment });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to post review comment';
      const status = msg.includes('revoked') || msg.includes('expired') ? 410 : 400;
      res.status(status).json({ error: msg });
    }
  });

  return { app, cloudStore };
}

async function startServer() {
  const { app } = createClipForgeApp();
  const httpServer = http.createServer(app);

  // Frontend Serving (Vite dev middleware vs production dist)
  if (!IS_PROD) {
    let viteInstance: { middlewares: (req: Request, res: Response, next: NextFunction) => void } | null = null;
    const viteReadyPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      viteInstance = await createViteServer({
        server: {
          middlewareMode: true,
          ws: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        },
        appType: 'spa',
      });
    })();
    viteReadyPromise.catch((err) => {
      console.error('Failed to initialize Vite dev middleware:', err);
    });

    app.use(async (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      try {
        await viteReadyPromise;
        if (viteInstance) {
          viteInstance.middlewares(req, res, next);
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(PORT, HOST, () => {
      httpServer.off('error', reject);
      console.log(`ClipForge Studio server running on http://${HOST}:${PORT}`);
      resolve();
    });
  });
}

const isMainEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  startServer().catch((err) => {
    console.error('Failed to start ClipForge Studio server:', err);
    process.exit(1);
  });
}
