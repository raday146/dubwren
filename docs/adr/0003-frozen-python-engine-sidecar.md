---
status: accepted
---

# The DSP engine is a frozen Python sidecar with no PyTorch

Offline DSP (analysis, prep, mix and master renders, export) runs in a Python engine using numpy, scipy and soundfile. It is frozen with PyInstaller (`onedir`) and shipped inside the app, so it never depends on the user's Python. It never imports PyTorch, so it starts in under 1 s. Separation runs elsewhere (ADR-0005). SPEC §0.1, §2.3.

## Consequences

Every `.so`/`.dylib` inside the frozen folder must carry a valid signature: ad hoc in v1, with our team ID once Developer ID signing and notarization arrive (SPEC §8).
