---
status: superseded in part by ADR-0021 (the subprocess stays; the env outside the bundle does not)
---

# Demucs runs as a subprocess from a separate Python env

Separation uses Demucs 4.1.0 (the maintained `adefossez/demucs` fork), spawned by core as a subprocess from its own Python env outside the app bundle. That keeps hundreds of MB of PyTorch out of the app and lets a user bind an install they already have. External envs are never modified: we only run them, never `pip install` into them. SPEC §0.1, §0.2, §2.6.

## Consequences

The app needs discovery, a probe, a binding and an installer state machine (SPEC §3) before the first separation.
