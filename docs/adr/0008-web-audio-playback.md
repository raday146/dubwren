---
status: accepted
---

# Real-time playback uses Web Audio on one AudioContext clock

The mixer plays stems as `AudioBuffer`s on a single 44.1 kHz `AudioContext`, with every source started at the same `when`. That gives sample-accurate sync with no custom audio thread. Audio never travels over IPC: the UI reads files through Tauri's scoped, read-only asset protocol. SPEC §0.1, §2.2, §4.4.

## Consequences

Memory is about 21 MB per track-minute, and WKWebView has to hold it (Spike S1, M2 ceiling 1.2 GB). The fallbacks are native `cpal` playback or AudioWorklet streaming.
