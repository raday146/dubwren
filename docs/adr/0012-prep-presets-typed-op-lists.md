---
status: accepted
---

# Prep Presets are typed op lists compiled to ffmpeg, never filter strings

A Prep Preset is a list of typed ops from a closed vocabulary. A versioned compiler turns them into filtergraphs and emits only its own filter names plus `%.6g` numbers. Raw filter strings can't be validated or drive a UI form, and once presets are shareable they are a security hole, because filters like `amovie` and `sendcmd` read arbitrary files. SPEC §4.8.1, §4.8.4 (I2, I3), §8.

## Consequences

Each op has a golden test against a numpy reference. `compilerVersion` and the ffmpeg version are part of the preset hash, so fixing an op invalidates stale caches automatically.
