---
status: accepted
---

# Bundle an LGPL-only static ffmpeg and ffprobe

`ffmpeg` and `ffprobe` ship as Tauri sidecars, which makes them a guaranteed dependency instead of an onboarding step. The build must be an LGPL configuration (no `--enable-gpl`), shipped with its license and a source offer, so it doesn't force GPL on the app. Pinning one bundled version also stabilizes prep filter behavior (ADR-0012). SPEC §0.1, §9.
