# crates/dsp-kernels

Per-sample DSP kernels shared by the AudioWorklet (WASM) and the engine (PyO3): the peak envelope
follower and the glue compressor. State is f64, output f32, and every `exp`, `log10` and `pow` goes
through the `libm` crate, so all builds give the same bits on every OS and CPU.

The mastering chain's kernels (`src/master.rs` and `src/limiter.rs`, SPEC.md §4.7.2: wow and
flutter, gain drift, the true-peak limiter and its meter) are for the engine. Wow and flutter is in
the WASM build too, for the live preview (§4.7.3); for the rest the preview uses the browser's nodes.

Implements: SPEC.md §4.8.13 (Per-sample kernels), ADR-0017. Spike S6 (`spikes/wasm-worklet/`) is
the record of the decision.

| Build | Command | Output |
|---|---|---|
| WASM (AudioWorklet) | `just build-wasm` | `target/wasm32-unknown-unknown/release/dsp_kernels.wasm` (C interface in `src/wasm.rs`) |
| PyO3 (engine) | `just build-pyext`, or any `uv sync` in `engine/` (maturin; cargo on PATH) | `import dsp_kernels` (`src/py.rs`) |
| Tests | `just test-kernels` | `cargo test`, and WASM vs PyO3 bit for bit (`engine/tests/test_dsp_kernels.py`) |

The extension is a dependency of the engine, so the frozen engine (`just build-engine`, `just
bundle`) carries it; `engine.hello` runs a kernel call and lists `dsp-kernels` in `capabilities`.
