export type MediaType = 'video' | 'image' | 'audio';

export interface MediaAsset {
  id: string;
  name: string;
  type: MediaType;
  mimeType: string;
  size: number;
  duration: number; // seconds (images default to 5s when placed)
  width: number;
  height: number;
  thumbnailUrl?: string;
  waveformPeaks?: number[];
  objectUrl: string;
  blob: Blob;
  createdAt: number;
  // Stage 1-3 upgrades (optional for backward compatibility)
  hash?: string;
  proxyObjectUrl?: string;
  proxyBlob?: Blob;
  proxyWidth?: number;
  proxyHeight?: number;
  missing?: boolean;
}

export type TrackType = 'video' | 'overlay' | 'text' | 'audio';

export interface AudioChainConfig {
  eqLow: number;       // dB -12..12
  eqMid: number;       // dB -12..12
  eqHigh: number;      // dB -12..12
  compressorEnabled: boolean;
  compressorThreshold: number; // dB -40..0
  compressorRatio: number;     // 1..20
  limiterEnabled: boolean;
  noiseReduction: number;      // 0..100
  duckingEnabled: boolean;     // auto-duck when foreground/dialogue plays
  duckingAmount: number;       // 0..90 % attenuation
}

export interface Track {
  id: string;
  name: string;
  type: TrackType;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  solo?: boolean;
  groupId?: string;
  audioFx?: AudioChainConfig;
}

export interface TrackGroup {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
}

export interface TimelineMarker {
  id: string;
  time: number;
  label: string;
  color: string;
}

export interface ClipCrop {
  top: number;    // 0..45 percentage
  right: number;  // 0..45 percentage
  bottom: number; // 0..45 percentage
  left: number;   // 0..45 percentage
}

export interface ClipTransform {
  x: number;        // px offset from canvas center
  y: number;        // px offset from canvas center
  scale: number;    // 0.1..4
  rotation: number; // degrees -180..180
  width: number;    // base logical width on canvas
  height: number;   // base logical height on canvas
  flipH: boolean;
  flipV: boolean;
  crop: ClipCrop;
}

export interface ClipAdjustments {
  brightness: number; // 0..200 (100 default)
  contrast: number;   // 0..200 (100 default)
  saturation: number; // 0..200 (100 default)
  opacity: number;    // 0..100 (100 default)
}

export interface RGBWheel {
  r: number; // -1..1
  g: number; // -1..1
  b: number; // -1..1
  master: number; // -1..1
}

export interface CurvePoint {
  x: number; // 0..1
  y: number; // 0..1
}

export type LutPresetId =
  | 'none'
  | 'cinematic-teal-orange'
  | 'kodak-warm'
  | 'noir-bw'
  | 'bleach-bypass'
  | 'vibrant-pop'
  | 'custom';

export interface ChromaKeyConfig {
  enabled: boolean;
  color: string;
  similarity: number; // 0..100
  smoothness: number; // 0..100
}

export interface ColorGradingConfig {
  exposure: number;    // -100..100
  highlights: number;  // -100..100
  shadows: number;     // -100..100
  temperature: number; // -100..100
  tint: number;        // -100..100
  wheels: {
    lift: RGBWheel;
    gamma: RGBWheel;
    gain: RGBWheel;
  };
  curves: {
    master: CurvePoint[];
    red: CurvePoint[];
    green: CurvePoint[];
    blue: CurvePoint[];
  };
  lutPreset: LutPresetId;
  customLutName?: string;
  customLutSize?: number;
  customLutData?: number[];
  blur: number;                // 0..20
  sharpen: number;             // 0..100
  vignette: number;            // 0..100
  glow: number;                // 0..100
  filmGrain: number;           // 0..100
  chromaticAberration: number; // 0..100
  chromaKey: ChromaKeyConfig;
}

export type BlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-dodge';

export type MaskApplyMode = 'clip' | 'grade-only' | 'blur-outside';

export interface ClipMask {
  shape: 'none' | 'rect' | 'ellipse';
  x: number;      // -50..50 %
  y: number;      // -50..50 %
  width: number;  // 10..100 %
  height: number; // 10..100 %
  feather: number; // 0..100 px
  inverted: boolean;
  applyTo?: MaskApplyMode;
}

export type KeyframeProperty =
  | 'x'
  | 'y'
  | 'scale'
  | 'rotation'
  | 'opacity'
  | 'volume'
  | 'blur'
  | 'vignette';
export type KeyframeEasing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'bezier';

export interface ClipKeyframe {
  id: string;
  time: number; // seconds relative to clip startTime
  property: KeyframeProperty;
  value: number;
  easing: KeyframeEasing;
  bezier?: [number, number, number, number];
}

export interface SpeedRampPoint {
  id: string;
  progress: number; // 0..1 normalized position within clip duration
  speed: number;    // 0.25..4
}

export type TransitionType =
  | 'none'
  | 'fade'
  | 'cross-dissolve'
  | 'slide-left'
  | 'slide-up'
  | 'zoom'
  | 'whip-pan'
  | 'flash-cut'
  | 'spin-in'
  | 'wipe-left'
  | 'wipe-up'
  | 'dissolve-blur';

export interface ClipTransition {
  inType: TransitionType;
  inDuration: number;  // seconds
  outType: TransitionType;
  outDuration: number; // seconds
}

export type TextAnimationPreset =
  | 'none'
  | 'typewriter'
  | 'slide-reveal'
  | 'kinetic-pop'
  | 'glitch-in'
  | 'logo-spin';

export interface TextStyle {
  content: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: '400' | '600' | '700';
  color: string;
  backgroundColor: string;
  backgroundOpacity: number; // 0..100
  align: 'left' | 'center' | 'right';
  isSubtitle: boolean;
  borderRadius: number;
  padding: number;
  shadow: boolean;
  animation?: TextAnimationPreset;
  animationDuration?: number; // seconds (defaults ~0.65)
}

export type ShapeKind =
  | 'rectangle'
  | 'rounded-rect'
  | 'circle'
  | 'triangle'
  | 'star'
  | 'arrow'
  | 'badge-play'
  | 'badge-pin'
  | 'badge-check';

export interface ShapeStyle {
  kind: ShapeKind;
  fillColor: string;
  strokeColor: string;
  strokeWidth: number;
  label?: string;
  animation?: TextAnimationPreset;
  animationDuration?: number;
}

export type ClipKind = 'video' | 'image' | 'audio' | 'text' | 'shape' | 'compound';

export interface TimelineClip {
  id: string;
  trackId: string;
  assetId?: string;
  sequenceId?: string; // for compound clips / nested sequences
  type: ClipKind;
  name: string;
  startTime: number;      // seconds on timeline
  duration: number;       // seconds on timeline
  trimStart: number;      // seconds in source media
  sourceDuration: number; // total source length
  speed: number;          // 0.25..4
  reversed?: boolean;
  volume: number;         // 0..200 (%)
  muted: boolean;
  fadeIn: number;         // seconds
  fadeOut: number;        // seconds
  transform: ClipTransform;
  adjustments: ClipAdjustments;
  transition: ClipTransition;
  textStyle?: TextStyle;
  shapeStyle?: ShapeStyle;
  // Professional extensions
  keyframes?: ClipKeyframe[];
  speedRamp?: SpeedRampPoint[];
  colorGrading?: ColorGradingConfig;
  blendMode?: BlendMode;
  mask?: ClipMask;
  audioFx?: AudioChainConfig;
  motionTrackSourceId?: string;
}

export interface MultiCamCut {
  time: number;       // timeline time in seconds
  angleIndex: number; // 0..angleClipIds.length - 1
}

export interface MultiCamGroup {
  id: string;
  name: string;
  angleClipIds: string[];
  activeAngleIndex: number;
  cuts: MultiCamCut[];
}

export interface NestedSequence {
  id: string;
  name: string;
  tracks: Track[];
  clips: TimelineClip[];
}

export interface MasterAudioConfig {
  gain: number; // 0..200 %
  muted: boolean;
  eqLow: number;
  eqMid: number;
  eqHigh: number;
  compressorEnabled: boolean;
  limiterEnabled: boolean;
}

export interface ProjectVersionSnapshot {
  id: string;
  label: string;
  createdAt: number;
  tracks: Track[];
  clips: TimelineClip[];
  canvas: CanvasConfig;
}

export type AspectRatioPreset = '16:9' | '9:16' | '1:1' | '4:5' | 'custom';

export interface CanvasConfig {
  preset: AspectRatioPreset;
  width: number;
  height: number;
  backgroundColor: string;
  fps: 24 | 30 | 60;
}

export type RendererBackendPreference = 'auto' | 'webgpu' | 'webgl2' | 'canvas2d';

export interface ProjectData {
  id: string;
  schemaVersion?: number;
  title: string;
  createdAt: number;
  updatedAt: number;
  canvas: CanvasConfig;
  tracks: Track[];
  clips: TimelineClip[];
  assetIds: string[];
  markers?: TimelineMarker[];
  trackGroups?: TrackGroup[];
  sequences?: NestedSequence[];
  multiCamGroups?: MultiCamGroup[];
  masterAudio?: MasterAudioConfig;
  versions?: ProjectVersionSnapshot[];
}

export interface ProjectSummary {
  id: string;
  title: string;
  updatedAt: number;
  createdAt: number;
  canvas: CanvasConfig;
  clipCount: number;
}

export type ActiveLeftTab = 'media' | 'text' | 'elements' | 'effects' | 'audio' | 'canvas' | 'ai';

export type TimelineToolMode = 'select' | 'ripple' | 'roll' | 'slip' | 'slide';
