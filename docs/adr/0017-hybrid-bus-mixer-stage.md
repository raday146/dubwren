---
status: accepted; H4 and H5 amended by ADR-0020; kernel strategy decided
---

# The Hybrid Bus is mixer-stage processing with twin implementations

Making a drop-in drum loop and no_drums sound like one record needs two signals (the duck is keyed by the new kick) and sums (room, glue), and it has to follow the loop live. So it is a mixer-stage bus, not a Prep Preset. Its principles:

- **H1:** every module has a numpy and an AudioWorklet implementation of one algorithm, with parity ≤ −60 dBFS. `DynamicsCompressorNode` and WaveShaper oversampling are not used.
- **H2:** the duck curve is precomputed as a control file.
- **H3:** Auto-Match only writes editable knobs, deterministically and idempotently, as one undo step, and never overwrites touched values.
- **H4:** time-preserving.
- **H5:** bypass is exact (≤ −120 dBFS).

SPEC §4.8.13.

## Consequences

The shared Rust `dsp-kernels` crate (WASM for the AudioWorklet, PyO3 for the engine) is decided. Spike S6 (2026-12-22, `spikes/wasm-worklet/RESULTS.md`) showed WebAssembly running inside the AudioWorklet in the macOS webview, with output bit-identical to the PyO3 build. Both targets are built with the `libm` crate, so the same code runs everywhere. The JS-worklet fallback with test-only parity is not needed. S6's CPU figure is provisional (an M2, and an unexplained gap between the microbench and the process CPU): M2.5 measures the real bus (SPEC §4.8.13). The latency handling behind H4 is refined in ADR-0020.
