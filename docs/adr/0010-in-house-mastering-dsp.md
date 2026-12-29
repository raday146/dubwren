---
status: accepted
---

# Mastering DSP is our own numpy/scipy code

Saturation, wow & flutter, stereo character, gain drift and the true-peak limiter are small in-house implementations. Writing them ourselves gives exact control over true-peak behavior and avoids GPL libraries. SPEC §0.1, §4.7, §9.

Since SPEC 0.9 the sequential per-sample loops (the limiter, wow and flutter, gain drift) are our own Rust kernels in `crates/dsp-kernels` (§4.7.2, ADR-0017); the rest stays numpy/scipy.

## Considered Options

- **Spotify `pedalboard`:** rejected because GPL-3.0 would force GPL on the app. `aubio` was rejected for BPM detection for the same reason.
