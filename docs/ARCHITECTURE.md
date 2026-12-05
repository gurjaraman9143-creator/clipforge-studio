# ClipForge Studio — Reverse Engineering & Engineering Blueprint

## 1. Reference Platform Analysis (`clideo.com/editor`)

### Observable Workspace Architecture
- **Top Bar**: Project title, undo/redo history, export action, project save/settings.
- **Left Tool Rail + Drawer**: Vertical navigation switching between Media Library, Text/Subtitles, Elements/Shapes, Audio/Voiceover, and Canvas/Aspect Ratio.
- **Center Stage**: Real-time composited preview canvas with direct click-drag-resize-rotate manipulation, transport playback controls, timecode readout, and aspect-ratio framing.
- **Right Inspector**: Contextual properties panel for the currently selected clip (transform, crop, color adjustments, speed, audio gain/fades, transitions, text styling).
- **Bottom Multi-Track Timeline**: Layered video/overlay/text/audio tracks, scrubbable time ruler, playhead, clip trimming handles, split at playhead, track mute/hide/lock, snap-to-edge alignment, and horizontal zoom.

### Browser Engineering Mapping (Zero-Paid-API Architecture)
| Capability | Clideo Server/Cloud Pattern | ClipForge Studio Local Browser Engine |
|---|---|---|
| Media Import & Thumbnails | Cloud upload & server transcode | Local `File`/`Blob`, offscreen `<video>` frame capture, `AudioContext.decodeAudioData` peaks |
| Project Persistence | Cloud account database | IndexedDB (`clipforge-studio-db`) storing projects + binary media Blobs |
| Live Preview Compositor | Cloud/WebGL preview | Deterministic HTML5 Canvas 2D compositor + synchronized `<video>` / Web Audio mixer |
| Audio Mixing & Voiceover | Server audio mix + mic upload | Web Audio API gain/fade routing + `MediaRecorder` microphone voiceover |
| Export & Rendering | Server-side FFmpeg farm | Primary: WebCodecs (`VideoEncoder`/`AudioEncoder`) + `mp4-muxer` (`.mp4`); Fallback: `captureStream()` + `MediaRecorder` (`.webm`/`.mp4`) |

---

## 2. ClipForge Studio Brand & Design System

- **Brand Name**: ClipForge Studio
- **Emblem**: Precision geometric dual-frame cut mark (`ClipForgeLogo`)
- **Typography**: `Plus Jakarta Sans` (headings & navigation), `DM Sans` (controls), `JetBrains Mono` (tabular timecodes, durations, dimensions)
- **Color Tokens**:
  - Primary Canvas: `#0B0D11` (shell), `#07090C` (preview stage & timeline well)
  - Structural Surfaces: `#12151C` (panels), `#181C25` (interactive controls), `rgba(255,255,255,0.08)` hairline borders
  - Primary Accent: `#3B82F6` / `#2563EB` (selection, playhead, Export CTA)
  - Track Semantics: Indigo `#6366F1` (Video/Image), Amber `#F59E0B` (Text/Subtitles), Violet `#8B5CF6` (Elements/Overlays), Emerald `#10B981` (Audio)
