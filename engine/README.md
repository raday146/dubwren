# engine

Python engine sidecar (uv project `dubwren_engine`): offline DSP, analysis, prep, mix and mastering renders over JSON-RPC 2.0 on stdio.

Implements: SPEC.md §2.3–§2.4, §4.3, §4.7, §4.8. See the root SPEC.md.

## Running

- `uv run python -m dubwren_engine --stdio`: production transport (NDJSON JSON-RPC on stdin/stdout; stdout carries only protocol frames, logs go to stderr).
- `uv run python -m dubwren_engine --http 127.0.0.1:8765`: development only, same handlers, refused in the frozen build.

Core launches the engine through `uv run` in debug builds. A release build runs the frozen engine from the app bundle (`Contents/Resources/engine/`): `just build-engine` freezes it with PyInstaller (`onedir`) and `just bundle` builds the unsigned app around it. In debug builds only, set `DUBWREN_ENGINE_CMD` (whitespace-separated command) to launch something else, e.g. the frozen build; release builds ignore it. The engine must never import PyTorch.

## Prep op compiler

`prep_compile.py` turns a validated Prep Preset chain into ffmpeg arguments (SPEC §4.8.6); `prep_run.py` runs them (`-progress pipe:1`, float32, metadata stripped, length check, atomic rename). Tests: `tests/test_prep_compile.py` (golden residual per op vs the numpy references in `tests/prep_reference.py`, length invariant), `tests/test_prep_compile_fuzz.py` (I3), `tests/test_prep_run.py`. Bump `COMPILER_VERSION` whenever any op's output changes.

Pinned by Spike S5 (`spikes/s5/RESULTS.md`), differing from the naive §4.8.6 table:

- Biquads (`highpass`, `lowpass`, `shelf`, `peq`, `monoBass`) are preceded by `aformat=sample_fmts=dblp`; in float32 a 20 Hz highpass misses the -60 dB criterion.
- `saturate` does not use `asoftclip=...:oversample=4` (broken in the bundled build). It is an explicit `aresample` 4x sandwich; `amix` has `normalize=0`.
- `tapeWobble` pads the tail by vibrato's mean delay and trims the head (`apad`, `vibrato`, `atrim`, `asetpts`), so timing is sample-exact; cents are the peak deviation.
- Graph ops (`saturate`, `monoBass`, per-channel `peq`) make the whole chain a `-filter_complex` (§4.8.6 graph assembly), even though S5 showed the last two would also work in `-af`.

Decisions taken without the spec owner (revisit if wrong):

- **Saturate quality: accurate 4x sandwich** (`filter_size=64:cutoff=0.99`), -74 to -87 dB residual vs the ideal reference. The cheaper `filter_size=32` variant measures only -57 dB at +9 dB drive, which fails the -60 dB criterion.
- **24 dB slope = two identical Q 0.707 biquads**, exactly as §4.8.6 says. That is a Linkwitz-Riley 4th order (-6 dB at the corner), not a Butterworth 4th order (-3 dB).
- **Speed (S5 finding):** the sandwich is 85-90 % of prep cost, about 4.5 CPU s per 4-minute saturating stem on an M2. The two default built-ins (one saturating stem each) prep 4 x 4 min in 3.4-4.2 s; three or four saturating stems take 6.7-8.2 s, so the "<= 5 s" target holds for the built-ins only. Not re-benchmarked on a quiet M1 Pro.
- Only 44.1 kHz stereo is verified. The vibrato constants and the sandwich rates derive from `sr`, but only 44.1 kHz was measured; the runner refuses non-stereo input.

## Mix render, loop seams and loudness curve

JSON-RPC `render.mix`, `layer.buildLoop`, `analyze.loudnessCurve` (Appendix A.3). Modules: `render_mix.py` (the engine twin of the preview graph, §4.6), `loop_seam.py` (§4.4.4), `loudness.py` (integrated and short-term BS.1770). `render.mix` writes a float32 WAV and builds loop files into `<projectDir>/cache/loops/` itself. With a Hybrid Bus (§4.8.13) it routes `members` through `hybrid_bus.py` (`bandwidth`, `tone`, static gain, duck, `sat`, latency D; then the room and the glue), delays the other tracks by D, and trims D leading samples. `sat` reads its half-band FIRs from `os4x_fir.json`, a copy of `/contracts/dsp/os4x_fir.json` that a test keeps identical (the frozen engine cannot reach `/contracts`). The mix is made in blocks of 5 s: `track_reader.py` reads a file (or a loop) a stretch at a time, `polyphase.py` resamples in blocks, and every filter carries its state, so memory does not grow with the song. Tests: `test_render_mix.py`, `test_render_blocks.py` (bit for bit against `render_reference.py`, a frozen copy of the whole-track render), `test_hybrid_bus.py`, `test_loop_seams.py` (the seam gates), `test_loudness_curve.py` (against ffmpeg's `ebur128`).

## Mastering

`mastering.py` is the colour of the chain (§4.7.1 steps 1-5): modules that take blocks of any size and keep their state, and `Colour`, which runs the ones that are on and trims their latency. `master_presets.py` reads `master_presets.json`, a copy of `/contracts/master-presets.json` that a test keeps identical. `oversample.py` and `filters.py` hold what works in blocks bit for bit.

JSON-RPC `render.master` (§4.7.4) is `render_master.py`: the mix through `Colour`, to the export rate, then gain, limiter, verify, dither. `meters.py` has the loudness, loudness range and true peak of a stream. The song's gains are cached in `<projectDir>/cache/master/`; raise `_VERSION` there with any change to how a mix or a master sounds. Tests: `test_mastering.py` (each module against a numpy reference), `test_master_presets.py`, `test_render_master.py` (against ffmpeg's `ebur128`).

## Prep engine (plan, derive, apply)

JSON-RPC `prep.plan`, `prep.derive`, `prep.apply` (Appendix A.3). Modules: `prep_params.py` (knob values -> resolved preset), `prep_plan.py` (pure planner, no numpy), `prep_derive.py`, `prep_apply.py` (outputs, linked gain, `prep.json`). Built-in presets are JSON in `src/dubwren_engine/presets/` (`raw`, `drum-replace-prep`, `lofi-tape-prep`). Tests: `test_prep_plan.py`, `test_prep_derive.py`, `test_prep_apply.py`, `test_prep_builtins.py`.

- `prep.plan` returns SPEC §4.8.5's plan plus `presetHash` and, on reuse, `stemsDir`; a `run` has `stemCount` and `stemsKey: null`. It reads `source/source.json` and `stems/*/separation.json` only and never writes. A separation of another source (different `sha256` prefix in its key) is not reused. `quality: "high"` on a 6-stem preset is an error (`E_PREP_BAD_QUALITY`), not a silent fallback.
- `prep.derive` writes `<stemsDir>/derived/<name>.<method>.wav` (float32; a stem one sample off is trimmed or zero-padded to the source length) and keeps a complete existing file. It uses libsndfile, so those intermediates carry `fact`/`PEAK` chunks; the clean-chunk writer (§4.7.5) is the export ticket's job.
- `prep.apply`'s `outDir` is the stems folder's `prep/` directory; the result folder is `<presetId>@<version>-<hash8>` inside it. Files: `<stem>.wav` for a main output, `<stem>.guide.wav` for a guide. `compiled` is keyed by that file name without `.wav` (so `drums.guide`, not `drums`), because the same stem can appear as main and guide. The result has an extra `cached` flag. Derived inputs must exist (`E_PREP_NO_DERIVED`): core calls `prep.derive` first.
- Outputs are all-or-nothing: the folder is built in `.tmp-*` and renamed atomically, so a folder that exists is complete, and one cached output means all are. A changed knob, compiler version or ffmpeg version names a new folder; old ones are left for a later cleanup.
- Linked gain (§4.8.7): first pass writes each output to a scratch `pre/` folder (two ffmpeg in parallel) and measures each main's sample peak; if the loudest exceeds `maxPeakDbfs` every output (guides included) gets one `volume` gain through the same runner, else the files are just renamed (bit-identical to the first pass). Only attenuation, never boost. A gain below the `gain` op's -24 dB range is not rejected (the op validator is not involved).
- `prep.json` (`schemaVersion` 2) lists `files` as `{ file, lufsI, raw: { file, lufsI } }` for the Raw/Prep matched A/B (§4.8.8). A cached folder written before that is measured and rewritten in place on its next `prep.apply`; until then its entries are bare strings.
- `prep.apply` sends `progress` notifications (`{"jsonrpc":"2.0","method":"progress","params":{"id":<request id>,"phase":"prep.apply","fraction":0..1}}`) before its reply: the mean over the outputs of 85 % first pass + 15 % linked-gain pass, never decreasing, `1.0` last (a cached folder sends just `1.0`). `notify.py` holds the sink; the stdio server serves one request at a time, so "the current request" is a module global. The HTTP dev transport drops them. Core routes them to the listener of that call (`Engine::call_with_progress`).
- `prep.listPresets` returns the built-in presets (`presets/*.json`), Raw Stems first, then by id: the Split screen's cards (`prep_list_presets`). Custom presets will be merged in by core.

Measured (this Mac, 8 cores, load average 20-30 from other work, so wall times are inflated; CPU seconds are from `getrusage`), 4 stems x 4 min, float32 stereo: Raw Stems 0.2-0.6 s; Drum Replacement Prep (derive + apply) 2.2-3.1 s (2.6-3.1 CPU s); four saturating outputs 4.5-5.6 s wall (10.4 CPU s), and the linked-gain pass adds about 0.3 s. The built-ins meet the 5 s target; four saturating outputs sit at the edge because of the S5 `saturate` cost above.
