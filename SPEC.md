# SPEC.md — Dubwren (working name)

**Local-First AI-to-Studio Stem Rebuilder & Analog Mastering Suite**

| | |
|---|---|
| Date | 2026-12-29 |
| Target | macOS 14+ on Apple Silicon first: the bundle config sets 14.0 as the app's minimum system version, which the bundled PyTorch needs. Windows/Linux later |

> The app's name on screen is **Dubwren** (maintainer, 2026-12-29): window title, menu, logo and every text the user reads. It has one home, `productName` in `tauri.conf.json` (§2.7). The code, the bundle ID and the data, log and project folders use it too (§2.7).

---

## 0. Executive summary

### 0.1 Key decisions

| Area | Decision | Why |
|---|---|---|
| App shell | **Tauri 2 + React 19 + TypeScript (Vite)** | Small binary (OS webview, not bundled Chromium), a Rust process that is good at spawning and supervising child processes, first-class "sidecar" binaries. |
| Authoritative core | **Rust (Tauri core)** owns the job queue, process supervision and file system | One place that spawns, cancels and cleans up. |
| DSP engine | **Python "engine" sidecar** (numpy/scipy/soundfile), frozen with PyInstaller (`onedir`) and shipped inside the app | Python is the right language for offline DSP. Freezing it means the engine never depends on the user's Python. |
| UI ⇄ core IPC | Tauri `invoke` commands + Tauri events | Native, typed, no ports. |
| Core ⇄ engine IPC | **JSON-RPC 2.0 over stdio (NDJSON)**, not FastAPI over HTTP | No open port, no auth token, the engine dies with the app. FastAPI stays available as a dev-only transport (§2.4). |
| Separation | **Demucs 4.1.0** (maintained fork `adefossez/demucs`), run as a **subprocess** of the Python that ships **inside the app**, with its models | Works offline, with nothing to install and nothing to agree to. The app grows to about 1.3 GB. |
| Engine delivery | **Built into the bundle**, read-only, from pinned and checksummed sources (§2.6) | No first run, no network, no second copy to keep in step. `uv` builds it and runs the dev engine; it does not ship. |
| FFmpeg | **Bundled LGPL static `ffmpeg` + `ffprobe`** as Tauri sidecars | FFmpeg becomes a guaranteed dependency, not an onboarding step. |
| Real-time playback | **Web Audio API** with `AudioBuffer`s on one `AudioContext` clock | Sample-accurate sync across stems with no custom audio thread. |
| Final render | **Offline, in the Python engine**, from the same `ProjectDocument` JSON the UI plays | One source of truth. The final file never depends on browser DSP. |
| Mastering DSP | Our own small implementations: numpy/scipy, with the sequential per-sample loops in `dsp-kernels` (§4.7.2) | Avoids GPL libraries (§9) and gives exact control over true-peak behavior. |
| Prep Presets (§4.8) | **Declarative JSON op lists**, validated, then **compiled to ffmpeg filtergraphs** and applied to *copies* of the raw stems after separation | No re-separation when the Prep Preset changes; the preview is exact because the files are baked; Prep Presets are safe to share because no raw filter strings ever reach ffmpeg. |
| Hybrid Bus (§4.8.13) | **Mixer-stage bus** for the drop-in drum workflow. Each module is implemented twice from one algorithm (AudioWorklet + numpy, per-sample kernels from one Rust crate). The sidechain is precomputed as a control file. **Auto-Match** only writes editable knobs. | Live tweaking with exact preview/render parity; one-click cohesion without hidden processing. |

### 0.2 Corrections to the brief (things that have changed)

These were checked against current upstream docs in December 2026. Each one changes the design.

1. **Use the maintained Demucs fork.** `facebookresearch/demucs` was archived on 2025-01-01 and points to `github.com/adefossez/demucs`. The current release is **demucs 4.1.0 (July 2026)**, Python ≥ 3.10.
2. **Don't install `soundfile` into the Demucs env.** In 4.1.0, torchaudio is no longer used for inference. Audio decoding uses `sphn`, with ffmpeg as a fallback. `soundfile` is still used, but by *our* engine, not by Demucs.
3. **Old Demucs envs can break on newer torch.** In torchaudio 2.9+, `torchaudio.load/save` became aliases that route through TorchCodec. This is why the app ships its own locked torch (§2.6).
4. **"Quick Drum Split" isn't quicker.** Upstream says `--two-stems` separates everything and then mixes, so it is neither faster nor lighter. The user doesn't choose this at all: the planner runs 4 stems and derives `no_drums` itself (§4.8.5). Speed controls live elsewhere (§4.3).
5. **Model weights now come from the Hugging Face Hub** (safetensors), with a fallback to the legacy AWS repo. The build fetches them at pinned revisions (§2.6). The brief's assumption that weights live in the torch-hub cache is out of date. The cache path isn't documented upstream, so the M0 spike confirms it (§6, Spike S3).
6. **Apple Silicon:** upstream says the GPU is used automatically through Metal (MPS). Complex-number operations run on CPU when the device is MPS. Intel Macs need Python ≤ 3.12 because PyTorch dropped Intel Mac support after 2.2.
7. **FLAC output from Demucs requires ffmpeg.** We always ask Demucs for WAV, so this doesn't matter for us.
8. **Size.** Measured on Apple Silicon (2026-12-29): the app is about 1.3 GB, a compressed disk image about 810 MB.

### 0.3 Integrity guardrails (product positioning)

The brief positions this as an *"AI-to-Studio Stem Rebuilder & Analog Mastering Suite"* and never as a detector-bypass tool. The spec makes that concrete:

- **No feature measures, scores or targets AI-content classifiers.** No "detection score" meter, no A/B against detectors, no Prep Presets or Master Presets tuned against one. Both are tuned by ear and by standard meters (LUFS, true peak, correlation).
- Mix check (§4.7.7) thresholds come from published engineering norms and are never fitted or tuned against any detector or classifier output.
- Every "Humanize" module is documented and named as the musical effect it is (saturation, wow & flutter, stereo character, gain drift), with ranges set for musical use.
- **Metadata:** the default export removes all *inherited* tags (encoder stamps, generator tags), so the file is clean. The user can write their *own* tags (title, artist, album, genre, year, track number). The app keeps a local `export-manifest.json` per export (source file, model, chain settings). This is for the user's own records, for example to answer a distributor's AI-disclosure question accurately. The app never embeds it and never uploads it.
- In-app copy near Export points the user to their distributor's current content and AI-disclosure terms. Following those terms is the user's call. The app makes it easy and never obscures provenance from the user.

---

## 1. Scope

### 1.1 Goals (MVP)

- Works out of the box: no setup, no downloads, no consent screens, fully offline.
- Separate a stereo AI sketch into 4 stems (plus a derived no-drums stem) locally, hardware-accelerated where available.
- Mix stems with mute/solo/volume/pan/HPF/LPF, and layer external drum loops and ambience beds.
- Master with a small, musical analog-style chain and a true-peak limiter at −1.0 dBTP.
- Export a clean 24-bit WAV at 44.1 or 48 kHz. Batch export in M3.

### 1.2 Non-goals (v1)

- No cloud processing, accounts or telemetry by default.
- No music generation.
- Not a DAW: no MIDI, no plugin (VST/AU) hosting, no arrangement editing beyond layer placement.
- No time-stretching of layers in M2 (§4.4.6).
- No AI-detector measurement of any kind (§0.3).

### 1.3 Primary persona

An independent lo-fi/chillhop producer who generates sketches in Suno/Udio and distributes through DistroKid-style services. Comfortable with a DAW, not with Python environments. On an Apple Silicon MacBook with 16 GB+ RAM.

---

## 2. Tech stack & architecture

### 2.1 Shell options evaluated

| Criterion | **Tauri 2 + React + Python sidecar** (chosen) | Electron + React + Python sidecar | Tauri, Rust-only DSP | Native Swift/SwiftUI |
|---|---|---|---|---|
| App size (shell) | ~10–20 MB | ~150 MB+ (bundles Chromium) | ~10–20 MB | ~10 MB |
| Idle RAM | Low | High | Low | Lowest |
| Web Audio consistency | **Varies by OS webview**: WKWebView (macOS), WebView2/Chromium (Windows), WebKitGTK (Linux) | Same Chromium everywhere | Same as Tauri | N/A (AVAudioEngine) |
| Process supervision | Excellent (Rust `std::process`, process groups) | Good (Node `child_process`) | Excellent | Good |
| Offline DSP | Python ecosystem | Python ecosystem | Must write DSP in Rust | Accelerate/vDSP |
| Cross-platform | Yes | Yes | Yes | macOS only |
| Dev velocity for a TS full-stack dev | High UI velocity; a thin Rust layer to learn | Highest (all TS) | Lower | Lower (new stack) |

**Why Tauri wins:** most of the product is process orchestration plus a UI. Rust is the best place for the orchestration, and the Rust surface stays small (roughly: job queue, sidecar supervision, project file I/O). Electron's real advantage is identical Chromium Web Audio on every OS. We handle that risk with a timeboxed spike (S1) and a documented fallback (native playback via `cpal` in Rust) if WKWebView fails the sync test.

**Known Tauri cost:** `tauri-driver` WebDriver E2E testing doesn't run on macOS. macOS UI E2E runs the React app in a browser against a mocked IPC layer, and full-stack E2E runs on Linux CI (§7).

### 2.2 Process topology

```mermaid
flowchart LR
  subgraph App["Dubwren.app (ad-hoc signed)"]
    UI["React UI<br/>(WebView)<br/>Web Audio playback"]
    CORE["Rust Core (Tauri)<br/>job queue<br/>process supervisor · project store"]
    ENG["engine (frozen Python sidecar)<br/>analysis · peaks · mix render · mastering · export"]
    FF["ffmpeg / ffprobe<br/>(bundled sidecars)"]
    DEM["separation engine (splitter/, read-only)<br/>python + torch + demucs 4.1 + models"]
  end
  FS[("Project folders<br/>~/Music/Dubwren")]

  UI -- "invoke() / events" --> CORE
  CORE -- "JSON-RPC 2.0 over stdio (NDJSON)" --> ENG
  CORE -- "spawn + parse stderr progress" --> DEM
  ENG -- "decode / probe / resample" --> FF
  CORE --- FS
  ENG --- FS
  UI -- "asset:// (scoped read-only)" --> FS
```

**Rule:** audio never travels over IPC. Every message carries file paths. The UI reads audio files directly through Tauri's asset protocol, scoped read-only to the projects folder and the app cache.

### 2.3 Responsibilities

**Rust core**
- Job queue: one GPU separation job at a time, plus engine jobs (FIFO, cancellable).
- Spawning and killing Demucs in its own process group, and parsing progress.
- Engine sidecar lifecycle: start, health-check (`engine.hello`), restart on crash, stop on app quit.
- Project store: create/open/save `project.json` atomically (write temp file, then rename).
- Settings, logs (rotating, `~/Library/Logs/Dubwren/`), cleanup of orphaned temp folders on launch.

**Python engine (frozen)**
- Import and analysis: ffprobe metadata, decoding to a canonical WAV, BPM estimate, integrated loudness.
- Waveform peak files.
- Offline mix render from `ProjectDocument`, mastering chain, true-peak measurement, final export.
- Prep Presets (§4.8): stem derivation, Prep Preset validation, compiling to ffmpeg filtergraphs, running ffmpeg, linked stem gain, stem export.
- Hybrid Bus render, duck control files and Auto-Match (§4.8.13), with per-sample kernels from the `dsp-kernels` PyO3 extension.
- No PyTorch. It must start in < 1 s.

**React UI**
- Renders Library, Import/Split, Studio (mixer), Master, Export, Settings.
- Real-time playback graph and meters (Web Audio + AudioWorklet).
- Edits the in-memory `ProjectDocument` and debounces saves through core (500 ms).

### 2.4 Why stdio JSON-RPC instead of a FastAPI sidecar

| | stdio JSON-RPC (chosen) | FastAPI on localhost |
|---|---|---|
| Attack surface | None (no socket) | Listening port reachable by any local process; needs a per-launch token plus CORS lockdown |
| Lifecycle | Child dies with parent's pipes | Orphaned servers possible after crashes |
| Port conflicts / firewall prompts | Impossible | Possible |
| Streaming progress | Notifications on stdout | WebSocket/SSE |
| Dev ergonomics | Needs a tiny CLI harness | `curl`-able |

**Compromise:** the engine package exposes both transports. `engine --stdio` (production) and `engine --http 127.0.0.1:8765` (development only, never shipped as enabled). Both call the same handler functions, so testing against HTTP proves the stdio path.

Framing: one JSON object per line, UTF-8. stdout carries **only** protocol messages. All logging goes to stderr, which core forwards to the log file. A stray `print()` must never corrupt the protocol, so the engine's `main` reassigns `sys.stdout` to stderr and writes protocol frames to the original stdout file descriptor.

### 2.5 Frontend stack

- React 19, TypeScript (strict), Vite.
- State: the app's own small stores and hooks (the project document with its undo history is `documentStore.ts`); no state library.
- UI: plain elements and plain CSS with CSS-variable design tokens (§5.4); no component or utility-CSS library.
- Waveforms: a custom Canvas 2D renderer reading precomputed peak files. Don't decode full audio just to draw it.
- Audio: Web Audio API + AudioWorklets (metering, later a loudness meter, and the Hybrid Bus modules from M2.5, running `dsp-kernels` as WASM).
- Tests: Vitest with Testing Library (UI against a mocked `invoke`), Playwright's headless Chromium for the audio graph.

### 2.6 The separation engine inside the app

**Layout** (the bundle's `Contents/Resources/splitter/`, built into `target/splitter/`, read-only at run time):

```
splitter/
  python/        # python-build-standalone 3.12, with the locked packages installed into it
  models/        # HF_HOME: the Hugging Face cache layout, holding the pinned model files
  files.json     # every file and its size
  .stamp         # what the folder was built from
```

**Principles**

1. **The only engine.** The app never searches for, installs, repairs or removes a Python or a model. An engine or models that an earlier version or the user left on the Mac are **never touched or deleted**.
2. **Pinned and checksummed.** `splitter/demucs.json` pins the Python build and every model file (repository, revision, SHA-256); `resources/locks/demucs-4.1.0-macos-arm64.txt` pins every package with hashes. `scripts/fetch-splitter.sh` (`just fetch-splitter`, part of `just bundle`) fetches them from their official sources and **fails on a wrong checksum**. Neither the weights nor the engine is ever committed. torch is 2.15.0: with it the stems are byte-identical to those the earlier app-managed engine made from the current Demucs env.
3. **Read-only at run time.** Byte-code is compiled at build time, and every spawn sets `PYTHONDONTWRITEBYTECODE=1`, `PYTHONSAFEPATH=1`, `PYTHONNOUSERSITE=1`, `PYTHONUNBUFFERED=1`, `PYTORCH_ENABLE_MPS_FALLBACK=1`, `HF_HOME` (the bundle's `models/`), `HF_HUB_OFFLINE=1`, a cleared environment and a `PATH` that puts the bundled ffmpeg first.
4. **Damaged means one clear error.** Before a split, the core checks that every file in `files.json` is there, at its size (Mach-O files have no size there, because signing the app rewrites them), and the SHA-256 of the model's files. A wrong or missing file ends the job with `E_SEP_DAMAGED`: "The separation engine inside Dubwren is damaged. Download Dubwren again and replace the app. Your songs are not affected." Everything else keeps working: existing songs open, mix and export.
5. **No Python on the Mac is used.** `uv` builds the engine and runs the dev DSP engine; it does not ship.

### 2.7 Repository layout & working identifiers

**Repository:** `github.com/raday146/dubwren`, default branch `main`. `SPEC.md` at the root is the single source of truth.

```
dubwren/
├── SPEC.md                    # this document; wins over GLOSSARY.md and ADRs on any conflict
├── GLOSSARY.md                # domain terms
├── docs/adr/                  # architecture decision records (why); SPEC.md says what
├── README.md                  # one paragraph + identifiers table + "see SPEC.md"
├── .gitignore  .gitattributes  .editorconfig     # repository settings
├── Cargo.toml                 # Rust workspace: members src-tauri, crates/*; one shared /target
├── package.json               # root: Tauri CLI + scripts
├── ui/                        # React 19 + TS + Vite (§2.5)
├── src-tauri/                 # Rust core: jobs, supervisor (§2.3)
├── engine/                    # Python engine sidecar, uv project `dubwren_engine` (§2.3–§2.4)
├── crates/dsp-kernels/        # per-sample DSP kernels → WASM + PyO3 (§4.8.13; built in M2.5)
├── contracts/                 # JSON Schemas + generated TS/Pydantic types (§4.5, §4.8.4); dsp/os4x_fir.json; master-presets.json (§4.7.2)
├── resources/                 # shipped or built from: licenses/, locks/, presets/, ir/
├── scripts/                   # dev tooling: fetch sidecar binaries and the separation engine, checks
├── spikes/                    # spike results and the memory check; never shipped
├── tests/fixtures/            # fixture *generators* only; audio is synthesized at test time (§7)
└── .github/workflows/         # CI
```

Never committed: sidecar binaries (`src-tauri/binaries/`, fetched by `scripts/`), user audio, renders and caches. During development, projects live in `./.dev-data/` (git-ignored) instead of `~/Music/Dubwren`.

**Identifiers** (§10 #1):

| Item | Value |
|---|---|
| Product name (`productName`): the name on screen and of the app bundle, `Dubwren.app` | `Dubwren` |
| Bundle identifier (`identifier`) | `io.github.raday146.dubwren` |
| Rust crates | `dubwren` (src-tauri), `dsp-kernels` |
| Python package | `dubwren_engine` |
| UI package | `@dubwren/ui` (private, not published) |

The bundle identifier is **not** `com.dubwren.app`, for two reasons:
- Tauri 2's CLI warns against identifiers ending in `.app`, because it collides with the macOS bundle extension.
- Reverse-DNS identifiers should sit under a namespace you control. `io.github.<user>.<project>` is the usual choice when you don't own a domain.

The identifier also names the app's data folders (`~/Library/Application Support/<identifier>/`). Changing it costs nothing **before the first public build**. Afterwards it orphans user data and breaks signing/update continuity, so settle the final name before the first release.

### 2.8 The splitter interface

A splitting model is used through one adapter. **Switching to another model (SCNet, Spleeter, …) means one new adapter plus its files.** Demucs is the only adapter; tests have a fake one. No plugin system, no choice in the app, no setting.

**An adapter provides:**

| | |
|---|---|
| Name and version | shown on screen; the installed version is part of the `stemsKey` |
| Stems and qualities | the stems of each model, and which model is standard and which High |
| Model files | the files each model needs inside the engine folder, with their checksums; license file under `resources/licenses/` |
| Engine | the interpreter inside the engine folder, its lock file and its build pins (`splitter/<name>.json`) |
| Split | validation of a request, the argument list, extra environment variables, progress from each output line, where the stems are written. The job owns the process, so cancel is the same for every adapter |
| Errors | what a failed run says (`E_SEP_*`) |

**Where it lives:** `src-tauri/src/splitter/` (the `Splitter` trait, `demucs.rs` and `demucs.json`), its lock file under `resources/locks/`, and `scripts/fetch-splitter.sh`, which builds what `demucs.json` pins. The engine is told the standard and high model with each `prep.plan` (`models`), so it holds no model rule of its own.

**Not behind it yet** (each needs a decision before a second adapter exists): the model ids in the project and Prep Preset schemas (a new id is a format change, §4.5); the stored names `demucsVersion` and `demucs` in `separation.json` and export metadata; the built-in presets, which name `htdemucs`.

---

## 3. First start

There is no pre-flight and no onboarding. The app opens on the Library, after the opening animation (§5.3), and a split starts when asked. The only engine check is the one before a split (§2.6, principle 4).

Earlier versions had a setup state machine here (§3.1–§3.9: candidate discovery, probe, binding, installer, consent). It was removed; ADR-0021 says why.

---

## 4. Audio processing pipeline

### 4.1 Stages

```mermaid
flowchart LR
  A["Import<br/>(drag & drop)"] --> B["Analyze<br/>ffprobe · canonical WAV<br/>conformed 44.1 kHz WAV<br/>BPM · LUFS · SHA-256"]
  B --> C["Separate<br/>Demucs subprocess<br/>(cached by key)"]
  C --> D["Prepare<br/>conform SR · peaks files"]
  D --> E["Mix (real-time)<br/>Web Audio graph<br/>from ProjectDocument"]
  E --> F["Master preview<br/>approx. chain in Web Audio<br/>+ exact 30 s preview"]
  F --> G["Render (offline)<br/>engine: mix + master<br/>from the same ProjectDocument"]
  G --> H["Export<br/>24-bit WAV · clean chunks<br/>+ local manifest"]
```

### 4.2 Project folder

```
~/Music/Dubwren/Projects/<slug>-<shortid>/
  project.json                      # ProjectDocument (§4.5)
  source/
    original.<ext>                  # untouched copy of the import
    source.wav                      # canonical: float32, stereo, original SR
    source.44k1.wav                 # conformed source: float32, stereo, 44.1 kHz (a hard link to source.wav when that is already 44.1 kHz)
  stems/
    htdemucs-<flagsHash>/
      drums.wav bass.wav vocals.wav other.wav
      separation.json               # model, demucs version, flags, device, duration, timings
  layers/                           # copies of user-dropped loops/textures
  cache/peaks/<file>.<spp>.peaks    # Float32 min/max pairs
  cache/master/<key>.json           # the gains a whole song's master needs (§4.7.4)
  cache/master/<key>.wav  <key>.npy # a finished song at 44.1 kHz and the loudness of its mix; the three used last (§4.7.3)
  cache/master/<key>-<from>-<to>.wav  # exact previews cut from it, in samples; the two used last
  cache/loudness/source.44k1.loudness.f32   # the loudness lane's curve of the conformed source (§4.4.7)
  renders/previews/  renders/exports/
```

Layers are **copied** into the project so the project stays portable. A setting allows "reference in place" for users with large sample libraries.

### 4.3 Import, analysis & separation

**Import (engine `analyze.importSource`)**
1. Run `ffprobe -v error -show_streams -show_format -of json` to get SR, channels, duration and codec. Reject files over 30 min or with no audio stream.
2. Decode to `source.wav` (float32, keep original SR, mono becomes dual-mono, > 2 channels are downmixed with a warning). Then write the **conformed source** `source.44k1.wav` (float32, stereo, 44.1 kHz) with the engine's polyphase resampler. If the source is already 44.1 kHz, no resampling runs and the file is a hard link to `source.wav`. The conformed source is the one 44.1 kHz reference for everything that is compared with stems: the Demucs input, `prep.derive` (`minus`), the loudness lane, Auto-Match, the M1.5 null test `drums + no_drums − source` and the Spike S2 RMS check.
3. Compute SHA-256 of the *original* file (cache key), integrated loudness (BS.1770, the `pyloudnorm` algorithm or our own port) and true peak.
4. **BPM estimate:** spectral-flux onset envelope (STFT 2048/512) → autocorrelation over the 60–200 BPM lag range → log-normal tempo prior centered near 90 BPM (a lo-fi bias, configurable) → best peak plus half/double alternatives. The result is shown as an **editable estimate** with ½× / 2× buttons and tap-tempo. AI sketches are almost always constant tempo, so one global BPM is enough for MVP.

**Separation runs** (what the planner may run, recorded as `separation.model` + `separation.stemCount`, §4.5)

| Name | Demucs args | Output stems | Notes |
|---|---|---|---|
| *(historical, never run)* Drum Split (2 stems) | `-n htdemucs --two-stems=drums` | `drums`, `no_drums` | Same compute as 4-stem (correction #4). `--other-method add` (4.1+) sums the remaining stems into `no_drums`. |
| Standard (4 stems) | `-n htdemucs` | `drums`, `bass`, `vocals`, `other` | Default |
| *(removed in v1)* Extended (6 stems) | `-n htdemucs_6s` | + `guitar`, `piano` | Never started. Songs that have these stems still open, play, mix and export. |
| *(advanced)* High quality | `-n htdemucs_ft` | 4 | About 4× slower. Bag of 4 models, which affects progress (below). |

> The user picks a **Prep Preset** (§4.8), not a separation run. The preset says which stems it needs, and the planner (§4.8.5) chooses the cheapest separation that provides them, reusing cached stems when possible. Because `--two-stems` costs the same as a full 4-stem run, the planner always runs 4 stems and *derives* `no_drums` itself. The table above describes what the planner may run, not what the user chooses.

**Common args:** `--float32` (no int16 quantization or level surprises while mixing), `--clip-mode none` (below), `-o <tmpdir>`, `--filename "{stem}.{ext}"`, plus device flags from the binding (`-d mps|cuda|cpu`). If MPS auto-selection works reliably in Spike S2, omit `-d` on Apple Silicon.

**`--clip-mode none`** stops Demucs from rescaling stems to avoid clipping. Its default, `rescale`, divides each stem on its own by `max(1.01 × its peak, 1)`, so a stem near full scale is turned down: the stems no longer add up to the source and their balance shifts. Spike S2 measured 0.457 dB lost on an ordinary 0.97-peak clip, against a ±0.5 dB limit; with `none` every clip was within ±0.05 dB. `--float32` output is still hard-clamped to ±1.

**Speed controls** (advanced drawer): `--overlap` (default 0.25; 0.1 is slightly faster), `--shifts` (0 = default; each shift multiplies runtime), `--segment` (whole seconds, at most 7: upstream caps Hybrid Transformer models at 7.8 s and the CLI takes an integer, so `--segment 8` fails). **Lowering `--segment` does not save memory in practice** (measured in Spike S2 on a 4-min track, M2: peak 3.08 GB with and without `--segment 7`, about 7 % slower; `--segment 3` saved no real memory either). The memory is dominated by whole-track tensors.

**Level fidelity check (M1 acceptance):** Demucs's clip handling can rescale outputs to avoid clipping. With `--float32 --clip-mode none` stems are *not* rescaled (confirmed in Spike S2): the RMS of the sum of stems must land within ±0.5 dB of the conformed source's (`source.44k1.wav`) RMS on the test corpus.

**Caching:** `stemsKey = sha256(original) + model + demucsVersion + normalizedFlags`. If `stems/<model>-<flagsHash>/separation.json` exists with the same key, skip separation. Re-separating a track you already split is instant.

**Execution (core)**
- Spawn with `Command::new(python).args(["-m", "demucs.separate", ...])`. Args are passed as an array and never through a shell. The process is put in its own process group so Cancel kills the whole tree.
- **Progress:** Demucs reports progress through tqdm on stderr (`\r`-separated). Parse `(\d+)%\|` per bar. Bag-of-models (`htdemucs_ft`) and `--shifts N` produce several consecutive bars, so overall progress = `(completedBars + current/100) / expectedBars`, where `expectedBars = modelsInBag × max(1, shifts)`. Throttle UI events to 10 Hz.
- **Finish:** check each expected stem file exists and its duration matches the source ±1 sample (via ffprobe), then atomically rename `tmp/<job>` → `stems/<key>/`.
- **Errors:** map stderr patterns to codes. Examples: `MPS backend out of memory` → `E_SEP_OOM` (offer "Retry with lower memory use", which sets `--segment 7`, then CPU. The CPU step is the real fallback, since `--segment` saves no memory (see Speed controls), and it is 3.4× slower and not much lighter, about 2.9 GB against 3.1 GB); a decode failure → `E_SEP_DECODE`. Unknown errors show the last 20 stderr lines behind a "Details" disclosure.
- **One** separation job at a time (GPU memory). Engine jobs (analysis, peaks, renders) run on a separate queue with concurrency 2.

### 4.4 Real-time playback (Web Audio)

#### 4.4.1 Context & loading
- One `AudioContext({ sampleRate: 44100, latencyHint: "playback" })`. The project SR is 44.1 kHz because Demucs outputs at the model rate of 44.1 kHz. 48 kHz is an export option (resampled offline, §4.7).
- Load each stem from `convertFileSrc(path)`, cache `AudioBuffer` by path. Split and Mix read the float32 WAV with `Range` requests straight into an `AudioBuffer`, one file at a time: holding the whole file beside `decodeAudioData`'s copy put a 5-minute, 8-track project over the limit (Spike S1).
- **One cache per project,** shared by Split and Mix. A screen that is left gives up its files, but they stay until the room is needed, and a dropped buffer is written again for the next file of its shape: WebKit frees dropped audio very late, so two separate caches held about 3.2 GB. A file that still sounds or fades out is never dropped. Leaving the project clears the cache.
- **Decode on demand:** the variant each track plays (Raw or Prep) is always decoded, whatever the budget. The other variants are decoded only while all decoded audio stays within **1.0 GB**, least recently used dropped first. Switching to a variant that is not decoded does not stop the sound: the current file keeps playing while the new one decodes (about 150 ms, measured), then the two crossfade at the same playback position. Switching to a decoded variant is immediate. Either way there is no gap and no click. An exact preview (§4.7.3) that another one has replaced is not kept: the next one is written into its buffer.
- **Memory budget:** float32 stereo at 44.1 kHz ≈ 21 MB per minute per track. A 4-minute song with 6 stems + 2 layers ≈ 680 MB. M2 acceptance sets a ceiling (§6) and development builds show "Memory" on Mix (release builds don't). If the M0 spike shows WKWebView can't hold this, the fallback is streaming through an AudioWorklet fed by core (deferred unless needed).

#### 4.4.2 Graph per track

```
AudioBufferSourceNode
  → Gain (trim, dB)
  → BiquadFilter (highpass)   [bypass = frequency 10 Hz]
  → BiquadFilter (lowpass)    [bypass = frequency 22050 Hz]
  → StereoPanner (pan −1..+1)
  → Gain (fader, dB)
  → Gain (mute/solo gate, 0|1 with 10 ms ramps)
  → Meter AudioWorklet (peak + RMS, posts at 30 Hz)
  → stemBus
stemBus + auxBus → masterBus → [preview master chain, §4.7.3] → master meter → destination
```

The meter is a side tap: the gate feeds stemBus directly and also feeds the meter, so a meter that fails to load never silences the track. It measures the same signal as drawn above.

#### 4.4.3 Transport & sync
- **One clock:** `AudioContext.currentTime`. Never `performance.now()` for audio positions.
- **Play from offset `t`:** `when = ctx.currentTime + 0.05`. For each source, call `node.start(when, t)`. All sources share the same `when`, so they are sample-aligned.
- **Pause / seek:** sources are one-shot, so stop them all, record the position, and create new source nodes on resume. Rebuilding is cheap; the buffers are reused.
- **Playhead** = `t + (ctx.currentTime − when)`, read in `requestAnimationFrame`. When the project has a Hybrid Bus (`hybridBus` non-null), subtract its compensation delay D (§4.8.13, H4): what you hear is D samples behind the graph's start. Things drawn from files at timeline time (waveforms, markers, the loudness lane) don't shift.
- **Mute/solo** use `setTargetAtTime(value, now, 0.01)` to avoid clicks. Solo logic: if any track is soloed, gate = soloed ? 1 : 0, otherwise gate = muted ? 0 : 1.

**Stem player (M1.5).** One synced transport (Play/Pause, Stop). There are no per-stem Play buttons.

**Solo and Mute interaction** (on top of the gate formula):

| Action | Result |
|---|---|
| Click **Solo** | Solos only that stem and clears every other solo |
| Click **Solo** on the only soloed stem | Solo off |
| Click **Solo** on a stem soloed together with others | It becomes the only soloed stem |
| **⌘-click Solo** | Adds the stem to the solo set, or removes it |
| Click **Mute** on a soloed stem | Clears its solo and mutes it |
| Click **Solo** on a muted stem | Clears its mute and solos it (this is how the muted drums guide is auditioned) |

A stem is never soloed and muted at once. Mute and Solo set while stopped apply on the next Play.

**Playhead display**
- A vertical playhead on every stem row, positioned from the transport clock (the Playhead formula above; the D rule is unchanged). Each waveform may draw its own line, but at any moment all of them sit at the **same x** on screen.
- The played part of each waveform is drawn in full colour, the unplayed part dimmed (`--unplayed-veil`, §5.4). Nothing is dimmed while the position is at the start (before the first Play, and after Stop).
- Clicking any waveform seeks exactly there. A click never snaps, whether Snap is on or off: Snap applies only to dragging sections and layers. The arrow keys never snap either: they nudge the first-beat marker by ±1 ms and a section's start by 0.1 s.
- A "current / total" time readout sits next to the transport.
- It redraws only while playing (`requestAnimationFrame`).

#### 4.4.4 Aux layers (drum loops, ambience)
- Each layer has `offsetSec` (timeline position), `loop` (bool), optional `loopRegion`, `trimDb` (default −28 dB; the UI suggests a −32 to −24 dB range for ambient beds), plus the same filter/pan as stems.
- Start rule at play position `t`: if `t < offsetSec`, call `start(when + (offsetSec − t), 0)`. Otherwise call `start(when, (t − offsetSec) mod loopLen)` for loops.
- A looping layer plays the **seam-treated loop file** (below), never the raw loop. That file is exactly one period long, so it loops from its start to its end.
- On the timeline, what a loop plays after its clip is drawn too, fainter and up to the end of the song: all repeats in one canvas. Only the clip itself can be dragged, and with Loop off there is nothing after it.
- **A layer ends where the song ends.** The song's length is the length of its stems. A layer, looping or not, that would run past it is cut at that point in playback, and in the offline render (§4.6); nothing extends the timeline. A layer placed wholly after the end makes no sound.
- **Grid:** snapping uses the project BPM and a user-set **first-beat marker** (draggable, nudgeable ±1 ms). Downbeat auto-detection is out of MVP scope.

**Seam treatment** (M2; a first-class requirement, for every looping aux layer). Every loop repeat seam gets a deterministic treatment, so that a loop which doesn't end on a zero crossing never clicks. Here `L` is the loop region's length, `s` its start in the file, `x[0 … L−1]` the region's samples, and `x[s−N+i]` the N file samples just before the region. The ramp length N depends on the mode: **662 samples** (15 ms at 44.1 kHz) for `crossfade`, **220 samples** (5 ms) for `fade`. All ramps are raised-cosine:

```
r(i) = (1 − cos(π·(i+0.5)/N)) / 2,    i = 0 … N−1
```

- **(a) `crossfade` mode**, when at least N samples of audio exist before `s`: the region's last N samples become a crossfade from the tail into the N samples preceding `s`.

  ```
  gout(i) = cos(π/2·r(i))        gin(i) = sin(π/2·r(i))
  y[L−N+i] = x[L−N+i]·gout(i) + x[s−N+i]·gin(i)
  ```

  The head is untouched and the period stays exactly L samples.
- **(b) `fade` mode**, when fewer than 662 samples exist before `s` (including a loop that starts at the file start): a raised-cosine fade-out over the last 220 samples and a raised-cosine fade-in over the first 220 samples (5 ms each; a 1 ms fade-in clicks).

  ```
  y[L−N+i] = x[L−N+i]·(1 − r(i))        y[i] = x[i]·r(i)
  ```

The engine writes the treated loop once (`layer.buildLoop` → `cache/loops/<trackId>-<hash>.loop.wav`, exactly one period; the hash covers the file, the region and the seam settings). Playback, render and the duck control file (§4.8.13) all use this file, so parity holds by construction.

**Seam gates** (M2)
- **Seam:** sine fixtures at 50, 100, 220 and 440 Hz, cut at 12 start phases ((k + 0.5)·30°, k = 0 … 11), each region ending on the far peak (the peak of the sign opposite to its first sample), in both modes: the 2 ms second-difference energy at every seam is ≤ the body median + **12 dB**, in preview and in render, over at least 3 seams. "At a seam" means the largest 2 ms window that touches the mode's N samples either side of it; the body median is taken over the windows outside those spans.
- **The fixtures click:** the same fixtures untreated measure ≥ **+35 dB**.
- **Noise:** a white-noise fixture is ≤ **+6 dB**.
- **Period:** after 64 repeats the loop is still exactly on the grid (0 samples of drift).

#### 4.4.5 Waveforms
The engine writes peak files: little-endian Float32 `[min, max]` pairs at 256, 1024 and 4096 samples per pixel, per channel. The UI picks the level by zoom and draws only the visible canvas region.

- Draw with a plain 2D canvas context, requested with `willReadFrequently` so that it stays software-backed. The GPU-accelerated canvas path left canvases blank in WKWebView.
- The canvas backing store is its CSS size × `devicePixelRatio`.
- Drawing uses a dB display scale with a **−48 dB floor**, so quiet stems stay readable. This is display only: peak files stay linear.

#### 4.4.6 Tempo mismatch (MVP behavior)
If a dropped loop's filename or analysis suggests a BPM ≠ project BPM by more than 1%, show a non-blocking warning with the ratio (in M2 the BPM is read from the **file name only**, as in `break_90bpm`; a file with no BPM in its name gets no warning, and analysing the audio is later) (the Drum Loop slot is stricter and blocks, §4.8.14). Time-stretching is deferred: high-quality stretchers (Rubber Band) are GPL or commercially licensed, so this needs a licensing decision (§10).

#### 4.4.7 Timeline grid, section markers & loudness lane

Arrangement aids for checking pacing, phrasing and how the dynamics and texture develop across the whole track. None of them changes the audio.

- **Interval grid** (`view.grid`): hairlines in the timeline (about 12 % opacity) with labels in the ruler.
  - `bars` (default): every 1, 2, 4, **8** or 16 bars, counted from the first-beat marker at the project BPM. Lines up with musical phrases.
  - `time`: every 5, 10, 15 or 30 s from 0:00, labelled mm:ss. Useful for ambient or loosely timed material where bars mean little.
  - `off`.
- **Section markers** (`sections[]`): named regions (Intro, Verse, Chorus, Bridge, Breakdown, Outro or custom), each with a start time and a color token. A section ends where the next one begins.
  - Add one at the playhead with `⇧M`. Drag to move (it snaps to bars when Snap is on; the arrow keys on the focused handle always move it freely, by 0.1 s, or 1 s with ⇧); double-click to rename; Delete or Backspace on the focused handle removes it (⌘Z brings it back).
  - They appear as a strip above the tracks. Clicking a section selects its range for loop playback. While a section loops, aux layers start again at each lap by the start rule of §4.4.4, from the section's start, so they stay in step with the stems.
- **Loudness lane** (optional, `view.showLoudnessLane`): a short-term loudness curve under the timeline (BS.1770, 3 s window, 100 ms hop), computed by the engine (`analyze.loudnessCurve`) as a small float32 file.
  - It always shows the conformed source (`source.44k1.wav`, §4.3).
  - The section strip shows each section's average short-term loudness (the mean energy of the curve's windows centred inside the section), so drops in energy or texture between sections are visible at a glance. It shows them while the lane is on.
  - The curve of the latest render with its "Stale" badge, and "Bounce 30 s" on a section, come later (§6 Later).

### 4.5 `ProjectDocument` (the shared contract)

Both the Web Audio graph and the engine renderer read this exact document. Values are stored in musical units (dB, Hz, seconds) and never as linear gains.

```ts
type ProjectDocument = {
  schemaVersion: 7;                 // see "Schema versions" below
  id: string;
  name: string;
  sampleRate: 44100;
  bpm: { value: number | null; source: "estimated" | "user"; firstBeatSec: number };   // null until estimated or typed
  source: { path: string; sha256: string; durationSec: number; lufsI: number | null };   // null for silence
  separation: { stemsKey: string; model: "htdemucs" | "htdemucs_6s" | "htdemucs_ft"; stemCount: 4 | 6 } | null;   // stemCount 6 ⇔ model "htdemucs_6s"
  prep: AppliedPrep | null; // §4.8.8
  hybridBus: HybridBus | null; // §4.8.13 (v4)
  sections: Section[];          // §4.4.7 (v3)
  view: {                       // §4.4.7 (v3); view settings saved with the project
    grid: { mode: "bars" | "time" | "off"; bars: 1 | 2 | 4 | 8 | 16; seconds: 5 | 10 | 15 | 30 };
    showLoudnessLane: boolean;
  };
  tracks: Track[];          // stems first, then aux layers
  master: MasterChain | null;   // §4.7 (v5, v6); null: never mastered, so Warm and −14 LUFS
  export: { title: string; artist: string; album?: string; genre?: string; year?: string; track?: string };   // §4.7.5 (v5, v7)
  updatedAt: string;        // ISO 8601
};

type Track = {
  id: string;
  kind: "stem" | "aux";
  name: string;             // "drums", "Rain bed", ...
  file: string;             // project-relative path; for kind "stem" always the unprocessed stem (raw, or derived for e.g. no_drums, §4.8.8)
  variant: "raw" | "prepped";   // which file the mixer plays (§4.8.8)
  preppedFile?: string;     // set when a Prep Preset produced a file for this track
  color: string;            // token name, e.g. "stem.drums"
  trimDb: number;           // −60..+12
  faderDb: number;          // −Infinity..+6 (stored as null for −∞)
  pan: number;              // −1..+1
  hpf: { enabled: boolean; freqHz: number };   // 20..2000
  lpf: { enabled: boolean; freqHz: number };   // 200..20000
  mute: boolean;
  solo: boolean;
  offsetSec: number;        // stems: always 0
  loop: { enabled: boolean; startSec?: number; endSec?: number };
  drumLoop?: DrumLoop;      // §4.8.14 (v4); set only on the drum loop's aux track
};

type Section = { id: string; name: string; startSec: number; color: string };   // ends where the next begins

type MasterChain = {                // v5, shelves v6; ranges in §4.7.2
  presetId: "safe" | "warm" | "vintage";
  presetVersion: string;            // the version of the sound these settings started from
  inputTrimDb: number;
  saturation: { enabled: boolean; type: "tape" | "tube"; driveDb: number; mixPct: number; toneDb: number; autoGain: boolean };
  shelves?: { lowDb: number; lowHz: number; highDb: number; highHz: number };  // absent: flat
  wowFlutter: { enabled: boolean; wowCents: number; wowHz: number; flutterCents: number; flutterHz: number; drift: number };
  stereo: { enabled: boolean; asymDb: number; asymDelaySamples: number; widthPct: number;
            consoleTolerance: { enabled: boolean; amountPct: number; seed: number } };
  gainDrift: { enabled: boolean; depthDb: number; periodSec: number };
  loudnessTarget: null | -16 | -14; // null: "As it is"
  limiter: { ceilingDbtp: number; releaseMs: number };
};
```

**Schema versions** (numbered in milestone order; each migration only adds fields with defaults):

|---|---|---|---|
| v1 | M1 | base document | — |
| v2 | M1.5 | `prep`, `Track.variant`, `Track.preppedFile` (§4.8.8) | `prep: null`, `variant: "raw"` |
| v3 | M2 | `sections`, `view` (§4.4.7) | `sections: []`, grid = 8 bars, loudness lane off |
| v4 | M2.5 | `hybridBus` (§4.8.13), optional `Track.drumLoop` (§4.8.14), whose optional `loopBpm` is not a version of its own | `hybridBus: null`; no `drumLoop`; a `drumLoop` without `loopBpm` stays valid |
| v5 | M3 | `master` settings, `export` title and artist (both were empty objects) | `master: null`, `export: { title: "", artist: "" }` |
| v6 | M3 | `master.shelves`; wobble to 12 ¢, width 70–130 %, movement to 1 dB | nothing changes: saved settings have no shelves and sound as they did |
| v7 | M3 | `export.album`, `genre`, `year`, `track`, each optional | nothing changes: a field that is not there is empty |

The monitor mode (§4.7.6) is deliberately **not** in the document. It's an app preference.

**Migration on disk (from v5).** Opening a song never migrates its file: the document is migrated in memory, and the first save writes the new version. Before that write, core copies the old file next to it (`project.v4.json`, `project.v6.json`; an earlier copy is never overwritten: a different one gets "(2)"). If the copy fails, nothing is written. A core write to a file of an older version (a tempo, a prep run, the drum loop) keeps it a valid file of that version.

**Undo history.** Undo and redo (§5.5) walk document-level snapshots kept in memory for the open project. Switching between Mix and Split does not clear them, so an edit made on Mix can still be undone after a visit to Split. When the core rewrites the project (a Prep run, or a tempo saved by the core), the undo history starts fresh. Closing the project drops the history; it is never saved in `project.json`.

**The file.** Core reads and writes `project.json` (temp file, then rename). A project imported before there were documents gets one built from `source/source.json` and, if it was prepped, `prep-state.json`, which is then removed. A newer or unreadable `project.json` is never overwritten. `updatedAt` is the revision: `project_save` accepts a document only if it is based on the one on disk, so an autosave cannot undo what a prep run or a new tempo wrote meanwhile. The engine checks and migrates the document on `project_open`, which also sets `id` to the folder's name (a copied or renamed project saves into itself). Core checks every `project_save` against the generated JSON Schema (and the `stemCount` rule) and refuses to write an invalid document; it does this itself because the engine answers one call at a time and an autosave must not wait for a prep run.

The JSON Schema lives in `/contracts/project.schema.json` and is generated from the TS types (`/contracts/src/project.ts`). Pydantic models in the engine are generated from the same schema, so the shape can't drift. The engine validates every document it receives (on open and for a render) and rejects unknown `schemaVersion`s. It also enforces `separation.stemCount === 6` if and only if `separation.model === "htdemucs_6s"`, and that every track id the Hybrid Bus names (`members`, `keyTrackId`, `duckTargetIds`, and the keys of `inserts` and `room.sends`) is the id of a track in `tracks`. Core refuses to save a document that breaks either rule.

### 4.6 Preview ↔ render parity rules

The engine re-implements each Web Audio node the mixer uses, so a render sounds like what the user heard.

| Node | Rule both sides follow |
|---|---|
| Gain | `lin = 10^(dB/20)`; −∞ → 0 |
| HPF/LPF | RBJ Audio-EQ-Cookbook biquads as the Web Audio spec defines them. **Note:** for `lowpass`/`highpass`, Web Audio interprets `Q` in **dB**. We fix the UI filters at a Butterworth response: linear Q = 0.7071, i.e. `Q = −3.01 dB` on the node. The engine uses linear 0.7071. |
| StereoPanner (stereo input) | Web Audio spec equal-power law. For `p ≤ 0`: `x = p + 1`, `L = inL + inR·cos(xπ/2)`, `R = inR·sin(xπ/2)`. For `p > 0`: `x = p`, `L = inL·cos(xπ/2)`, `R = inR + inL·sin(xπ/2)`. |
| Summing | Plain float32 sum, no implicit normalization |
| Mute/solo | Same truth table as §4.4.3 (ramps are irrelevant offline) |

Both sides run a disabled filter where §4.4.2 puts it (high-pass at 10 Hz; low-pass at 22 050 Hz, which is transparent). A mono input takes the panner's mono law. The offline mix is as long as the song (its stems): a layer running past the end is cut. With a Hybrid Bus the render also follows §4.8.13 (members through the bus, D on every path, D trimmed), and its length is still the song's.

**Parity test (CI):** render a 10 s fixture project with the engine *and* with `OfflineAudioContext` in headless Chromium. The residual (difference) must be ≤ −60 dBFS RMS. The mastering chain is excluded, because its preview is an approximation by design (§4.7.3).

### 4.7 Mastering chain

#### 4.7.1 Order (offline, authoritative)

```
mix bus (float32, 44.1 kHz)
 → 1 Input trim
 → 2 Saturation (Tape | Tube), 4× oversampled
 → 2b Shelves (low and high), since sounds 2.0.0
 → 3 Wow & Flutter (modulated fractional delay, latency-compensated)
 → 4 Stereo Character (micro L/R asymmetry, width, optional console tolerance)
 → 5 Gain Drift (slow, smoothed ±dB)
 → 6 Resample to export SR (if 48 kHz) — high-quality polyphase
 → 7 Loudness target (optional static gain to target LUFS-I)
 → 8 True-peak limiter, ceiling −1.0 dBTP, 4× oversampled, lookahead
 → 9 Verify: measure LUFS-I + true peak; re-run 8 if over ceiling (max 3×)
 → 10 TPDF dither → 24-bit PCM
 → WAV writer (fmt + data chunks only, plus optional user tags)
```

Resampling (6) happens **before** the limiter. Resampling after limiting can create new inter-sample peaks above the ceiling.

#### 4.7.2 Modules

| Module | Parameters | DSP |
|---|---|---|
| **Saturation** | `type` tape/tube · `driveDb` 0–9 · `mix` 0–100% · `tone` (tape only: HF shelf −3..0 dB @ 10 kHz) · auto gain-compensation | Upsample 4× (polyphase). Tape: `tanh(k·x)/tanh(k)`, symmetric (odd harmonics), plus the HF shelf. Tube: `tanh(k·(x+b)) − tanh(k·b)`, normalized; the bias `b` adds even harmonics. Downsample. Then, for both types, a DC blocker on the saturated signal (below), because a curve that is not symmetric adds a constant offset. Mix with the dry signal. Match output RMS to input RMS when auto gain is on. |
| **Shelves** | `lowDb` 0..+3 @ `lowHz` (200) · `highDb` −9..0 @ `highHz` | The Web Audio `lowshelf` and `highshelf`, the same coefficients in the engine and the live preview, after saturation. A shelf at 0 dB is not run. Settings saved before v6 have none. |
| **Wow & Flutter** | `wowCents` 0–12 @ `wowHz` 0.3–1.0 · `flutterCents` 0–3 @ `flutterHz` 4–10 · `drift` (slight random rate wander) | Delay line `d(t) = D₀ + A·sin(2πft)`, held at 4× the rate (32-tap windowed sinc) and read with cubic (Lagrange) interpolation: read at the song's own rate, treble turns rough as the delay moves. Peak pitch deviation δ = 2πfA, so for a target in cents, `A = (2^(cents/1200) − 1) / (2πf)`. Example: 5 cents at 0.5 Hz gives A ≈ 0.92 ms. Both channels get the same modulation so the image doesn't wobble. Output is shifted by `D₀` to stay sample-aligned with the timeline. |
| **Stereo Character** | `asymDb` 0–0.3 (L/R gain offset) · `asymDelaySamples` 0–3 · `widthPct` 70–130 (M/S) | Tiny gain and sample delay offsets to emulate imperfect analog channels, plus the optional console tolerance below. Guardrail: compute mono-sum correlation, and warn in the UI if correlation drops below 0.3. Mono compatibility is a release requirement: with the values of each Master Preset, the mono sum of this module stays within 0.5 dB of bypass from 20 Hz to 16 kHz. A delay dulls the treble in mono (one sample: about −3 dB at 11 kHz; two: a notch there), so every Master Preset has 0 and it is only in "Show all settings". |
| **Gain Drift** | `depthDb` 0–1 · `periodSec` 4–16 | Low-pass-filtered noise (one-pole, cutoff 1/period) scaled to ±depth, applied as gain. Emulates analog "breathing". |
| **Loudness target** | `off` ("As it is") · `−16` · `−14` LUFS-I; default −14 | Static gain only (no dynamic normalization), applied before the limiter. The Mix check shows the most that the limiter turns the song down, measured over the whole song in the pass that sets the gains (§4.7.4, §4.7.7). |
| **True-peak limiter** | `ceilingDbtp` (default −1.0) · `releaseMs` 50–200 · lookahead 1.5 ms | Feed-forward peak limiter on a 4× oversampled signal. Gain computer: max of \|x\| over the lookahead window; smoothed attack over the lookahead, exponential release. True-peak measurement follows the ITU-R BS.1770 approach (at least 4× oversampling, §4.7.4). |

**Master Presets**, version 2.0.0, approved by ear on 2026-12-28:

| | Safe | Warm | Vintage |
|---|---|---|---|
| Saturation | Tape, 1 dB, 15% | Tape, 2 dB, 50% | Tape, 3 dB, 50% |
| Low shelf @ 200 Hz | 0 dB | +2 dB | +1 dB |
| High shelf | 0 dB (5 kHz) | −4 dB @ 5 kHz | −9 dB @ 3.5 kHz |
| Wow / Flutter | off / off | off / off | 8 ¢ @ 0.6 Hz, no wander / off |
| Stereo Character | 0 dB, 0 smp, 100% | 0 dB, 0 smp, 112% | 0 dB, 0 smp, 75% |
| Gain Drift | off | off | ±0.6 dB / 6 s |
| Limiter | −1.0 dBTP, 100 ms | −1.0 dBTP, 100 ms | −1.0 dBTP, 100 ms |
| Console tolerance | off | off | off |

Version 1.0.0 stays in the app for songs that have it (Safe: tape 1.5 dB, 20%; Warm: tube 3 dB, 35%, wow 2 ¢, width 105%, drift ±0.2 dB; Vintage: tape 5 dB, 50%, tone −1.5 dB, wow 5 ¢ and flutter 1.5 ¢, drift ±0.3 dB, release 150 ms).

**Defaults.** A song that was never mastered uses Warm and −14 LUFS. Opening Master does not write to the project; only a change by the user does. The loudness target is separate from the Master Preset.

**Versions of the sounds.** A Master Preset has a version, and the project stores the id and version its settings started from. The values of every released version stay in the app, so a retuned sound never changes a song: "Changed" compares with the stored version, and a double click on a control goes back to its value there. **"Reset" takes the newest version** of the song's sound and keeps its loudness; a song with an earlier version offers it also unchanged, as "Earlier version". Picking a sound takes its newest version. A song with `master: null` follows the newest Warm.

**Ranges and values the tables leave open** (approved on 2026-12-25 as starting points):

| Value | Range | In the sounds |
|---|---|---|
| `inputTrimDb` | −12..+12 dB | 0 |
| `drift` of wow and flutter | 0..1; 1 lets both rates wander by up to ±20 % | 0.2, 0.2, 0 (Safe, Warm, Vintage) |
| `ceilingDbtp` | −6..−1 dBTP | −1 |
| Wow and flutter in Safe and Warm (off) | | 0 ¢ @ 0.5 Hz, 0.5 ¢ @ 6 Hz: Wobble starts at zero, and its stored flutter comes on with it |
| Gain drift in Safe and Warm (off) | | 0 dB / 8 s |
| Shelves | `lowHz` 100..500, `highHz` 2000..10000 | As in the table of the sounds; a song from before v6 gets 200 and 5000 Hz when a shelf is first turned |
| Tube bias `b` | fixed | 0.15; normalized so that 0 stays 0 and 1 stays 1, like tape |
| Console tolerance (off) | `seed` 0..2³²−1 | 30 %, seed 1 |

The values are data in one file, `/contracts/master-presets.json`, which the UI reads and the engine has a tested copy of. `asymDb` is split between the channels (left up by half, right down by half) and `asymDelaySamples` makes the right channel later. The tone shelf is on the saturated signal, before the mix. The random movements of wow and flutter and of gain drift have fixed seeds, so the same settings always give the same file; gain drift is one-pole noise scaled so that three standard deviations reach the depth, and clamped there.

**DC blocker.** A first-order high-pass at 5 Hz, on the saturated signal, after the downsampling and before the tone shelf and the mix: `y[n] = (x[n] − x[n−1])/(1 + t) + ((1 − t)/(1 + t))·y[n−1]` with `t = tan(π·5/f_s)`. It costs 0.3 dB at 20 Hz on the saturated signal. An offset that is already in the mix is not touched by it. The live preview uses the same step, an `IIRFilterNode` with the same coefficients (§4.7.3).

**Where the loops run.** The limiter, the modulated delay and every other sequential per-sample loop are kernels in `crates/dsp-kernels`, which the engine calls through PyO3 (§4.8.13). There are no per-sample loops in Python.

**Console tolerance (optional, part of Stereo Character, M3).** This models the small component differences between the left and right channels of real analog hardware, for a less sterile, console-like feel. It is **off by default in every Master Preset**. Controls: one toggle, `amount` 0–100 % (30 % when first enabled) and a `seed`.

- **Complementary micro-EQ variance:** three broad bells at 100 Hz, 1 kHz and 8 kHz (Q 0.7). For each band, a seeded deviation d ∈ [−0.25, +0.25] dB × amount is applied as **+d on L and −d on R**. Because the deviations are opposite, the mono sum and the overall tonal balance stay unchanged to first order.
- **Differential phase:** both channels pass through a first-order all-pass with corner frequency 18 kHz × (1 ± δ/2), so the two corners are δ apart, where δ = 0.08 × amount and the sign comes from the seed. Its coefficient is c = (t − 1)/(t + 1) with t = π·f/f_s, not pre-warped: near Nyquist pre-warping would magnify δ, to about 20° at 10 kHz, and break the 0.1 dB guardrail. The difference in phase between the channels stays very small: at 100 % it is about 0.5° at 1 kHz and about 4° at 10 kHz.
- **Deterministic:** the numbers come from mulberry32 (the bells from 100 Hz up, then the sign), which the preview can draw too. The seed is stored in the master settings, so the same project always renders bit-identically. "Re-roll" picks a new seed, which is like switching to a different console.
- **Guardrails:** at amount 100 %, the mono sum's magnitude response stays within 0.1 dB of the bypassed chain from 20 Hz to 16 kHz (M3 acceptance test). The Stereo Character correlation warning still applies.
- **Exact in preview:** it is purely linear, so the live preview uses `BiquadFilterNode` peaking filters and an `IIRFilterNode` all-pass with the same coefficients as the engine.

Like every module in the rack, it is tuned by ear for feel (§0.3).

#### 4.7.3 Mastering preview
- **Live approximation** in Web Audio: `WaveShaperNode` (`oversample: "4x"`) with the same curve formulas, followed by the same DC blocker as an `IIRFilterNode` (§4.7.2); an `AudioWorklet` running the engine's own wow and flutter kernel (WASM, §4.8.13); channel-splitter gains (asymmetry); `DynamicsCompressorNode` as a stand-in limiter. The UI labels it **"Preview limiter, final render is exact."**
- **Exact preview** ("Make exact preview" on screen, or `⌘B`): renders the marked 30 seconds through the real engine chain (target: < 3 s on M1 Pro) and then plays that file. The marker can be dragged. After a change the exact preview is marked old and the live preview plays again. Its gains come from measurements of the whole song and are never guessed. The preview is cut from a finished song that the project keeps (below), so it is sample for sample that part of the finished file, and with the song there its time does not depend on where the marker is: about 0.1 s. The song has to be rendered first, whole and with real progress, after a change of the sound and also for an older sound whose song is no longer kept. The measurements alone, without the song, save only part of that time: 7 s instead of 9 s for a 5-minute song with 8 tracks, 14 s instead of 18 s for 10 minutes. So the 3-second target is met for the three sounds that were used last, and not for older ones.
- **Compare:** "Your mix" and "Mastered" switch without a click, **loudness-matched** so louder doesn't fool the ear. The screen says "Same loudness" only when the match is measured, otherwise "About the same loudness".
- **How the exact preview is cut**. The engine renders the whole finished song at 44.1 kHz (the rate of the player) into `cache/master/`, as an export would, and copies the marked samples out of it as 32-bit float, which holds every 24-bit sample exactly. Rendering only a part could not give the same samples: Room's tail and the limiter's release reach back without a limit. A project keeps the **three** finished songs that were used last, so going back to a sound that was just tried renders nothing, and the two previews that were used last; an older file is removed once the new one is whole. A preview that is still there plays also when its song is gone. A song is 16 MB per minute (79 MB for 5 minutes, 159 MB for 10; three times that at most), plus 11 MB per preview. Only files with the engine's own names are ever removed. The Mix check measures the same file, so whichever of the two runs first, the other one does not render again. An export of the whole song at 44.1 kHz is that same file, so it leaves an APFS clone of itself there: no room on the disk, and nothing that happens to the user's file reaches it. Where the disk cannot clone, or after an export at 48 kHz, the first preview renders once. Measured on an M2 with 8 tracks: a first run takes 9 s for a 5-minute song and 18 s for a 10-minute one (19 s with Room), a later run, or one after such an export, 0.1 s, near the start or the end.
- **Out of date:** a preview belongs to the sound it was made from: the tracks, the Hybrid Bus and the Master settings, without names and colours. Any other sound marks it old at once and an undo makes it ready again, but it only plays again when it is asked for. While it plays, the transport goes round in its 30 seconds; a seek outside them brings back the live preview and the rest of the song.
- **One transport.** The mix, the live preview and the exact preview play side by side, delayed to the same 648 samples (15 ms) behind the mix, and a gate of each decides which is heard. Those samples are what the browser's nodes cost: 192 for the 4× oversampling, 264 for the compressor's look-ahead (both measured; no standard gives the first), and 192 where the modulated delay rests. A new setting builds a second colour chain, lets its filters settle for 150 ms and fades over to it, because curves and `IIRFilterNode`s cannot change without a click.
- **Loudness match:** both sides play as loud as the quieter one, so neither is ever turned up. For the exact preview the match is measured over the same 30 seconds of the mix and of the finished song ("Same loudness"). For the live preview it follows the level meters ("About the same loudness"). The gain before its limiter comes from the measured loudness of the current mix, when an exact preview has one. Until then the meters judge the mix, but it is never taken to be quieter than the song's source (`source.lufsI`): a quiet opening would push the preview far too hard. With tracks on Solo or Mute the preview may then be too quiet, but it is not pushed too hard.
- **How near the live preview is:** the stereo character with console tolerance differs from the engine by less than −60 dBFS RMS (measured −141), saturation by −112 on a steady tone, and the shelves are the same filters. Wow and flutter and gain drift are the engine's own kernels, at the song's own position: the player tells the preview at every start, seek and loop where the song is (a preview that joins a song at 3 s with Vintage is measured −121 dBFS from the engine). With a wandering rate (version 1.0.0 and hand-set values) finding the position walks the song up to there, about 45 ms for 2 minutes and 100 ms for 10, on the audio thread. The limiter is a stand-in.
- **Meters:** the live preview shows peak/RMS and, on the master, correlation (§4.7.6). There is **no live LUFS meter in M2**. Integrated and short-term LUFS, true peak and LRA are shown for the exact preview, of its 30 seconds (engine-computed, M3); of the whole song the Mix check shows integrated loudness and true peak (§4.7.7), and the loudness lane (§4.4.7) shows the loudness of the source and of the latest render.

#### 4.7.4 Render job (`render.master`)
Input: `ProjectDocument` + range (whole song or region) + sample rate. Output: WAV path + `{ lufsI, truePeakDbtp, lra, durationSec, renderMs }`. Streams progress notifications per 5% of processed samples. Renders are chunked (e.g., 10 s blocks with filter state carried across blocks), so memory stays flat for long tracks: with 8 tracks, a 10-minute song needs at most 10 % more peak engine memory than a 5-minute one, and both stay under 1 GB. The same holds for `render.mix`, whose output stays bit-identical to the one before it worked in blocks. Only with Room on, a peak difference of up to −120 dBFS is allowed.

**Gains come from the whole song**, also for a range, so a range has exactly the samples of that part of the full render, dither included. The first render of a song runs the whole song through steps 1–6, sets the static gain (auto gain and loudness target together), and runs the limiter over it until the true peak is under the ceiling, at most 3 times; if that fails there is no file. The two numbers it finds are kept in `cache/master/<key>.json`. The key covers what is heard: the tracks (not their names and colours), the Hybrid Bus, the size and time of change of the audio files, the Master settings, the export rate and a version number of the engine's sound. With them known, a render is one pass from the start of the song to the end of the range. The exact preview needs no such pass while the project keeps the finished song; without it, it renders the whole song (§4.7.3).

**True peak** is looked for at 4× the rate, and at 16× where the signal comes near the limit, because a treble peak can lie up to 0.7 dB above the nearest of four points. Near half the sample rate every meter's filter reads a little differently, so the higher of two filters counts, one of them like that of ffmpeg's `ebur128`. The reported value can therefore be higher than another meter's, not lower. The limiter aims 0.05 dB under the ceiling.

**Meters** use the BS.1770 K-weighting ("DeMan" in pyloudnorm) and count only full windows. `lufsI` elsewhere (§4.3, §4.8.8) keeps pyloudnorm's default filter, which reads a few hundredths of a LU lower, because Auto-Match depends on it. The limiter may take a little off the loudness after the static gain; the measured value is reported, never the target.

#### 4.7.5 Export
- Formats: WAV, 44.1 or 48 kHz, stereo; the finished song also as MP3. The finished song is **24-bit PCM**. The mix without mastering and the stems from the mix are **32-bit float**, because they have no limiter and may go above 0 dBFS (§4.6). The Export screen shows each file's format.
- **Files to choose from:** "Finished song" (on by default), "Mix without mastering" (`render.mix`; it replaces "Bounce hybrid", §4.8.11 step 7) and "Stems from your mix".
- **MP3:** "Also save an MP3" is off by default and belongs to "Finished song"; the WAV is always written with it. 320 kbps at the export's sample rate, encoded from the finished WAV by the bundled ffmpeg (`libmp3lame`), and named as the WAV with `.mp3`. The song details are ID3v2.3 tags; there are no other tags. The stream keeps LAME's `Info` header, which players need to skip the encoder's padding, and LAME's own name is in padding bytes of the frames. An MP3 can raise peaks: the decoded file is measured, its real loudness and true peak are shown, and the screen says so above −1.0 dBTP. The WAV is not changed for it.
- **New files only.** An export never overwrites a file: a second one gets "(2)", then "(3)", each file on its own. The source and the stems are never changed. A cancelled or failed export leaves no half-written file. The files are made in a hidden folder of the export's own, next to where they go; when all files of a song are whole, each takes the first free name in one step of the file system, so two exports at the same moment never get the same one. A song is exported whole or not at all.
- **After a crash:** the app's data keeps a record of each hidden folder (`scratch/`), locked while the folder is in use; the lock goes with the process. At its next start the app removes what a crash left: only a folder that a record names, that no running copy of the app holds, and that has the record's own id inside. The Mix check's render is made the same way. A disk that cannot rename without replacing (exFAT, some file servers) needs two steps: an empty file claims the name first. A crash between the two leaves that empty file; nothing removes it, because it could be the user's.
- **Names:** "Title - Artist.wav", cleaned of characters that Finder or other systems refuse; without them, the song's name. The song's name also stands for a missing title ("Name - Artist"). The mix without mastering is "Title - Artist (Mix).wav". The stems are a folder "Title - Artist (Stems)" with one file per track, named after the track ("Bass.wav").
- **Folder:** the project's `renders/exports/`, or one the user chooses in the app's folder dialog (canonicalized, §8).
- **Tags:** title, artist, album, genre, year and track number, all optional, saved with the song. Only filled fields are written (`INAM`, `IART`, `IPRD`, `IGNR`, `ICRD`, `ITRK`, UTF-8), into every kind of file. Year takes up to 4 digits, track number up to 3. There is no ISRC field and no cover art.
- **After the export** the screen shows loudness and true peak as measured in the written file, for the finished song and the mix. Stems are not measured.
- **Clean by construction:** the engine writes the WAV itself (via `soundfile`/libsndfile) with only `fmt ` and `data` chunks, plus a `LIST/INFO` chunk *only* if the user filled in tags. Nothing is inherited from the source file. If an ffmpeg encode step is ever used, it must pass `-map_metadata -1 -fflags +bitexact -flags:a +bitexact`; otherwise ffmpeg writes its own encoder tag. The M3 acceptance test checks the final file's chunk list.
- **Local manifest:** `renders/exports/<name>.export-manifest.json` records source SHA-256, model, Demucs version, measured LUFS/TP, timestamp, and the full master settings used with the sound's id and version, also when `master` is `null`. It is always in the project folder, also when the audio goes to another one. It is never embedded in the audio. There is one per export of a song, and it lists every file with its kind. The master settings are listed also when only unmastered files were chosen; they apply to the finished song alone.
- **No user commands:** Dubwren never runs user-supplied commands, before or after export (§8). Users who want automation can attach a macOS Folder Action or Shortcuts automation to their export folder.
- **Stems export:** the prep stems moved earlier, to Milestone 1.5 (§4.8.9). M3 adds **stems from the mix**: one file per audible track after its strip (trim, filters, pan, fader) and, for a Hybrid Bus member, after its own inserts and the duck. Room and Glue work on the whole bus, so they are not in these stems; when either is on, the screen says so.
- **Batch export** (M3): the open song plus any other songs. Each song uses its own Master settings and the sample rate chosen on Export. It runs one song after another on the engine queue, continues past individual failures, and ends with a list of what worked and what didn't. A song that can't be exported is disabled and says why: it is not split yet, every track is muted, a file is missing, or its project file cannot be read. A cancel drops the song it is at and those after it; the songs before it stay exported.

#### 4.7.6 Monitoring: mix translation checks

A **monitoring-only** section at the very end of the live playback graph. It is never stored in `ProjectDocument` and never affects renders or exports.

```
masterBus → [preview master chain, §4.7.3] → program meters (peak/RMS, correlation) → Monitor section → destination
```

The meters sit **before** the monitor section, so their readings always describe the real program, whatever mode you're listening in. They are peak/RMS and correlation only: M2 has no live LUFS meter (§4.7.3).

| Mode | Sent to both speakers | What it checks |
|---|---|---|
| **Stereo** (default) | L, R unchanged | Normal listening |
| **Mono** | M = (L + R) / 2 | Phase cancellation and mono compatibility. Anything that thins out or drops away here is out of phase between the channels. |
| **Small Speaker** | M → high-pass 100 Hz (24 dB/oct) → low-pass **4 kHz** or 8 kHz (12 dB/oct; sub-option, default 4 kHz) | Phone, laptop and Auratone-style translation: do the midrange core, vocals, snare and bass harmonics still carry the song? |
| **Side-Only** | S = (L − R) / 2, optional +6 dB | What lives only in the stereo width: reverb tails, wide pads, harsh or "swirly" stereo artifacts |

**Implementation:** `ChannelSplitter` → `GainNode`s → `ChannelMerger` build M and S. Native Butterworth `BiquadFilterNode`s do the Small Speaker band-limiting (Q handling per §4.6). The 24 dB/oct high-pass is two cascaded sections with the 4th-order Butterworth Qs (0.5412 and 1.3066); the 12 dB/oct low-pass is one at Q 0.7071. The program meters tap the master bus, so the correlation meter (L/R correlation, exponentially weighted with a 400 ms time constant) reads the same program whatever the mode. All four paths run in parallel, and switching crossfades their gains over 20 ms with the shared ramp (§4.8.13), which starts 20 ms after the click, so changing modes never clicks. The low-pass moves between 4 and 8 kHz the same way. There is no automatic level compensation: hearing the level change in mono is part of the check. The only exception is Side-Only's optional +6 dB.

**UI:** a segmented control `Stereo | Mono | Small ▾ | Side` next to the correlation meter on the Master screen and in the Mix master strip, with shortcuts `⌥1`–`⌥4`. In any mode other than Stereo, an amber badge ("MONITOR: MONO" and so on) shows by the control, which is always in view on Mix (in Output). Master scrolls, so there the badge also shows in the song's header, which stays in view. Nobody mixes in mono by accident. The mode is an app preference, not saved in projects, and resets to Stereo on launch.

#### 4.7.7 Mix check

A deterministic DSP report. `loop-timing` and `loop-phase` are measured on the mix, everything else on the mastered song. It changes no audio. It runs when the user asks: "Check the song" on Master renders the whole song and then measures it. Once the project has changed since that render the results turn grey and say "Changed since the last check". It needs no network and uses no ML. Measuring a 4-minute song takes ≤ 2 s on M2 with 2 tracks and ≤ 2.5 s with 8, with ≤ 500 MB peak RSS. Its thresholds come from published engineering norms (§0.3); the two of the loop checks from measurements, below.

| `id` | Measure | `values`: `name` (unit) | Warning when |
|---|---|---|---|
| `loudness` | Integrated loudness and true peak | `lufsI` (LUFS), `truePeakDbtp` (dBTP), `reductionDb` (dB: the most the limiter turns the song down; for information) | `truePeakDbtp` > −1.0 (`peak`), or `lufsI` more than 1 LU below the song's loudness target (`quiet`) |
| `stereo-phase` | Bus correlation: mean, and worst 400 ms window | `mean`, `worst` (no unit, `""`) | `worst` < 0 |
| `mono-low-end` | Energy lost below 150 Hz when L and R are summed | `lossDb` (dB) | > 3 |
| `loop-timing` | Residual lag between drum loop and guide transients after alignment (only when a drum loop exists) | `lagMs` (ms) | > 5, when it can be judged |
| `loop-phase` | Low-band (< 150 Hz) correlation between the drum loop and the sum of the other members (only when a drum loop exists) | `correlation` (`""`) | < −0.5 (a flipped loop), when it can be judged |
| `clipping` | Sample and intersample overs | `overs` (count) | any |

```ts
type MixCheckResult = {
  renderId: string;                    // names the render that was measured (see "Out of date")
  checks: {
    id: "loudness" | "stereo-phase" | "mono-low-end" | "loop-timing" | "loop-phase" | "clipping";
    measured: "mix" | "master";        // "mix" for the two loop checks
    values: { name: string; value: number | null; unit: string }[];   // null: nothing to measure
    status: "pass" | "warning" | "unsure" | "info";   // one per check; the last two only for the loop checks
    reasons?: ("peak" | "quiet")[];    // why `loudness` warns
    ranges?: [number, number][];       // [startSec, endSec]
  }[];
};
```

**Details the table leaves open** (M3 wave 2)
- **The render** is the mastered song at 44.1 kHz, as `render.master` gives it, whatever rate is exported. It is the finished song that the project keeps for the exact preview (§4.7.3).
- **Out of date:** `renderId` is a hash of everything the render depends on (the key of §4.7.4) and, with a drum loop, of the tempo and the guide's file, which `loop-timing` compares with. `mix_check_id` gives the id of the document as it is now; a different one means "Changed since the last check". A new name, title or artist does not change it, and an undo brings the old id back.
- **Nothing to measure:** a value is `null` and the check passes (silence; a loop that is the only thing heard).
- `loudness`: with "As it is" there is no target and no `quiet`. The limiter keeps the peak ceiling first, so a song with high, short peaks can end below its target. On screen `quiet` is **"Quieter than your target"**, with the measured and the wanted value. The next step it names: look for a track left on Solo in Mix, or choose a lower target.
- `stereo-phase`: windows of 400 ms, one every 100 ms, as in BS.1770; `mean` is the mean of the windows. Windows under −70 dBFS do not count, because the left and right of dither are unrelated. A window with sound on one side only counts as 0. `ranges` are the windows below 0.
- `mono-low-end`: a 4th-order Butterworth low-pass at 150 Hz, then the energy of (L + R) / 2 against the mean energy of L and R, over the song. At most 100 dB.
- `clipping`: an over is one unbroken stretch in which the level, on a sample or between two, reaches full scale (the highest 24-bit code). `ranges` lists every one.
- **The loop checks** are there when the drum loop is heard; a muted loop is not in the mix.
- `loop-timing`: the comparison of "Auto-align" (§4.8.14) again, for the loop where it is placed: its first 8 bars against the guide's, at lags up to half a beat either way. `lagMs` is the distance to the best match, without a sign. A loop that drifts later in the song does not show. 
- **Can the loop be judged?** Both loop checks have a third and a fourth status, and neither is a warning:
  - `info`: the user placed the loop by hand (`align.method` is `manual`). Its place is a choice, so the numbers are shown as information only. This goes before `unsure`. A loop that was never aligned (`align` is `null`) was not placed by hand.
  - `unsure`, on screen **"Can't tell, trust your ear"**, without the number: the loop and the old drums match too little to say anything, there is no guide, tempo or onset to compare with, or, for `loop-phase`, the loop is more than 5 ms off, because half a wave late looks like a flip.
- **The match** is the normalized cross-correlation (0 to 1) at the lag found, and it must be **at least 0.5**. Measured on the real songs at hand (two of them), 4 bars of a song's own drums match the bars they came from by about 0.5 and 0.71, while a loop from elsewhere stays under it at every bar (highest 0.49, median 0.34 or less). On 720 synthetic pairs on one grid, 99 % of the pairs with the same groove reach 0.5, also with another kit or extra hits. Of all pairs, a wrong lag of more than 5 ms came out in 38 % of those that match by 0.3 to 0.4, 21 % from 0.4 to 0.5, and 5 % from 0.5 up.
- **A flipped loop** correlates **below −0.5**. A loop that has nothing to do with the rest of the mix stays within ±0.08 on the real songs, wherever it is put. A loop with the same kick as the mix gives 0.96 in place, still 0.03 when it is 4.5 ms off, and −0.96 flipped. On a real song, its own drums flipped against a mix that has the same kick give −0.45 when that kick is 6 dB under the mix's low end and −0.71 at the same level. So −0.5 means that loop and mix share a kick and it is upside down. What it misses is a flip that takes little away, because the rest has little of that kick.
- `loop-phase`: the loop and the sum of the other bus members (every other track heard, without a bus) after their strips, inserts and the duck, before Room and Glue, from where the loop comes in. The low-pass is the one of `mono-low-end`.

**UI:** the "Is it ready?" list on Master, one row per check, in plain words with its value. It is empty, with one friendly line, before the first check. A warning says what to do next and can move the playhead to its first range. `loudness` is two rows, the loudness and the peaks; the peaks also say by how much the limiter turns the loudest moments down (`reductionDb`), when it does. `stereo-phase` also shows as a warning when `mean` is under 0.3 (§4.7.2). The list says which results are about the mix and which are about the mastered song. A warning never blocks an export.

There are no other metrics: no HF-band, spectral-flatness or noise-floor scores, and no overall score.

#### 4.7.8 Decided: where the M3 plan met an audio or data rule

Decided by the maintainer on 2026-12-25. Nothing is open.

| # | Point | Decision |
|---|---|---|
| 1 | Bit depth of files without a limiter (§4.6, §4.8.11 step 7) | 32-bit float for "Mix without mastering" and "Stems from your mix", 24-bit for the finished song |
| 2 | "Every export ≤ −1.0 dBTP" (§6 M3) | Applies to finished songs only |
| 3 | What the Mix check measures (§4.7.7) | Loop timing and loop phase on the mix, everything else on the mastered song |
| 4 | ISRC (§0.3) | No field |

### 4.8 Post-separation Prep Presets

**Goal:** turn raw separation output into DAW-ready, mix-ready stems in one step. The user picks a Prep Preset such as *Raw*, *Drum Replacement Prep* or *Lo-Fi Tape Prep*. The app separates (or reuses cached stems), derives any composite stems, runs a light ffmpeg processing chain per stem and writes clean files.

#### 4.8.1 Architectural review & decision

**Verdict: good fit, adopted with five changes.** The ffmpeg binary is already bundled (§2.6), so this adds no new dependency. The work lands mostly in the engine, which already owns ffmpeg calls.

| Concern | Assessment | Decision |
|---|---|---|
| **Prep Preset format** | Raw ffmpeg filter strings in JSON are hard to validate, can't drive a UI form, and are unsafe once Prep Presets become shareable: some ffmpeg filters (`amovie`, `sendcmd`, …) read arbitrary files. | Prep Presets are **typed op lists** (§4.8.4). A versioned **compiler** turns ops into filtergraphs. Only numbers formatted by the compiler ever reach ffmpeg. |
| **Separation coupling** | Tying a Prep Preset to a Demucs run means every Prep Preset change costs a full separation (tens of seconds to minutes). `--two-stems` has the same compute cost as 4 stems anyway (§0.2 #4). | **Decoupled.** Prep Presets *declare* the stems they need. A planner reuses cached separations and derives `no_drums` in the engine. **Changing the Prep Preset never re-runs Demucs.** |
| **Destructive vs derived** | Overwriting raw stems loses the ability to compare or re-prep. | Raw stems are immutable. Prepped files are a separate cache keyed by Prep Preset hash. The mixer toggles **Raw / Prep** per track. |
| **Preview parity** | Processing applied as live mixer effects would need a Web Audio twin of every ffmpeg filter. | Processing is **baked into files**, so the mixer plays the actual result. The preview is exact by construction and needs no parity layer. |
| **Latency** | Demucs dominates total time. Biquad/shelf/soft-clip chains in ffmpeg are expected to run far faster than real time, but that is **not measured yet**. | Prep runs as a follow-up job (2 stems in parallel) and stems become playable as each finishes. M1.5 target: prep of 4 stems × 4 min ≤ 5 s on M1 Pro, confirmed in Spike S5. |
| **Maintainability** | ffmpeg filter syntax and defaults change across versions. | The ffmpeg version is pinned (bundled). There is one op→filter table (§4.8.6) with a **golden test per op** against a numpy reference. `compilerVersion` + ffmpeg version are part of the cache key, so an op fix invalidates stale caches automatically. |
| **Default model** | The proposal uses `htdemucs_ft` as the Raw default. It is about 4× slower than `htdemucs`. | `htdemucs` stays the default. *High quality (`htdemucs_ft`)* is a global toggle for every Prep Preset that needs only 4 stems. It is disabled for Prep Presets that need `htdemucs_6s`, which has no fine-tuned variant (§4.8.5). |

**Changes to the proposed "Drum Replacement Prep" chain.** Three of its four steps don't do what the proposal intends, so they were replaced:

1. **`asetrate` + `aresample` "drift" removed.** This isn't drift: it is a *constant* speed change that shifts pitch **and length** together. For example, `asetrate=44100*1.003,aresample=44100` raises pitch by ~5.2 cents and makes a 4:00 stem **~0.72 s shorter**. At 85 BPM one beat is 0.706 s, so by the end of the song `no_drums` is about **one beat out of sync** with the source, the drums guide and any drum loop layered on top. That breaks the whole hybrid workflow. The schema now **forbids any op that changes duration or tempo** (§4.8.4, invariant I1). If the user wants analog pitch movement, the length-preserving `tapeWobble` op exists (off by default).
2. **Asymmetric L/R EQ removed from the built-in.** Boosting a band on one channel doesn't add width. It *pans that band* toward one side (a 1 dB difference at 3 kHz pulls the 3 kHz content off-center), which moves leads and vocals off-center. Width comes from mid/side balance, which the `width` op provides. Per-channel `peq` is still available for deliberate use.
3. **Metadata-stripping step removed as unnecessary.** Every file the engine writes is clean by construction (§4.7.5), and the ffmpeg runner always passes `-map_metadata -1 -fflags +bitexact -flags:a +bitexact`. There is nothing left to strip.
4. **Added steps that serve the stated goal** of making room for new drums: subsonic high-pass, an optional dip at kick-fundamental frequencies, mono low end, and gentle tape saturation to soften separation artifacts.

These changes also keep the Prep Preset consistent with §0.3: every op is a named musical effect with a musical range.

#### 4.8.2 Data flow

```mermaid
sequenceDiagram
  participant UI
  participant Core as Rust Core
  participant Dem as Demucs (subprocess)
  participant Eng as Engine
  participant FF as ffmpeg (spawned by Engine)

  UI->>Core: prep_plan(projectId, presetId, params, quality)
  Core->>Eng: prep.plan(...)
  Eng-->>Core: PrepPlan {separation: reuse|run, derive[], outputs[], cacheHits[]}
  Core-->>UI: plan (shown as "Reusing stems ✓ · will process 1 stem")
  UI->>Core: prep_run(...)
  alt separation cache miss
    Core->>Dem: separate 4 stems (--float32)
    Dem-->>Core: raw stems (progress via stderr)
  end
  Core->>Eng: prep.derive(stemsDir, derive[])
  Eng-->>Core: derived/no_drums.minus.wav
  Core->>Eng: prep.apply(preset, params, stemsDir, outDir)
  loop each output (2 in parallel)
    Eng->>FF: ffmpeg -i raw -filter_complex <compiled> -c:a pcm_f32le … tmp.wav
    FF-->>Eng: progress (-progress pipe:1)
  end
  Eng->>Eng: linked stem gain (§4.8.7) · write prep.json · atomic rename
  Eng-->>Core: {files, linkedGainDb, presetHash}
  Core-->>UI: job://done → tracks switch to variant "prepped"
```

**Progress weighting** for one combined job: when separation runs, separation 85%, derive 2%, prep 13%. When separation is cached, derive + prep = 100%.

#### 4.8.3 Folder layout (additions to §4.2)

```
stems/htdemucs-<flagsHash>/
  drums.wav bass.wav vocals.wav other.wav        # raw (unchanged, immutable)
  separation.json
  derived/
    no_drums.minus.wav                           # source − drums
    no_drums.add.wav                             # bass + vocals + other (only if requested)
  prep/
    drum-replace-prep@1.0.0-3fa9c2e1/            # <presetId>@<version>-<presetHash[0:8]>
      no_drums.wav  drums.guide.wav
      prep.json                                  # Prep Preset snapshot, params, compiled graphs, ffmpeg version, linkedGainDb, timings
renders/exports/stems/<exportName>/              # §4.8.9
```

#### 4.8.4 Prep Preset schema

Lives at `/contracts/prep-preset.schema.json`, generated from these TS types. Pydantic models in the engine are generated from the same schema.

```ts
type StemName = "drums" | "bass" | "vocals" | "other" | "guitar" | "piano";
type DerivedName = "no_drums" | "no_bass" | "no_vocals" | "no_other";

type PrepPreset = {
  schemaVersion: 1;
  id: string;                 // kebab-case, unique, e.g. "drum-replace-prep"
  version: string;            // semver; bump whenever ops or defaults change
  name: string;
  description: string;
  builtIn: boolean;
  basedOn?: { id: string; version: string };   // set on custom Prep Presets (§4.8.12)
  separation: {
    model: "htdemucs";   // "High quality" toggle swaps htdemucs → htdemucs_ft
    needs: StemName[];                    // raw stems this Prep Preset reads
  };
  derive?: Array<{
    name: DerivedName;
    method: "minus" | "add";              // minus = source − stem (sums back exactly); add = sum of the other stems
  }>;
  outputs: Array<{
    stem: StemName | DerivedName;
    role: "main" | "guide";               // guide = reference track, e.g. original drums for timing
    chain: Op[];                          // [] = pass-through copy
  }>;
  stemLink: { enabled: boolean; maxPeakDbfs: number };   // §4.8.7
  params?: Record<string, ExposedParam>;  // knobs shown in the UI
};

type ExposedParam = {
  label: string;
  // Each target is an RFC 6901 JSON Pointer into the Prep Preset, e.g. "/outputs/0/chain/1/gainDb".
  // One knob can drive several fields; `map` derives each field's value as value*mul + add (numbers only).
  // A boolean knob sets every target (typically ".../enabled" fields) to its value; `map` is ignored.
  targets: Array<{ pointer: string; map?: { mul?: number; add?: number } }>;
  kind: "number" | "boolean" | "enum";
  min?: number; max?: number; step?: number; unit?: "dB" | "Hz" | "%" | "¢";
  options?: string[];
  default: number | boolean | string;
};

type Op =
  | { op: "highpass";  freqHz: number; slope: 12 | 24 }
  | { op: "lowpass";   freqHz: number; slope: 12 | 24 }
  | { op: "shelf";     kind: "low" | "high"; freqHz: number; gainDb: number }
  | { op: "peq";       freqHz: number; q: number; gainDb: number; channels: "both" | "left" | "right" }
  | { op: "gain";      db: number }
  | { op: "saturate";  driveDb: number; mixPct: number }
  | { op: "monoBass";  belowHz: number }
  | { op: "width";     pct: number }
  | { op: "tapeWobble"; wowCents: number; wowHz: number };
// Every op also accepts `enabled?: boolean` (default true). A boolean ExposedParam targets
// "/outputs/<i>/chain/<j>/enabled", so a knob can switch a step on or off without changing the list.
```

**Terms** (GLOSSARY.md): an **op** is a type in this closed vocabulary; a **step** is one configured op in an output's `chain`; a **knob** is an `ExposedParam`.

**Invariants** (enforced by the validator and by tests):

- **I1 Time-preserving.** Every op must keep length and timing sample-exact. No resampling, tempo or speed ops exist in the vocabulary. Output length = input length, ±0 samples (tested).
- **I2 Closed vocabulary.** Unknown `op` values, extra fields or out-of-range values are **rejected** with the JSON path of the field. Values are never silently clamped.
- **I3 No free text to ffmpeg.** The compiler emits only filter names from its own table and numbers formatted as `%.6g`.
- **I4 Raw is immutable.** Prep never writes into the raw stems folder.
- **I5 Stems stay balanced.** No per-stem normalization. The only level change outside the ops is the shared linked gain (§4.8.7).
- **I6 Structure lock for custom Prep Presets (v1).** A Prep Preset with `basedOn` must have the same `separation`, the same `derive` names, the same `outputs` (stem and role) and the same op types in the same order as its parent. Only field values and `enabled` flags may differ (§4.8.12).

**Prep Preset hash:** `presetHash = sha256(JCS(resolvedPreset) + compilerVersion + ffmpegVersion)`, where `resolvedPreset` is the Prep Preset with the user's parameter values applied, and JCS is RFC 8785 canonical JSON. This hash names the cache folder.

#### 4.8.5 Planner

`prep.plan` is a pure function of (project state, Prep Preset, params, quality). It returns:

```json
{
  "separation": { "action": "reuse", "stemsKey": "a91c…", "model": "htdemucs" },
  "derive":   [ { "name": "no_drums", "method": "minus", "cached": false } ],
  "outputs":  [ { "stem": "no_drums", "role": "main", "cached": false },
                { "stem": "drums", "role": "guide", "cached": true } ],
  "estimatedSec": 6
}
```

Rules:
- `needs ⊆ {drums,bass,vocals,other}` → `htdemucs`, `stemCount: 4`. The quality toggle swaps `htdemucs` for `htdemucs_ft`. No preset may need `guitar` or `piano`.
- If a cached separation covers `needs`, reuse it, even if it came from a different Prep Preset, subject to:
  - a `standard` request may reuse `htdemucs` or `htdemucs_ft` stems;
  - a `high` request reuses only `htdemucs_ft` stems, never `htdemucs`;
  - a 6-stem separation, made by an older version, is never reused (its `other` excludes guitar and piano, so it is a different stem).
- Speed controls narrow reuse (§4.3): when the user has set `overlap` or `shifts`, only stems made with those values are reused; a value the user never set is not compared. Among reusable separations, the one the project's current stems came from wins. The plan also returns `separation.current: { overlap, shifts }`, what made the current stems.
- `minus` derivation needs only the source and the named stem. `add` needs all other stems of the model.
- Outputs whose `presetHash` folder already holds a complete file with a valid `prep.json` are cached and skipped.

#### 4.8.6 Op → ffmpeg compilation table

Exact syntax is verified against the bundled ffmpeg build in Spike S5 and pinned by golden tests. Entries marked ⚠ depend on build options or need a mapping that hasn't been worked out yet.

| Op | Range | Compiles to | Notes |
|---|---|---|---|
| `highpass` | 20–1000 Hz; slope 12/24 | `highpass=f={f}:p=2` (×2 for 24 dB/oct) | Butterworth (Q 0.707) |
| `lowpass` | 1000–20000 Hz; slope 12/24 | `lowpass=f={f}:p=2` (×2 for 24) | |
| `shelf` | 20–16000 Hz; ±6 dB | `lowshelf=f={f}:g={g}` / `highshelf=f={f}:g={g}` | |
| `peq` | 20–16000 Hz; Q 0.3–4; ±6 dB | `equalizer=f={f}:t=q:w={q}:g={g}` (+ channel selection for left/right) | ⚠ per-channel selection: use the filter's channel option if the build supports it, otherwise a `channelsplit` → filter → `join` subgraph |
| `gain` | −24…+6 dB | `volume={db}dB` | |
| `saturate` | drive 0–9 dB; mix 0–100% | `asplit` → wet: `volume=+{drive}dB,asoftclip=type=tanh:oversample=4,volume=-{drive}dB` → `amix` (dry/wet weights, normalization off) | ⚠ `oversample` and `amix` normalization options depend on ffmpeg version; verify in S5. The numpy reference uses the same tanh curve as the master chain's tape mode (§4.7.2). |
| `monoBass` | 60–200 Hz | M/S subgraph: split to Mid=(L+R)/2 and Side=(L−R)/2 via `pan`; `highpass=f={hz}` on Side only; rebuild L=M+S, R=M−S | Leaves the mid untouched, so there's no crossover notch. Keeps the low end centered for new kick and bass. |
| `width` | 0–150% | `extrastereo=m={pct/100}:c=false` | 100% = unchanged |
| `tapeWobble` | 0–6 ¢ at 0.3–1.0 Hz | `vibrato=f={hz}:d={depth}` | ⚠ the cents → `d` mapping must be derived and tested in S5. Length-preserving. Off in all built-ins. |
| any op with `enabled: false` | — | (omitted from the graph) | |

**Graph assembly:** chains made only of 1-in/1-out ops become a comma-separated `-af` string. If a chain has any graph op (`saturate`, `monoBass`, per-channel `peq`), the compiler emits `-filter_complex` with generated labels (`[a0]`, `[a1]`, …).

**ffmpeg invocation** (arguments as an array, never a shell string):

```
ffmpeg -nostdin -hide_banner -v error -progress pipe:1
       -i <input.wav> [-af <chain> | -filter_complex <graph> -map [out]]
       -c:a pcm_f32le -map_metadata -1 -fflags +bitexact -flags:a +bitexact
       -y <outDir>/.tmp-<stem>.wav
```

Intermediates are **float32** (no clipping between stages). Progress comes from `out_time_us` in `-progress` output divided by the input duration. On success: verify length = input length, then rename atomically.

#### 4.8.7 Linked stem gain

After all outputs are processed, the engine measures the maximum sample peak across **all** `main` outputs of the set. If it exceeds `maxPeakDbfs` (default −0.3 dBFS), it applies **one common gain** to every output so they all fit, and records `linkedGainDb` in `prep.json`. Relative balance between stems is preserved, so the prepped stems still add up to a mix with the original proportions. Guide outputs get the same gain so they stay level-comparable.

#### 4.8.8 Mixer integration (`ProjectDocument` v2)

```ts
type AppliedPrep = {
  presetId: string;
  presetVersion: string;
  presetHash: string;
  params: Record<string, number | boolean | string>;
  quality: "standard" | "high";
};
```

- After a prep job, stem tracks get `preppedFile` and switch to `variant: "prepped"`. Derived outputs such as `no_drums` become new stem tracks. For a derived stem track, `file` = `stems/<key>/derived/no_drums.<method>.wav`, and the Raw side of the toggle plays it. Guide outputs come in **muted**, labeled "guide".
- **Raw / Prep toggle** per channel strip: a switch with no re-render, and no gap or click (the memory rule is in §4.4.1: a variant that is not decoded yet keeps the old one playing and crossfades in). Holding `⌥` while toggling A/B-compares at matched loudness (the engine stores each file's integrated loudness in `prep.json`: each `files` entry is `{ file, lufsI, raw: { file, lufsI } }`, `file` relative to the prep folder and `raw.file` to the stems folder, `lufsI` null for silence; `schemaVersion` 2).
- **Migration v1 → v2:** add `prep: null` and `variant: "raw"` to every track. The engine and UI both refuse documents with a `schemaVersion` newer than they know.

#### 4.8.9 Stem export

- Choose outputs (main and/or guide, optionally raw stems too), format (**24-bit PCM** with TPDF dither, or **32-bit float** for DAWs), sample rate (source / 44.1 / 48 kHz; resampling uses the engine's polyphase resampler), and a naming template (default `{project}_{stem}_{preset}.wav`).
- Files are written by the engine's clean WAV writer (§4.7.5). A `stems.export-manifest.json` is saved alongside (Prep Preset snapshot, hash, linked gain, source SHA-256, Demucs version). It stays local and is never embedded.
- After export: "Show in Finder".

#### 4.8.10 Built-in Prep Presets (v1)

**1. Raw Stems** (`raw@1.0.0`): `needs: [drums,bass,vocals,other]`, every output a pass-through, `stemLink.enabled: false`. The quality toggle picks `htdemucs_ft`.

**1b. Raw Stems (6)** (`raw-6@1.0.0`): removed in v1. A song made with it keeps its stems, and its screens name it "Split into six". Split's main button on such a song is "Continue to Mix" until another choice is picked.

**2. Drum Replacement Prep** (`drum-replace-prep@1.0.0`)

```json
{
  "schemaVersion": 1,
  "id": "drum-replace-prep",
  "version": "1.0.0",
  "name": "Drum Replacement Prep",
  "description": "Removes the AI drums and prepares the rest of the track for your own drums.",
  "builtIn": true,
  "separation": { "model": "htdemucs", "needs": ["drums"] },
  "derive": [ { "name": "no_drums", "method": "minus" } ],
  "outputs": [
    { "stem": "no_drums", "role": "main", "chain": [
      { "op": "highpass", "freqHz": 30, "slope": 24 },
      { "op": "peq", "freqHz": 70, "q": 1.0, "gainDb": -2.0, "channels": "both" },
      { "op": "monoBass", "belowHz": 120 },
      { "op": "saturate", "driveDb": 1.5, "mixPct": 20 }
    ]},
    { "stem": "drums", "role": "guide", "chain": [] }
  ],
  "stemLink": { "enabled": true, "maxPeakDbfs": -0.3 },
  "params": {
    "method":   { "label": "No-drums source", "targets": [{ "pointer": "/derive/0/method" }], "kind": "enum", "options": ["minus", "add"], "default": "minus" },
    "kickRoom": { "label": "Room for kick", "targets": [{ "pointer": "/outputs/0/chain/1/gainDb" }], "kind": "number", "min": -6, "max": 0, "step": 0.5, "unit": "dB", "default": -2.0 },
    "monoBelow":{ "label": "Mono bass below", "targets": [{ "pointer": "/outputs/0/chain/2/belowHz" }], "kind": "number", "min": 60, "max": 200, "step": 5, "unit": "Hz", "default": 120 },
    "warmth":   { "label": "Tape warmth", "targets": [{ "pointer": "/outputs/0/chain/3/mixPct" }], "kind": "number", "min": 0, "max": 60, "step": 5, "unit": "%", "default": 20 }
  }
}
```

**Why `minus` is the default:** `no_drums = source − drums` means `no_drums + drums` reproduces the source *exactly* (to float32 rounding). Nothing harmonic is lost to separation artifacts. The trade-off is that any drum energy Demucs missed stays in `no_drums`. `add` (sum of bass + vocals + other) removes more drum bleed but carries every stem's separation artifacts.

**Decision:** `minus` stays the default. "Sum of stems" stays available as the `method` toggle, and the helper copy recommends it for tracks with heavy cymbal or hi-hat bleed: *"Original − drums keeps the music exactly as it was. Try Sum of stems if you still hear cymbals."*

**3. Lo-Fi Tape Prep** (`lofi-tape-prep@1.0.0`): `needs: [drums,bass,vocals,other]`.

| Stem | Default chain |
|---|---|
| `drums` | `lowpass 12 kHz/12` · `saturate 2 dB, 30%`. **Both steps `enabled: false` by default** (pass-through), switched on together by the "Drum tape character" toggle |
| `bass` | `highpass 30 Hz/24` · `saturate 1.5 dB, 20%` |
| `other` | `lowpass 9 kHz/12` · `shelf high 6 kHz −1.5 dB` · `saturate 1.5 dB, 25%` |
| `vocals` | `lowpass 11 kHz/12`, **`enabled: false` by default** (pass-through) |

Exposed params: "Roll-off" (one knob, **6–15 kHz**, that sets the `other` lowpass directly, the `drums` lowpass via `map: { mul: 1.33 }` and the `vocals` lowpass via `map: { mul: 1.22 }`), "Warmth" (saturation mix), "Drum tape character" (boolean, **default off**: targets both drum steps' `enabled`), "Include vocals in roll-off" (boolean, default off: targets only the vocals step's `enabled`).

The knob stops at 15 kHz because 15 × 1.33 ≈ 19.95 kHz is the highest drum lowpass inside the `lowpass` range (§4.8.6, max 20 kHz). At 16 kHz the drums step would be out of range, and I2 rejects out-of-range values rather than clamping them.

**Decision:** no "Tape wobble" knob. Wobble on only some stems detunes them against the vocals, and the master Wow & Flutter (§4.7) covers the whole mix. The `tapeWobble` op stays in the vocabulary.

**Decision:** drums stay untouched by default. Producers often layer crisp one-shots or want full transients before their own bus compression. The roll-off knob still moves the drum lowpass, so turning on "Drum tape character" gives a result consistent with the rest of the Prep Preset.

> Ranges and defaults are starting points, to be tuned by ear on the test corpus in M1.5. They aren't finished sound design.

#### 4.8.11 Phase 2: Drop-in Drum Layer → hybrid bounce (Milestone 2.5)

This is **not a Prep Preset op**. It is a workflow built on the M2 mixer, which already has layers, alignment and `render.mix`. Building a separate ffmpeg `amix` path would duplicate the renderer.

1. The user drops a drum loop on the Drum Replacement result.
2. **Tempo check:** estimate the loop's BPM (§4.3 estimator). If it differs from the project BPM by more than 1%, block with a clear message. Time-stretching is still an open question (§10 #2).
3. **Bar length:** round the loop length to whole bars at project BPM. Warn if it is more than 2% off from a whole bar.
4. **Auto-align:** cross-correlate the loop's onset envelope (tiled to 8 bars) against the **guide** (the file currently selected by the guide track's variant, §4.8.13) within ±1 beat of the first-beat marker. The best lag, after beat aliases are resolved (§4.8.14), gives `offsetSec`. Keep the top-3 lags as one-click alternatives, plus manual nudge. The guide stem is the timing reference the proposal was missing: it tells us exactly where the original groove sits.
5. The app creates the layer as an aux track (`loop: true`, `trimDb` default −6 dB), keeps the guide muted, and creates the Hybrid Bus with its defaults (§4.8.13) in the same write, so that undo takes both back. A project whose loop was loaded before there was a bus gets one with `hybrid_bus_create`.
6. Run **Auto-Match** (§4.8.13), which configures the Hybrid Bus (loudness, tone, bandwidth, ducking, room, glue) and reports any swing mismatch.
7. **Export** the result (§4.7.5): the finished song, or "Mix without mastering", which is `render.mix` of the whole project as saved, Hybrid Bus included. It replaced M2.5's "Bounce hybrid". The files that button made stay where they are, in `renders/exports/hybrid/`.

Acceptance (M2.5): on a synthetic fixture with a known offset, auto-align lands within ±2 ms; on real material, the user accepts the first suggestion in ≥ 80% of test cases (internal listening test).

UI, states and A/B: §4.8.14. Seam treatment: §4.4.4.

#### 4.8.12 Custom Prep Presets (v1 scope, Milestone 1.5)

**Decision:** v1 lets the user tweak values and save the result. Adding, removing and reordering steps comes later.

**What the user can change**
- The exposed knobs (as before).
- **"All step settings"** (an expander under the knobs): every typed step of every output, with each numeric field as a slider limited to the schema range (§4.8.6), plus an on/off switch per step. Fields with fixed choices (`slope`, `kind`, `channels`) appear as segmented controls.
- **Not in v1:** adding, removing or reordering steps, changing which stems a Prep Preset needs or outputs, or editing raw JSON.

`PresetValues` (sent by the UI) = `{ params: Record<string, number|boolean|string>; steps: Record<string /* JSON Pointer */, number|boolean|string> }`. The engine applies both onto the parent, then validates.

**Saving**
- "Save as Custom…" (§5.3) asks for a name and writes a full copy of the resolved Prep Preset:
  - `id` = `custom-<slug>` (a numeric suffix is added if the id is taken), `version` = `1.0.0`, `builtIn: false`, `basedOn: { id, version }` of the parent.
  - The current values become the copy's step values and its knob `default`s.
- Location: `~/Library/Application Support/<bundle-id>/presets/<id>.json`, written atomically. One file per Prep Preset, pretty-printed, so it is diffable and easy to back up.
- Saving over an existing custom Prep Preset (same name) asks to confirm, then bumps its patch version (`1.0.1`), which changes its `presetHash` and so its cache folder.
- Rename and Delete are buttons on the Prep Preset's card. Deleting a Prep Preset never deletes prepped files that projects still use; those stay in each project's cache.

**Loading & safety**
- On launch and on every save, each file is checked by `prep.validate`: schema, ranges (I2), and the structure lock against its parent (I6). An invalid file is listed as "Couldn't load: <reason>" with "Reveal in Finder" and is never applied.
- A custom Prep Preset is a **full snapshot**, so it doesn't change when its parent built-in gets a new version. If the parent's structure changes, the custom Prep Preset keeps working on its own (I6 is checked against the parent version recorded in `basedOn`, which ships with the app as long as any custom Prep Preset references it). The card shows "Based on Replace the drums 1.0.0 · newer version available" as information only.
- Import/export of `.stemprep.json` files to share Prep Presets is deferred. Because Prep Presets are data in a closed vocabulary (§8), adding it later needs only a file picker plus `prep.validate`.

#### 4.8.13 Hybrid Bus & Auto-Match (Milestone 2.5)

**Goal:** make a drop-in drum loop and the phase-subtracted `no_drums` stem sound like one record, with one click and no DAW. This is **mixer-stage** processing, not a Prep Preset. Prep steps are per stem: one input, one output, baked with ffmpeg. Every module here either needs two signals (ducking is keyed by the new kick) or acts on a sum (room, glue). It also has to follow the loop live while the user moves it.

**Principles**

- **H1 Twin implementation, one algorithm.** Every module has a numpy reference in the engine and an AudioWorklet implementation for live playback, written from the same pseudo-spec below. Parity: preview vs render ≤ −60 dBFS RMS residual, per module and for the whole bus. Web Audio's `DynamicsCompressorNode` and `WaveShaperNode` oversampling are **not** used here: their algorithms are browser-defined, and they have no sidechain input.
- **H2 Precompute what can be precomputed.** The drum loop is a known file, so its sidechain envelope is computed once by the engine and stored as a **control file** (float32 mono WAV). In Web Audio, an `AudioBufferSourceNode` plays it straight into a `GainNode.gain` AudioParam. Preview and render use the same samples, so this part is exact by construction.
- **H3 Auto-Match writes knobs; nothing is hidden.** Auto-Match is an analysis job that writes ordinary, editable values into `ProjectDocument`. It is deterministic and idempotent, its result is one undo step, and it never overwrites a value the user has edited (unless they choose "Reset & Match"). Edited values are listed in `touched` as root-relative JSON Pointers, which may include the key track's `/tracks/<keyTrackId>/offsetSec` and `/tracks/<id>/drumLoop/nudgeMs` (§4.8.14).
- **H4 Constant, fully compensated latency D; zero net offset in renders.** `sat` oversampling uses a linear-phase FIR with an integer delay of D base-rate samples. Every path into the master sum carries exactly D (placement below), so all paths stay sample-aligned, and the engine trims D leading samples from every render. D applies whenever `hybridBus` is non-null, whatever is enabled, so toggling the bus or a module never shifts timing. Projects without a bus have no D. Apart from that, look-ahead exists only in the precomputed duck curve (§H2). The glue compressor has no look-ahead in v1. (ADR-0020)
- **H5 Bypass is exact.** Bus disabled, or every module bypassed, gives the M2 mix with ≤ −120 dBFS residual, compared after the D trim.

**Signal flow**

```
                       ┌──────────────── per-member inserts ────────────────┐
drum loop (key track) ─► bandwidth LPF ─► tone shelves ─► auto gain + balance ─► sat slot (D) ┐
no_drums (duck target) ─► low-band duck  y = x − (1 − g(t))·LP(x) ─────────────► sat slot (D) ┤
ambience bed(s) ─────────────────────────────────────────────────────────────────► sat slot (D) ┤
      sends (per member, dB) ─► Room: ConvolverNode / FFT convolution (shared IR) ─► return ──┤
                                                                     Σ hybrid bus ─► Glue ─► masterBus
Tracks not listed in `members` keep the M2 route (stemBus → D-delay → masterBus).
```

**Latency compensation D** (H4, ADR-0020)

- Every member path ends in a **sat slot** that delays it by D, whether `sat` is enabled, bypassed or absent from `inserts`. When `sat` is on, its dry path is delayed by D inside the module, so dry and wet stay aligned.
- On a duck target the duck comes **before** the sat slot. The duck and its control file therefore run on undelayed audio and keep the aux-layer scheduling (§4.4.4) unchanged.
- Tracks outside `members` get an integer D-sample delay worklet immediately before `masterBus` (not a `DelayNode`, whose fractional delay time isn't guaranteed to land on whole samples).
- Room sends are taken after each member's sat slot, so every room input carries D and the return arrives aligned.
- The engine uses the same placement and trims D leading samples from every render. The playhead subtracts D (§4.4.3); the loudness lane doesn't, because it is drawn from the conformed source, which never passes through the bus.

**Modules**

| Module | Parameters (range, default) | Algorithm (identical in worklet and numpy) |
|---|---|---|
| `bandwidth` (insert, key track) | `freqHz` 8–20 kHz or `null`; `slope` 12/24 (24) | RBJ lowpass biquad(s), Butterworth, same formulas as §4.6. Uses the native `BiquadFilterNode`, which is already covered by M2 parity. |
| `tone` (insert, key track) | `lowGainDb` ±3 @ 150 Hz; `highGainDb` ±3 @ 5 kHz | Low/high shelves using the Web Audio spec's shelf formulas (native `BiquadFilterNode`; the engine implements the same formulas) |
| `autoGain` + `balance` (insert, key track) | `autoGainDb` ±12 (written by Auto-Match); `balanceDb` ±6 (user, 0) | Static gain |
| `sat` (insert, any member) | `driveDb` 0–6 (1.5); `mixPct` 0–60 (20) | Same tanh curve as the `saturate` prep step and the master chain's tape mode. 4× oversampling with a **linear-phase half-band FIR** (shared coefficients in `/contracts/dsp/os4x_fir.json`; not minimum-phase) and an integer total delay of D base-rate samples; the dry path is delayed by D inside the module (H4). Run in the worklet; the browser's built-in WaveShaper oversampler is not used. |
| `duck` (duck targets) | `depthDb` 0–4 (1.5); `crossoverHz` 80–250 (150); `releaseMs` 40–400 (120); `lookaheadMs` 0–10 (5) | **Subtractive split:** `y = x − (1 − g(t))·LP(x)`, where LP = Linkwitz-Riley 4th order (two cascaded Butterworth biquads). With `g ≡ 1` (no duck), `y = x` exactly, so there is no crossover coloration. `g(t)` comes from the control file below. |
| `room` (send/return) | `irId` `small-room-a` / `small-room-b` / `booth`; per-member `sendDb` (−∞…0; −18 for key and duck target); `returnDb` (0) | Convolution with a 2-channel IR, per-channel (L⊛IR_L, R⊛IR_R). Web Audio: `ConvolverNode`, `normalize=false`, IR pre-normalized at build time. Engine: FFT convolution with the same IR samples. ⚠ Confirm in the parity test that the browser's stereo channel mapping and output alignment match this definition. |
| `glue` (bus) | `thresholdDb` −40…0 (Auto-Match); `ratio` 1.5–4 (2); `kneeDb` 0–12 (6); `attackMs` 5–50 (20); `releaseMs` 50–600 (200); `makeupDb` 0–6 (Auto-Match); `mixPct` 0–100 (100) | Feed-forward, stereo-linked (`max(|L|,|R|)`), log-domain soft-knee gain computer with smooth branching attack/release (the Giannoulis–Massberg–Reiss 2012 design). State in float64, output float32. No look-ahead. **`mixPct` is parallel compression:** with `m = mixPct / 100`, `out = (1 − m)·dry + m·wet`, where `dry` is the bus sum itself (no delay, since glue adds no latency) and `wet` is the compressor's output including `makeupDb`. At `m = 0` the kernel is skipped, so the output is the sum exactly (H5). |

**Duck control file (engine `hybrid.buildControl`)**

1. Key signal = the seam-treated loop file (§4.4.4), mono sum, LR4 lowpass at 120 Hz (the kick band; no kick isolation needed).
2. Peak envelope follower: attack 2 ms, release `releaseMs`. Run over **two concatenated loop periods** and keep the second, so the release tail wraps correctly at the loop seam.
3. Normalize by the 99th percentile and clip to [0, 1], giving `e(t)`. Then `g(t) = 10^(−depthDb·e(t)/20)`, and the file stores the control curve `c(t) = 1 − g(t)`.
4. Shift `c(t)` earlier by `lookaheadMs` (circularly within the loop period).
5. Write `cache/control/<trackId>-<hash>.duck.wav` (float32 mono, 44.1 kHz, exactly one loop period long). `hash` covers the loop file, loop region and duck parameters.
6. Playback uses **the same scheduling code path as the aux layer** (§4.4.4): same offset, same loop points, started with the same `when`. So the curve can't drift from the loop.

**Per-sample kernels.** The envelope follower and the glue compressor are sequential, per-sample loops: too slow in pure Python and error-prone to write twice. **Decided (Spike S6, 2026-12-22):** a small Rust crate `dsp-kernels`, compiled to WASM for the AudioWorklet and to a native Python extension (PyO3/maturin) for the engine. One source of truth, so parity comes for free. S6 ran both kernels on 8 stereo tracks in the macOS webview: WebAssembly runs inside the AudioWorklet, and the output matched the PyO3 build bit for bit, with the platform libm and with the `libm` crate. Build both targets with the `libm` crate, so the same code runs on every OS and CPU. The JS-worklet fallback is not needed.

**CPU of the real bus (measured 2026-12-24, M2, not the M1 Pro of the criterion).** In the packaged app, playing 8 tracks for 10 minutes with every module on, the webview and GPU processes used 80.7 % of one core, against 50.2 % for the same tracks without a bus: the bus adds 30.5 points. The glue kernel alone takes 0.25 % of a 128-frame quantum on the main-thread microbench, so the microbench does not predict the cost in the app; the gap S6 found is still unexplained. The M2 is accepted as the measuring Mac for M2.5; an M1 Pro was not measured. Details: `spikes/wasm-worklet/RESULTS.md`.

**Auto-Match (engine `hybrid.autoMatch`, `autoMatchVersion: 1`)**

Inputs: the conformed source (`source.44k1.wav`), the **guide** (the file currently selected by the guide track's variant, read at file level: the guide's fader and mute are ignored), the key track (loop file + placement) and the duck-target stem. Auto-Match always analyzes the key track **with its own Auto-Match settings reset to neutral**. That makes a second run produce identical values (idempotence).

| Step | Method | Writes |
|---|---|---|
| 1 Timing | Existing §4.8.11 onset cross-correlation vs the guide (±1 beat); top-3 lags | key track `drumLoop.align` and so `offsetSec`, under the confidence and `touched` rules of §4.8.14; alternatives in the record |
| 2 Swing | Onsets (guide and loop) → beat positions from project BPM + first-beat marker. For 8th and 16th grids, swing % = median position of off-beat onsets within their beat pair (50% = straight, 66.7% = triplet). The grid with more qualifying onsets wins. Needs ≥ 16 qualifying onsets, otherwise "not enough data". The exact rules are below the table. | `swing` record; a **warning** if \|guide − loop\| > 4 points. No audio change in v1. |
| 3 Bandwidth | Long-term spectrum of the conformed source (Welch, 8192-pt FFT, no detrending). A "cliff" is the lowest frequency where the spectrum drops ≥ 24 dB below the 2–8 kHz median and stays below up to Nyquist. Cliff found between 10–19.5 kHz → LPF at that frequency (24 dB/oct). Otherwise off. Measured per track; I'm not assuming AI audio always has one. | `bandwidth.freqHz` (or `null`) |
| 4 Tone | Band energies of the LR4 bands (<150 Hz, 150 Hz–5 kHz, >5 kHz), read off the Welch spectrum (8192-pt FFT, no detrending) through the bands' own responses, over the overlap region. Shelf gain = clamp(guide band/mid ratio − loop band/mid ratio, ±3 dB). Single pass. | `tone.lowGainDb`, `tone.highGainDb` |
| 5 Loudness | BS.1770 K-weighted integrated loudness (400 ms blocks, absolute −70 LUFS and relative −10 LU gates) of guide vs key track **after steps 3–4**, over the region where both are present | `autoGainDb = clamp(L_guide − L_loop, ±12)` |
| 6 Ducking & room | Defaults only (depth 1.5 dB, crossover 150 Hz, release 120 ms; room `small-room-a`, sends −18 dB). Never analyzed. | only fields not in `touched` |
| 7 Glue | Pick the loudest 30 s window of the conformed source. Render the bus offline over it (steps 1–6 applied) and **bisect** `thresholdDb` in [−40, 0] until the mean gain reduction over non-silent 400 ms blocks is 1.5 ± 0.1 dB (max 12 iterations). `makeupDb` = the resulting mean gain reduction, rounded to 0.1 dB. | `glue.thresholdDb`, `glue.makeupDb` |
| 5b Loudness trim | After step 7 has fitted the glue, the key track **on its own** is rendered through the whole bus (its inserts, sat slot, its room return and the glue as fitted) over the same 30 s window, and its integrated loudness is compared with the guide's, measured as in step 5. The difference is added to `autoGainDb` (still within ±12 dB; skipped when `autoGainDb` is in `touched`) and the glue is fitted once more, starting from a 2 dB bracket around the old threshold moved by the same amount | `autoGainDb`, `glue.thresholdDb`, `glue.makeupDb` |

**Step 2 in detail** (as `auto_match.swing` does it)
- **Region:** both signals are read over the overlap region only, from the loop's start (`offsetSec`) to the guide's end. The loop's period is **tiled** across that region first, so the loop counts as many times as it plays, and only then are onsets counted.
- **Grids:** the 8th grid's beat pair is one beat long, the 16th grid's is half a beat. An onset's **phase** is its position within its beat pair, counted from the first-beat marker, as a fraction of the pair (0 to 1).
- **Qualifying onsets:** an onset is **off-beat**, and so qualifies, when its phase is in 0.4 to 0.85 (0.4 included, 0.85 not). On-beat onsets (phase near 0) and ambiguous ones (phase 0.85 to 1, or below 0.4) are ignored.
- **Grid choice:** the grid with more qualifying onsets, guide and loop added together, wins and is used for both. A tie goes to the 16th grid.
- **Swing %:** the median phase of a side's qualifying onsets on that grid, ×100, to 0.1. A side with fewer than 16 gets no value (`null`) and a `not-enough-onsets` warning; if both have one and they differ by more than 4 points, the warning is `swing-mismatch`.
- **A consequence:** a swing of about 75 % on 8ths is counted equally by both grids, so the tie makes it a 16th grid, where it reads as about 50 % (straight) rather than 75 %.

**The patch, and what the steps write** (M2.5 wave 5)
- **The patch** maps root-relative JSON Pointers (RFC 6901) to scalars: numbers, strings, booleans (the modules' `enabled` flags) and `null`. A token under an array of objects with an `id` (`/tracks/<trackId>/…`) is that `id`, as in `touched`. The caller creates the objects and arrays on the way: an integer token is an array index, so `align.alternatives` is written element by element, `/tracks/<id>/drumLoop/align/alternatives/0` and so on. A `null` at an array index drops that element and any after it, which is how a run that finds fewer than three lags ends the array at its own last one: step 1 writes all three indices, `null` for each lag not found. `record.values` is the same map. Every pointer a step writes is written on every run, whatever the document holds, which is what makes the values identical from run to run.
- **Reset does not touch `touched`.** `reset` writes the pointers that `touched` lists; taking them out of the list (they are Auto-Match's again, ✦) is for the caller that applies the patch.
- **Step 1** writes `/tracks/<key>/offsetSec`, `…/drumLoop/nudgeMs` (0), and `…/drumLoop/align/{lagSec, confidence, method: "auto", alternatives/<i>}` (`i` = 0 to 2, `null` for a lag the run did not find) when the confidence is 0.5 or more. Below that it writes only `align/confidence` and `align/alternatives/<i>` (as above; and `lagSec` 0 with `method: "auto"` when there is no alignment yet), whatever the mode: `offsetSec` is never moved by a lag the user has not picked (§4.8.14), and the warning is `alignment-uncertain`. In `fill`, `offsetSec` or `drumLoop/nudgeMs` in `touched` leaves the loop's whole placement alone (the alternatives stay in the record); the later steps then use the loop's placement as the document has it.
- **Steps 3 and 4** write `…/hybridBus/inserts/<key>/bandwidth/{enabled: true, freqHz, slope: 24}` and `…/tone/{enabled: true, lowGainDb, highGainDb}`; **step 5** writes `…/inserts/<key>/autoGainDb` (and step 5b may write it again, with the glue's two values, after the glue is fitted). Step 5 measures the loop after steps 3 and 4 **as the bus will have them**: Auto-Match's values, and the user's where they are in `touched`. The key track's file is read at file level, like the guide's: its trim, fader and pan are not part of the match. The loop repeats exactly, so its tone and loudness are measured over whole repeats covering 30 s, not over every repeat in the overlap region; the guide's are measured over the whole region. Band energies are read off the Welch spectrum through the LR4 bands' own responses.
- **Step 6** writes `/hybridBus/duck/{enabled: true, depthDb, crossoverHz, releaseMs}` and `/hybridBus/room/{enabled: true, irId}`, with `/hybridBus/room/sends/<id>` for the key track and every duck target.
- **Step 7** writes `/hybridBus/glue/{enabled: true, thresholdDb, makeupDb}`. The window is the loudest 30 s of the conformed source (mean square, a 1 s hop; the whole source when it is shorter). The bus is rendered over it as `render.mix` renders it, once, up to the glue: the audible members through their inserts, the duck and the sat slot, plus the room's return. The bus counts as on, and the key track as audible, whatever the document says. The glue's own `ratio`, `kneeDb`, `attackMs` and `releaseMs` are the document's. **Gain reduction** of a block is the block's mean square before the compressor against after it (no makeup, `mixPct` 100), in dB; **non-silent** is a mean square above −70 dBFS. `thresholdDb` is bisected on a 0.1 dB grid, so that what is written is what was measured, and the bisect ends as soon as the mean is 1.5 ± 0.1 dB. If it is not reached (the material is too quiet to be compressed at −40 dB), the closest threshold is written, with `glue-target-missed`. A window with no non-silent block writes no glue values and gives `glue-unavailable`. When `thresholdDb` is in `touched`, the makeup is the reduction at the user's threshold.
- **Warnings** are `swing-mismatch`, `not-enough-onsets`, `alignment-uncertain`, `tempo-mismatch` (the loop's own `loopBpm`, when it is there, is more than 1 % from the project's), `no-overlap` (the loop starts after the guide ends), `loudness-unavailable`, `glue-target-missed` and `glue-unavailable`. The record keeps what the run found; the panel shows them as follows. `swing-mismatch` and `not-enough-onsets` are information, not a problem: plain grey text in the Swing row. The sentence for `alignment-uncertain` follows the Drum Loop slot's state instead of the record: it shows while that is `AlignUncertain` (§4.8.14), so it goes once the user has placed the loop, and a later Auto-Match does not bring it back while that placement stands. `tempo-mismatch` goes with a new loop or a new project BPM. The others are warnings with a "Dismiss" button: a dismissal is not stored, and the warning can return after the next match. "Inputs changed" goes on a re-run, and an error on a successful retry.
- **`inputsHash`** is the sha256 of a canonical JSON of: the sha256 of the conformed source, the guide file's project-relative path and sha256, the loop file's and its region, the key track's placement after the match, the project tempo and the first-beat marker. A change of fader, mute, solo, `touched` or any bus setting is not a change of inputs. Numbers are hashed as floats rounded to 9 decimals, so a document that went through the UI (which writes 90.0 as 90) has the same hash. `hybrid.inputsHash` computes it for a document as it is now, by the same code; right after a run and its patch it equals `record.inputsHash`, and a difference later is what "Inputs changed since last match" means.
- **Errors** (`E_MATCH_*`): `NO_BUS`, `NO_KEY`, `GUIDE`, `NO_TEMPO`, `NO_SOURCE` (the conformed source is missing), `MODE`; and the alignment's own (`E_ALIGN_*`, e.g. no onsets in the loop).

**Rules:** Auto-Match never edits fields listed in `hybridBus.touched` (root-relative pointers, including `/tracks/<keyTrackId>/offsetSec`), unless mode `reset`. Values it sets are marked ✦ in the UI until edited. The full change set is applied as one undo step. The `AutoMatchRecord` stores the inputs hash, so the UI can say "Inputs changed since last match" and offer a re-run. Performance target: ≤ 5 s for a 4-min track on M1 Pro. The glue bisect dominates, which is why it runs on a 30 s window.

**`ProjectDocument` v4**

```ts
// ProjectDocument gains: hybridBus: HybridBus | null   (schemaVersion 4)
type HybridBus = {
  enabled: boolean;
  members: string[];                 // trackIds routed into the bus (default: no_drums, key loop, ambience beds)
  keyTrackId: string | null;         // the drop-in drum loop: sidechain key + Auto-Match subject
  duckTargetIds: string[];           // default: [no_drums track]
  inserts: Record<string /* trackId */, {
    bandwidth?: { enabled: boolean; freqHz: number | null; slope: 12 | 24 };
    tone?:      { enabled: boolean; lowGainDb: number; highGainDb: number };
    autoGainDb?: number;
    balanceDb?:  number;
    sat?:       { enabled: boolean; driveDb: number; mixPct: number };
  }>;
  duck: { enabled: boolean; depthDb: number; crossoverHz: number; releaseMs: number; lookaheadMs: number; controlFile?: string };
  room: { enabled: boolean; irId: "small-room-a" | "small-room-b" | "booth"; sends: Record<string, number | null>; returnDb: number };
  glue: { enabled: boolean; thresholdDb: number; ratio: number; kneeDb: number; attackMs: number; releaseMs: number; makeupDb: number; mixPct: number };
  touched: string[];                 // root-relative JSON Pointers the user edited by hand, e.g. "/hybridBus/glue/ratio", "/tracks/<keyTrackId>/offsetSec"
  autoMatch: AutoMatchRecord | null;
};

type AutoMatchRecord = {
  version: 1;
  ranAt: string;                     // ISO 8601
  inputsHash: string;                // sha256 of the conformed source, the guide file's identity (path + content hash), loop file, placement, BPM, first-beat marker
  values: Record<string /* root-relative JSON Pointer */, number | string | boolean | null>;  // the patch: what it wrote
  alignment: { offsetSec: number; alternatives: number[] };
  swing: { grid: "8th" | "16th" | null; guidePct: number | null; loopPct: number | null };
  warnings: string[];                // e.g. "swing-mismatch", "not-enough-onsets", "tempo-mismatch"
};
```

**Migration v3 → v4:** add `hybridBus: null`. Starting the hybrid workflow (§4.8.11) creates the bus with defaults: inserts and `duck` enabled, `room` and `glue` disabled until Auto-Match runs (or the user turns them on).

**The default bus** (one function in core, for `drum_loop_load` and `hybrid_bus_create`)
- `members`: the `no_drums` stem, the loop, and every other aux layer (the ambience beds). `no_drums` is the track with that id, the stem's name, whichever variant it plays. A project without one gets a bus with no duck target.
- `keyTrackId` is the loop, `duckTargetIds` is `[no_drums]`.
- `inserts`: the key track only. `bandwidth { enabled: true, freqHz: null, slope: 24 }` (no low-pass until a cliff is found), `tone { enabled: true, 0, 0 }`, `autoGainDb: 0`, `balanceDb: 0`, `sat { enabled: true, driveDb: 1.5, mixPct: 20 }`. The other members have no inserts.
- `room.sends`: −18 dB for the key track and each duck target. `room` and `glue` are disabled (`glue.thresholdDb` waits at −18); every other value is the module table's default.
- **A loop loaded into a project that has a bus** becomes its key track and a member, with the default insert and send. What the bus kept of the loop it replaces goes, its `touched` pointers and the `autoMatch` record included; the rest of the bus stays. Clearing the loop drops the same.
- **A prep run that drops a stem** takes that stem out of the bus too, because a bus may only name tracks the project has (§4.5). A later run that brings `no_drums` into the project makes it a member, the duck target and a room send again, when the bus has no duck target.
- **A silent key track does not duck.** The curve follows the loop's file, not its fader (H2), but it is applied only while the key track is audible under the mute and solo rules of §4.4.3. In preview it goes in and out with the key track's gate, `Guide | Loop` included, over the 10 ms of every module switch (below); in the render there is no duck at all. The "Loop muted" gate of §4.8.14 therefore holds with a bus too: the render is bit-exact with the same project, its bus and no loop. Auto-Match always counts the key track as audible (step 7), because its mute and solo are not inputs of a match.
- **Switching a module in preview** (its bypass, the bus's, or a value that ramps) is a linear 10 ms ramp that ends exactly on its value. It starts 20 ms after the change, at the value heard at that moment, because the audio thread may take a change a few 128-frame blocks late: a ramp already under way by then would start with a jump. A change during an earlier ramp goes on from that ramp. The worklets (`sat`, `glue`) read a ramping parameter sample by sample, never once per block.

**Deliberately not included**
- **Harmonic exciter:** it boosts exactly the high-frequency band where separation artifacts live, and it works against the lo-fi target.
- **Full-band sidechain pumping:** a stylistic effect, not glue. It could be a separate opt-in module later.
- **Groove lock (slice-and-shift toward the guide's micro-timing):** deferred to "Later" (§6). It's the part most likely to cause audible glitches, and swing *detection* covers the common case first.

#### 4.8.14 Drum Loop slot (Milestone 2.5)

The UI and states for the drop-in drum layer. It extends §4.8.11 and adds no second alignment algorithm. The loop in the slot is the Hybrid Bus **key track**.

**Placement:** on the Split screen (and Mix), directly under the muted drums guide row. On Split it is the New drums row (§5.3): a drop area while it is empty, then the controls below behind "Adjust".

**States**

```
Empty → Loading → Loaded → Aligning → Aligned | AlignUncertain
nudge or drag from any loaded state → method "manual"
```

**Controls**
- **"Load loop…"**: WAV or AIFF, conformed to 44.1 kHz as in §4.3.
- **A/B** segmented control `Guide | Loop`, exclusive: it switches which of the two is audible. It is a **listening switch** on both Split and Mix: local UI state that moves the two tracks' playback gates (the 10 ms gate ramps of §4.4.3) and nothing else. It is not saved in the document, makes no undo step, and does not touch the render.
- **"Auto-align"** (§4.8.11 step 4), with a **"Locked · NN%"** confidence badge.
- **Nudge** ±50 ms in 1 ms steps (⇧ = 10 ms).
- **Tempo badge** per §4.8.11 step 2: more than 1 % off blocks, with a message. Once the loop is loaded, the badge ("92.4 BPM · 0.4% off") reads `drumLoop.loopBpm` from the document, so it shows again after a reopen; there is none when the field is absent.
- Its own waveform, with the playhead.

**Beat aliases.** A groove that repeats every beat correlates almost equally well one beat away. A peak of the normalized onset cross-correlation (§4.8.11 step 4) whose distance from the highest peak is within 1/16 beat of a whole number of beats is an **alias** of it. Among the highest peak and its aliases, the one that puts the loop's start nearest a bar line wins (bars counted from the first-beat marker at the project BPM); on a tie, the smallest (earliest) lag. The winner is the lag that "Auto-align" reports.

**Confidence** is `c = clamp(1 − p2/p1, 0, 1)`, where `p1` is the highest peak and `p2` is the highest peak that is not an alias and lies at least 1/8 beat from `p1` (0 if there is none). Below **0.5** the state is `AlignUncertain`: the slot shows "Couldn't lock reliably, check by ear" and the top-3 lags. `offsetSec` never changes without a user action, so a lag with confidence below 0.5 is applied only when the user picks it.

**Data** (`ProjectDocument` v4, §4.5)

```ts
type DrumLoop = {
  guideTrackId: string;
  align: { lagSec: number; confidence: number; method: "auto" | "manual"; alternatives: number[] } | null;
  nudgeMs: number;
  loopBpm?: number;   // the loop's own tempo as measured on load (§4.8.11 step 2); > 0; absent when it could not be
  seam: { mode: "crossfade"; samples: 662 } | { mode: "fade"; samples: 220 };
};
```

`loopBpm` is written once, by `drum_loop_load`, from the `hybrid.checkLoop` result, and is never edited afterwards (a new loop is a new load). It exists so that the tempo badge survives a reopen. A `drumLoop` saved without it is valid, with no migration: its slot shows no tempo badge until the loop is loaded again.

The final placement is the track's `offsetSec = align.lagSec + nudgeMs / 1000` (`lagSec` counts as 0 while `align` is null; never below 0). **Moving the loop by hand sets a new base:** dragging it on the timeline or typing its Offset in the Layers panel writes `align.lagSec` = the new position, `align.method = "manual"` and `nudgeMs` = 0 with the new `offsetSec`, in one undo step, so the formula stays true and one ⌘Z restores the previous placement. A nudge then moves the loop from there, and a nudge of 0 returns to that position, not to the aligned lag. The last run's `confidence` and `alternatives` are kept, so its lags can still be picked; a loop that was never aligned gets `confidence` 0 and no alternatives. A project saved before this rule, whose `offsetSec` is not the formula's, opens where it was: its next nudge takes `offsetSec − nudgeMs / 1000` as the base first (0 if that is negative). `touched` may include `/tracks/<id>/drumLoop/nudgeMs`; Auto-Match then leaves the loop's placement alone.

**Details the rules above leave open** (M2.5 wave 2)
- **The search window** is one beat either side of the first-beat marker but never before 0, because `offsetSec` cannot be negative (§4.5). `lagSec` is therefore never negative, and `offsetSec` is clamped at 0 after the nudge.
- **Aliases** are peaks a whole number of beats (at least one) from the highest peak, within 1/16 beat; the highest peak itself is the only candidate at distance 0. Of the peaks around one alias only the highest stands for it. Two distances to a bar line are a tie when they differ by less than one envelope frame (1.45 ms).
- **Top-3 lags** are the winner, then the highest other peaks that are at least 1/16 beat from every lag already listed. `align.alternatives` and the `hybrid.align` result both start with the winner.
- **A new alignment starts the nudge again** from 0, so that `offsetSec` is the alignment's lag.
- **Bars:** the loop length is rounded to the nearest whole number of bars `n` (at least 1); the warning is for a length more than 2 % of one bar from `n` bars, and the loop region is cut to `n` bars when the file is at least that long. The tempo check searches only within ±10 % of the project's tempo, to well under 1 %; a loop further off is refused as "not near" the project's tempo, without a number of its own. The search reads the loop tiled to 30 s, and from two bars up it skips the beat multiples that land near the loop's own length, which would read a repeat seam as tempo; a one-bar loop has only its length to go on.
- **Alignment uses the loop region**, not the whole file: the region (`startSec` to `endSec`) is what repeats, so it is tiled to 8 bars.
- **Placement is on a whole sample.** The render places a layer at `round(offsetSec × 44100)` frames, so the preview's start rule (§4.4.4) rounds the offset the same way: an offset plus a nudge is rarely a whole number of samples, and a start between samples would not match the render.
- **The slot's state is read from the document.** `Aligned` is a confidence of 0.5 or more, a nudge or a drag (`method: "manual"`), a lag the user picked from the stored alternatives (a lag the loop sits at that is one of them), or a placement listed in the bus's `touched` (`offsetSec` or `drumLoop/nudgeMs` of the loop); `AlignUncertain` is any other run below 0.5. An "Auto-align" that ends below 0.5 makes it `AlignUncertain` again for a loop the user had placed, until the loop is next moved or a lag is picked. The document does not record that, so it lasts while the project is open; after a reopen the user's placement stands. Only `Loading` and `Aligning` belong to a running job. `Guide | Loop` is not read from or written to the document: it is local to the screen (Split and Mix each keep their own), and the two tracks' `mute` flags stay as the user set them, so the render is the same whichever half is heard. Switching moves two gates and starts or stops no source, which is why it cannot click or shift. On a fresh load (the screen is opened, or the project reopened) nothing has been chosen, and the switch shows what the document's flags say: after a load the guide is muted and the loop is not, so it reads `Loop`. A choice lasts until the screen is left (Mix) or the project is closed (Split), and ends when the loop is replaced or removed. A Mute or Solo click on the guide or the loop themselves ends it, because that is the user's own say: both tracks are then heard as their flags say. Where the flags leave neither or both heard (the user used a Mute button) and nothing has been chosen, neither half is selected.
- **A picked lag** (`drum_loop_align` with `lagSec`) is one of the stored `align.alternatives`; it is applied with the stored confidence and `hybrid.align` is not run again (Appendix A.1). It is the user's placement, so `/tracks/<id>/offsetSec` goes into the bus's `touched` and Auto-Match in `fill` mode does not move the loop; an "Auto-align" lag does not go there.

**Routing:** a Hybrid Bus member and the key track, as in §4.8.13 (sat slot D, Auto-Match). Loading a loop into a project that already has a bus makes it the bus's key track and a member.

**Seam treatment:** the loop is a looping aux layer, so §4.4.4 applies to it, gates included. `seam.mode` records which of the two modes was used.

**Acceptance gates**
- **Alignment:** synthetic fixtures within ±2 ms (§4.8.11); real-material fixtures within 5 ms.
- **Uncertain:** a fixture with confidence < 0.5 never changes `offsetSec`.
- **A/B:** switching `Guide | Loop` during playback is click-free and sample-aligned, and writes nothing to the document.
- **Loop muted:** the render is bit-exact with the same project without a loop.
- **Parity:** preview vs render ≤ −60 dBFS RMS with a non-zero offset and nudge.

---

## 5. UI/UX structure & design system

**Source.** The redesign was approved on 2026-12-24. This section holds its rules; the mockups they mention are not in this repository. The redesign is built in three waves: 1 (foundation, opening, Library, Settings, Licenses), 2 (Split), 3 (Mix). All three are built. Master and Export (M3) follow the same rules.

**Place and words.** Where §3, §4 or §6 names a control's old place or label ("Auto-Match", "the Layers panel", "More: 6-stem Raw"), §5 decides the place and the label; the behaviour described there is unchanged.

### 5.1 Principles
1. **Quiet studio.** Dark by default, low chrome, color reserved for stems and state. The lobby screens (§5.4) are warmer, and are one app with the studio: the amber main button is the same everywhere.
2. **One amber button per screen.** An error's fix comes first, then the screen's own main action.
3. **Numbers you can trust.** Tabular numerals, real units (dB, Hz, LUFS, dBTP), no unlabeled knobs.
4. **Never lose work.** Autosave, non-destructive edits, source files never modified.
5. **Honest progress.** Real percentages from real processes, never fake spinners for long jobs.
6. **No button without a function.** What a mockup shows and the app can't do is left out.
7. **No feature disappears.** A control that moves stays reachable by mouse and keyboard.
8. **A warning goes away once the user has acted on it.** Plain information is grey text, not a yellow box.

**Words.** Only what the user sees changes. File names, ids, stored track names, preset ids and exported file names stay, and so do the terms of GLOSSARY.md in code and docs. Built-in Prep Presets are renamed by a table in the UI, not in their JSON.

| Term in this file | On screen |
|---|---|
| `no_drums` / No drums | Music |
| Drums guide | Old drums |
| Drum loop (the key track) | New drums |
| Raw Stems | Just split it |
| Drum Replacement Prep | Replace the drums |
| Lo-Fi Tape Prep | Lo-fi tape stems |
| Raw Stems (6), "6-stem Raw" (songs of an older version only) | Split into six |
| Auto-Match | Match to song |
| Duck depth | Make room |
| HP / LP | Low cut / High cut |
| Aux, layer | Added sound |
| Master Preset | Sound |
| Exact preview (30 s) | Make exact preview |
| Mix check | Is it ready? |
| Bounce hybrid | Mix without mastering (on Export) |

The app name on screen, "Dubwren", comes from one constant (`productName`, §2.7; §10 #1).

### 5.2 Information architecture

```
Opening (cold start only) ─▶ Library ─▶ Song
                                                              ├─ 1 Split   (what to do, stems, stem export)
                                                              ├─ 2 Mix     (timeline, Fit the drums, strips, output)
                                                              ├─ 3 Master  (sounds, compare, four controls, "Is it ready?")
                                                              └─ 4 Export  (files, song details, more songs)
Library ─▶ Settings: Appearance · Licenses
```

The steps in a song's header show only screens that exist: Split, Mix, Master and Export. A Settings card shows only settings that exist. App preferences (the opening animation, the last screen of each song) are kept outside the projects.

### 5.3 Wireframes

**Opening** (lobby look)
- The sky with the logo fills the window and shrinks into the Library header. It starts when the app is ready, takes 700 ms at most, never delays the app, and input works during it.
- Only on a cold start.
- With reduced motion, or with "Show the opening animation" off, the Library simply appears. That setting is an app preference, never project data.

**Library** (lobby look)
```
┌──────────────────────────────────────────────────────────────┐
│ ~ sky ~   ıılı  Dubwren                                     │
├──────────────────────────────────────────────────────────────┤
│ Your songs                       ( Settings ) (Import a song)│
│ ╭──────────────────────────╮ ╭──────────────────────────╮    │
│ │ Demo        Today, 18:40 │ │ Demo (2)          Dec 13 │    │
│ │ ▁▂▅▇▆▃▂▁▂▄▆▇▅▃▂▁▁▂▅▇▆▃▂▁ │ │ ▁▂▅▇▆▃▂▁▂▄▆▇▅▃▂▁▁▂▅▇▆▃▂▁ │    │
│ │ New drums in, ready to mix│ │ Split into 4 stems       │    │
│ │ 2:08 · 84.1 BPM          │ │ 2:08 · 84.1 BPM          │    │
│ ╰──────────────────────────╯ ╰──────────────────────────╯    │
│ ┌ ─ ─ ─  Drop a WAV, FLAC or MP3 here to start a new song ─ ┐│
└──────────────────────────────────────────────────────────────┘
```
- One card per song: name, "Last saved", waveform from the existing peak file, state, length, BPM. "Last saved" is the document's `updatedAt` (§4.5), or the import time for a song without a document; the cards are sorted by it, newest first. A song without a peak file shows a flat line. Showing the Library writes nothing.
- State: "Not split yet"; "Split into 4 stems" (or 6); "Drums out, waiting for your loop" (there is a guide and no drum loop); "New drums in, ready to mix" (there is a drum loop).
- Songs with the same name show "(2)", "(3)" by age. Display only.
- Each card has a trash button ("Delete song"). It asks "Move “name” to the macOS Trash?", says that the original file stays and, when there are some, that the exports saved inside the song's folder go with it, with **Move to Trash** and **Cancel**. Then it moves the project folder to the macOS Trash (never a permanent delete) and reads the list again. A song with a running job is not moved.
- Clicking a card opens the song on the screen where the user left it (an app preference). An empty Library shows a friendly drop area.

**Settings and Licenses** (lobby look)
- The Appearance card, and the licenses under it on the same page. The app version is at the bottom of Settings, with "Audio engine ready" or "Audio engine unavailable".
- There is no engine card, no storage card and no theme control.
- Licenses: categories closed at first, with a package count. Clicking one slides it open, and a package inside opens its full text. A search field finds packages in all categories and opens the matching ones.

**Split** (studio look)
```
┌──────────────────────────────────────────────────────────────────┐
│ ← Library   Demo   2:08 · 84.1 BPM ▾              [1 Split] 2 Mix│
├──────────────────────────────────────────────────────────────────┤
│ What do you want to do with this track?                          │
│ You can switch any time.                                         │
│ ┌──────────────┐ ╔═══════════════════╗ ┌──────────────┐ ┌──────┐ │
│ │ Just split it│ ║ Replace the drums ║ │ Lo-fi tape   │ │ Split│ │
│ │              │ ║                   ║ │ stems        │ │ into │ │
│ │              │ ║                   ║ │              │ │ six  │ │
│ └──────────────┘ ╚═══════════════════╝ └──────────────┘ └──────┘ │
│ ▸ More options                                                   │
│                                                                  │
│ ( ▶ ) (■)  0:41 / 2:08                                           │
│ Music               [M] [S] [Raw|Prep●]  ▮▮▯  ▃▄▄▃▃▄▄▃│▄▃▃▄▄▃▃▄  │
│ Old drums           [M●][S] [Raw|Prep●]  ▯▯▯  ▁▃▇▃▁▃▇▃│▁▃▇▃▁▃▇▃  │
│   Guide, silent                                                  │
│ New drums           ┌ Drop a drum loop here. It should be 83.3 ┐ │
│   Nothing here yet  └ to 84.9 BPM.            [ Choose a file ]┘ │
├──────────────────────────────────────────────────────────────────┤
│ Plan: Reusing stems ✓          [ Export stems ] [Continue to Mix]│
└──────────────────────────────────────────────────────────────────┘
```
- The BPM in the header opens the tempo controls: edit, half, double, tap. Esc closes them and discards a typed tempo that isn't saved. When a tempo could not be found or saved, the header says so next to the BPM, also while the controls are closed.
- A song info line holds sample rate, channels, import date, LUFS, import warnings and the tempo label ("estimated" or "set by you"). The source waveform shows until the song is separated; it has no playhead, because only the stems play.
- A small Stop button is next to Play. The player plays the stems only; there is no switch to the original.
- Card texts: Lo-fi tape stems, "Gentle tape warmth. Drums and vocals stay clean unless you turn them on."
- The four built-in choices are cards, then the custom Prep Presets as cards with a "Custom" label, with Rename and Delete on them and the "Couldn't load" list (with Reveal in Finder) beside them. The chosen card is always visible, also on a song that was already split; there is no "Change" button.
- When a choice needs a new separation (another quality, §4.8.5), its card says so before the user clicks the main button. The note comes from each choice's own plan, and only on a song that has stems. The card that made the stems says "In use now." while another one is chosen. The download consent for the 6-stem weights (§3.9) stays.
- **More options**, closed at first: the preset's knobs, quality, "All step settings", "Save as Custom", and Advanced (overlap, shifts) with its hint "Applies to the next separation. Current stems: overlap X, shifts Y." The plan line stays next to the main button, and says "will re-separate" when it will.
- If switching would reset the mix, ask first and say what would be lost. A prep run keeps the settings of the tracks that stay and drops the tracks the new choice doesn't make (from the Hybrid Bus too, §4.8.13). A run also puts the tracks that stay back from Raw to Prep, even when it repeats the same choice with another knob or quality. The question comes when a run is asked for (the main button, "Try again" or "Retry with lower memory use"), not when a card is chosen, and only if something the user set would go: it names each track that goes with its changed settings, and the tracks that go back from Raw to Prep. It goes by the project as it is at that moment. A place in the Hybrid Bus that the core gave a track by itself (§4.8.13) is not something the user set. Cancel changes nothing. If the project can't be read, the run doesn't start and the error says why.
- **A run restarts the undo history** (§4.5). Nothing done before a run can be undone after it, whether or not the question was asked.
- Main button: "Separate" or "Prepare" when there is work to do, "Continue to Mix" when there isn't (the stems were made by this choice with these settings, and the plan says that all their files are there). While the plan is on its way or has failed, the button does not claim that: it stays "Prepare", disabled. "Export stems" is next to it.
- The drop area states the allowed tempo, the project's BPM ±1 % (§4.8.11), rounded inwards to 0.1 BPM. It does not light up under a file while a loop is loading. The slot takes WAV or AIFF only (§4.8.14), dropped or chosen.
- Progress, cancel and errors work as before, in the new look.

**New drums: the Drum Loop slot, loaded** (§4.8.14; behind the row's "Adjust", on Split and on Mix)
```
│  New drums  break_92bpm  aligned  [92.4 BPM · 0.4% off]  [Locked · 87%]
│  [ Load loop… ] [ Auto-align ]  [Guide|Loop●]  ◂ +17 ms ▸ [0]  [ Remove loop ]
│  ▁▃▇▃▁▃▇▃▁▃▇│▃▁▃▇▃▁▃▇                (the loop's own file; the playhead laps it)
```
All of the loop's controls, badges and errors are there, with its own Offset, Loop and Region fields on Mix. An error or an uncertain alignment opens it; for an empty row the error shows under the row. With `AlignUncertain` the badge is gone and a status line replaces it: "Couldn't lock reliably, check by ear", then the top-3 lags as buttons (`[ +200 ms ] [ +310 ms ] [ +420 ms ]`). A loop more than 1 % off the tempo is refused: the row stays empty with a "Tempo off" badge and the core's message. After the user picks a lag the badge reads "Picked", without a percentage; after a nudge or a drag it reads "Set by hand".

The nudge ("move earlier or later") is a spin button (`←`/`→` 1 ms, `⇧` 10 ms, within ±50 ms) with `◂` `▸` buttons (`⇧`-click 10 ms) and a reset to 0; `Guide | Loop` is a radio group, so the arrow keys move between its two halves. It only switches what is heard (§4.8.14): it is not saved, makes no undo step, and on Mix leaves the rows' Mute buttons, which are the document's flags, as they are. On Split, where Mute is local state too, the guide's Mute button follows the switch.

**Mix** (studio look)
```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ← Library   Demo   ( ▶ ) (■)  0:41 / 2:08 · 84.1 BPM           ✓ Split [2 Mix]│
├──────────────────────────────────────────────────────────────────────────────┤
│ ⏮  First beat ◂ 0.120 s ▸   Grid 8 bars ▾   ⌗ Snap   ☐ Loudness lane         │
│ SECTIONS             │ Intro ▏ Verse 1  −13.9 ▏ Chorus  −11.8  ▏ Verse 2 …   │
│                      │ |1      |9      |17     |25     |33     |41           │
│ ▌Music        [M][S] │ ▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃▄▄▃▃     │
│ ▌Old drums    [M●][S]│ ▁▃▇▃▁▃▇▃▁▃▇▃▁▃▇▃▁▃▇▃   (dimmed)                       │
│   Guide, silent      │                                                       │
│ ▌New drums    [M][S] │ [▁▃▇▃▁▃▇▃▁▃▇▃▁▃▇▃]⟳                                   │
│   [ Adjust ]         │                                                       │
│ ▌Rain         [M][S] │ [▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂▂]               │
│   [ Adjust ]         │                                                       │
│ [ + Add a sound (rain, vinyl, room) ]  or drop a file anywhere on the timeline│
│ LOUDNESS             │ ‾‾╲__╱‾‾‾‾‾‾‾╲___╱‾‾‾‾‾‾‾‾╲____╱‾‾‾  source ─         │
├──────────────────────────────────────┬───────────────────────────────────────┤
│ Fit the drums  [Before|After●]       │  Music   New drums  Rain  ║ MIX OUTPUT│
│                      [ Match to song]│  LC off  LC ●40 Hz  …     ║ ▮▮ −8.1 pk│
│ Level     ───●── +6.0 dB ✦           │  HC off  HC off           ║ Corr 0.82 │
│ Tone      ──●─── Darker −2.5 dB ✦    │  ◐ C     ◐ C              ║ Listen in │
│ Make room ──●─── 1.5 dB ✦            │  ┃ 0.0   ┃ −1.5           ║ [Stereo●] │
│ Glue      ─────● 100 %               │  ▮▮      ▮▮               ║ [Mono]    │
│ ▸ Show all settings                  │  More ▾  More ▾           ║ [Phone]   │
│                                      │                           ║ [Side]    │
└──────────────────────────────────────┴───────────────────────────────────────┘
```

*Top*
- A small Stop button is next to Play. While files load, "Loading audio…" shows under Play and takes no room: a page that moves is drawn anew, which costs up to 80 MB. The memory readout is in development builds only (§4.4.1).
- Grid, Snap, sections, the loudness lane, the first-beat marker and return to start stay, in one compact toolbar above the timeline (§4.4.7). The section strip is above the tracks, the loudness lane under them while `view.showLoudnessLane` is on.
- Mute and Solo are 44 px buttons in the row header, and are not repeated in the strips. `M` and `S` work on a focused row and on a focused strip.
- Old drums says "Guide, silent" and is dimmed while it is silent. Solo, an unmute or `Guide` makes it an audible row like any other (§5.4 state rules).
- **New drums** has "Adjust", which opens the loop's controls right under the row: load, Auto-align with its suggestions, Guide or Loop, move earlier or later, tempo badge, remove.
- **"+ Add a sound"** is a row of its own with 14 px above and below. Dropping a file anywhere on the timeline still adds a layer there. Each added sound has "Adjust" with its offset, loop and region, and the warning of §4.4.6. There is no layer library, search or categories.
- A song with neither a drum loop nor a Hybrid Bus shows its stems as rows, and no "Fit the drums".

*Bottom left: Fit the drums.* The Hybrid Bus (§4.8.13), in plain words. "Match to song" is Auto-Match and the screen's amber button. "Before / After" is the Bus switch: the same stored value and undo step, so "Before" also renders and exports without the bus. Each of the four controls edits exactly one existing field, so nothing new is stored and undo, ✦ and `touched` work as in the full panel:

| Control | Field |
|---|---|
| Level | key track `autoGainDb` |
| Tone | key track `tone.highGainDb`, "Darker" to "Brighter", with the dB value |
| Make room | `duck.depthDb` |
| Glue | `glue.mixPct` |

The panel shows whenever the project has a Hybrid Bus, also after the loop is removed. Then the controls that need the loop (Match to song, Level, Tone, Make room) are off and say why, while Glue, Room and Before / After stay usable. Match progress, "Inputs changed" with Re-run and the warnings (§4.8.13) are in this panel.

A control whose module is off is shown as off, and moving it does not turn the module on. "Show all settings" opens every row below; the app remembers whether it was open while it runs.

*Bottom right: strips and output*
- Strip: name, Low cut, High cut, pan, fader, meter, level. "More" holds `Raw | Prep` (⌥-click = loudness-matched A/B, §4.8.8) and Trim.
- A Low cut that is on shows its frequency on a filled button; one above 300 Hz also says "Cuts a lot".
- Old drums keeps its own strip, dimmed while it is silent, last in the row of strips.
- Output is at the far right, apart from the strips, and holds what the Master strip had: level (peak and RMS), correlation, and the monitor control Stereo, Mono, Phone (Small Speaker, with its 4 or 8 kHz choice) and Side (with its +6 dB) (§4.7.6). There is no live LUFS (§4.7.3). In any mode but Stereo it shows the amber "MONITOR: …" badge.
- With more strips than fit, only the strips scroll. Output stays in view.

**All settings of the Hybrid Bus** ("Show all settings" in Fit the drums)
```
│ [ Reset & Match ]                                  ✦ = set by Match to song │
│ Members     [✓] Music  [ ] Old drums  [✓] New drums  [✓] rain               │
│ Timing      offset +12.4 ms ✦   alt [ +178 ms ] [ +310 ms ]  ◂ 0 ms ▸ [0]   │
│ Swing       guide 58% (16th) · loop 50%                                     │
│             The loop swings less than the guide.   (plain grey text)        │
│ Loudness    vs guide ──●── +3.2 dB ✦    Balance ──●── 0.0 dB                │
│ [●Tone]     Low ──●── +1.0 dB ✦   High ──●── −2.5 dB ✦                      │
│ [●Bandwidth] LPF ──●── 16.2 kHz ✦  (detected cliff in source)               │
│             [24 dB/oct ▾] ✦  [ Remove the low-pass ]                        │
│ [●Sat]      Tape ──●── 1.5 dB   Mix ──●── 20 %                              │
│ [●Duck] ✦   Depth 1.5 dB ✦  Below 150 Hz ✦  Release 120 ms ✦  Look-ahead 5.0 ms │
│ [●Room] ✦   [Small Room A ▾] ✦  Send Music −18.0 dB ✦  Send New drums −18.0 dB ✦ │
│             Return 0.0 dB                                                   │
│ [●Glue] ✦   Ratio 2.0:1  Threshold −21.4 dB ✦  Makeup +1.5 dB ✦  Knee 6.0 dB │
│             Attack 20 ms  Release 200 ms  Mix 100 %                         │
│ ⚠ (Match to song's other warnings, a sentence each)                         │
│ ⓘ Inputs changed since last match  [ Re-run ]                               │
```
✦ = set by Auto-Match. It clears when the user edits the value, and when the value is no longer the one the match wrote: an "Auto-align" that moves the loop ends the Timing row's ✦, without going into `touched`. The Timing row's ✦ stands for the offset and the nudge together. Its accessible name is "Set by Match to song". A row's ●/○ button switches the module (exact bypass, H5); **Before / After** bypasses the whole bus. Timing, Swing and Loudness have no switch: the document has none for them, and 0 dB is their bypass. Every value is a strip value (§5.5: drag, arrow keys, double-click for the default bus's value of §4.8.13, or type it), held to the range of the §4.8.13 table; the room's return, which has no range there, goes from −60 to +6 dB.

- **Members** routes any track into the bus or past it. A layer added while there is a bus joins it.
- **Tone, Bandwidth, Sat, Loudness** are the key track's inserts. When there is no key track they and Timing are not shown, "Load a drum loop to match it to the guide." takes their place, and the two match buttons are disabled with the same reason, like the Duck row, which needs the loop's curve.
- **Bandwidth** without a frequency reads "no low-pass", with **[ Set a low-pass ]** (16 kHz to start with). "(detected cliff in source)" stands beside a frequency that is Auto-Match's (✦). The default is no low-pass, so a double-click on the frequency takes it off.
- **Timing** uses the Drum Loop slot's own commands (§4.8.14). A drag of the key track on the timeline, or its typed offset, is a user edit of `offsetSec` (`touched`) that also sets the base the nudge starts from (§4.8.14).
- **Match to song** (Auto-Match) is the screen's primary button. While it runs, a phase and a progress bar show under the buttons. A value the user (or another command) changed during the run is kept, and with any change of the loop's placement, all of it. If the loop itself was replaced, nothing is applied and the panel says so. The match and the Drum Loop slot's commands wait for each other on Mix, because a core write under a running match would cost the match its undo step: while a match runs, load, align, a picked lag, nudge and remove are disabled in the slot and in the Timing row ("The loop can be changed when Match to song is done."), and while such a command runs (its file dialog included) the match buttons are ("Match to song can run when the drum loop command is done."). `Guide | Loop` stays available. Leaving Mix while a match runs discards its result: nothing is written, and it has to be run again.
- **Inputs changed** appears when the engine's hash of the document's inputs (`hybrid_inputs_hash`) differs from the record's `inputsHash`. Re-run is a normal Auto-Match (`fill`).
- **A loop loaded before the bus existed** shows "Fit the drums" with one button that sets up the Hybrid Bus (`hybrid_bus_create`).

**Export Stems**
```
┌──────────────────────────────────────────────────┐
│ Export stems — Replace the drums 1.0.0           │
│ Outputs  [✓] Music (main)   [ ] Old drums (guide)│
│          [ ] Include raw stems                   │
│ Format   (●) WAV 24-bit   ( ) WAV 32-bit float   │
│ Rate     (●) Source (44.1 kHz) ( ) 48 kHz        │
│ Names    {project}_{stem}_{preset}.wav           │
│          → NightDrive_no_drums_drum-replace.wav  │
│ Linked gain applied: −0.8 dB (balance preserved) │
│                         [ Cancel ] [ Export ]    │
└──────────────────────────────────────────────────┘
```

**Master**
```
┌──────────────────────────────────────────────────────────────────────┐
│ ← Library  Demo   2:08 · 84.1 BPM   ✓Split  ✓Mix  [3 Master]  4 Export │
├──────────────────────────────────────────────────────────────────────┤
│ How should the finished song sound?                                  │
│ [ Safe ]            [ Warm ● ]            [ Vintage ]                │
├──────────────────────────────────────────────────────────────────────┤
│ ▶ ■  0:41 / 2:08                     [ Your mix | Mastered ● ]       │
│ ▁▂▅▇▅▂▇▅[▒▒▒ marked 30 s ▒▒▒]▅▂▁▂▅▇▅▂    [ Make exact preview ]      │
├───────────────────────────────────┬──────────────────────────────────┤
│ Shape the sound                   │ Is it ready?                     │
│ Warmth 2.0 dB    Wobble Off       │ [ As it is | −16 | −14 LUFS ● ]  │
│ Width  112%      Movement Off     │ [ Check the song ]               │
│ Top end −4.0 dB                   │ one row per check, plain words   │
│ Show all settings                 │                                  │
├───────────────────────────────────┴──────────────────────────────────┤
│ A note never stops you from exporting        [ Continue to Export ]  │
└──────────────────────────────────────────────────────────────────────┘
```
- **Steps in the header** (§5.2): every step before the open one has a tick instead of its number, and is read as "Split, done". It says where the open step is in the order, not that the work there is finished; every step stays open to go to.
- **Sounds** are the Master Presets (§4.7.2). After a change the card says "Changed" and offers "Reset"; an unchanged song with an earlier version of the sound says "Earlier version" and offers it too. "Changed" goes by the version that the song started from, "Reset" takes the newest (§4.7.2). Picking a sound keeps the loudness.
- **Four controls**, each on one existing setting. Every change is one undo step, a whole drag included. A double click gives the sound's own value.

| Control | Setting |
|---|---|
| Warmth | saturation `driveDb` |
| Wobble | `wowCents` |
| Width | `widthPct` |
| Movement | gain drift `depthDb` |
| Top end | high shelf `highDb`, −9..0; "Off" at zero |

- Wobble and Movement at zero turn their module off and then show "Off". They show it only for a module that is off: with flutter left on, Wobble at zero is "0 cents". For Wobble that is the whole wow and flutter module, flutter included. Moving them above zero turns the module on again, with its stored flutter, in the same undo step. (On Mix, a control never turns its module on.) Warmth and Width work as on Mix: while their module is off they say so, and its switch is under all settings.
- **Show all settings** opens every parameter and switch of §4.7.2 (the low shelf is only there), with console tolerance (off by default), its amount, its seed and Re-roll. The left/right delay says there "Dulls the treble in mono." The highs of the saturation show for tape only, because tube has none.
- **Listen in** is the monitor control of Mix: Stereo, Mono, Phone, Side, with the same amber badge (§4.7.6), beside the output level and the correlation.
- **The marked 30 seconds** start in the middle of the song. They move by a drag, or as a slider with `←`/`→` (1 s), Page Up/Down (10 s) and Home/End; a click on them moves the playhead. The line under the waveform says what is heard, and offers what can be done: make the exact preview, cancel it, or play it. Once the marker has moved away from the exact preview, the line names the part it was made of ("The exact preview of 0:45 to 1:15 is ready."). Under it are the preview's readouts, all of those 30 seconds: loudness, loudest 3 seconds, true peak and loudness range. `⌘B` makes the exact preview, or plays it when the marked part has one. A preview that is being made, a note or a button that comes and goes moves nothing on the page (memory, §4.4.1).
- **"Is it ready?"** has the rows of §4.7.7 under "The mastered song" and "Your mix". Every row has a mark, a word for it for screen readers, its text and its value. A warning also says what to do, with a button where one step helps: "Open Mix", "Listen in mono" (goes to the first place, in Mono, and plays), or "Hear the first one" for clipping. Results stay while the song is open, also through a visit to Mix.
- **A track on Solo** leaves all others out of the finished song, so the list opens with a framed sentence that names it, for example "Only Drums is mastered, because it is on Solo in Mix.", with "Open Mix".
- **"Continue to Export"** is the screen's amber button, as in the mockup, also before the first check.
- "Preview limiter, final render is exact." (§4.7.3) becomes "You hear a quick preview. The marked 30 seconds can be made exactly like the final file."

**Export** (without an ISRC field)
```
┌──────────────────────────────────────────────────────────────────────┐
│ What do you want to save?                                            │
├──────────────────────┬──────────────────────┬────────────────────────┤
│ Files                │ Song details         │ Export more songs too  │
│ [✓] Finished song    │ Title  [ Demo      ] │ [ ] Second Song        │
│ [ ] Mix without      │ Artist [ …         ] │     Mastered: Vintage  │
│     mastering        │ ⓘ Check your         │ [ ] Another Song       │
│ [ ] Stems from       │   distributor's      │     Not split yet (off)│
│     your mix         │   rules on naming AI │                        │
│ [44.1 kHz ● | 48 kHz]│                      │                        │
├──────────────────────┴──────────────────────┴────────────────────────┤
│ Demo - Artist.wav · song's exports folder    [ Choose another folder ]│
├──────────────────────────────────────────────────────────────────────┤
│ Runs on this Mac. Nothing is uploaded.                    [ Export ] │
└──────────────────────────────────────────────────────────────────────┘
```
- "Also save an MP3" sits under "Finished song", off until ticked, and off with a reason when the finished song is not chosen.
- Each file shows its format: "WAV, 24-bit" for the finished song, "MP3, 320 kbps", and "WAV, 32-bit float" for the other two. The finished song also shows its sound and loudness, with "(changed)" when the sound is no longer as it was picked.
- **Off, with a reason:** Export is disabled when no file is chosen and when this song can't be exported (§4.7.5). A song in the list that can't be is disabled with its reason. When there is no other song, the list is not shown.
- **Not in the stems:** while the Hybrid Bus is on with Room or Glue, "Stems from your mix" names the one that is on. A track on Solo is named above the files, as on Master.
- **Song details** (title, artist, album, genre, year, track number) are the document's. One visit to a field is one undo step; inside a field `⌘Z` undoes typing.
- **The card at the bottom** shows the file names and the folder, and "Choose another folder". The folder counts for every song of the export, and "Use the song's folder" takes it back. The files, the rate, the folder and the ticked songs are kept while the song is open, and are not saved.
- **While it runs** it shows what is being made, for several songs which one, a real percentage and Cancel. The choices are off until it ends. It goes on when the screen or the song is left, and its result waits on Export until "Export again".
- **At the end** it lists each file with the loudness and peak measured in it, "Show in Finder" for each song, and what didn't work with its reason. "Try the failed songs again" exports only those. After a cancel it says "Stopping…" until the engine has let go, and then how many songs were saved before it.

### 5.4 Design tokens

Two sets of tokens, one app. CSS variables live on `:root[data-theme="dark"|"light"]`. Only the dark theme is built, so the app stays dark and there is no theme control. The light column below is for later.

**Lobby** (opening, Library, Settings, Licenses), dark:

| Token | Value |
|---|---|
| background | `#1C1B2E` |
| card | `#282741` |
| line | `#3B3958` |
| control edge | `#837DA0` |
| text | `#F6EEE3` |
| second text | `#B9B3C9` |
| main button | `#E8B04B` with `#0E0F11` text |

Card radius 18 px, buttons fully rounded. Headings in Bricolage Grotesque 700, text in Figtree 400 to 600. Both fonts are bundled, never fetched from a network, and listed in Licenses. Text is at least 7.1:1 on both surfaces, the control edge at least 3.7:1. `--danger` (`#E5484D`) reaches only 3.7:1 on a lobby card, so danger text there needs a lighter value.

**Studio** (Split, Mix, and Master and Export in M3):

| Token | Dark | Light |
|---|---|---|
| `--bg-0` (app) | `#0E0F11` | `#F6F4F0` |
| `--bg-1` (panels) | `#15171A` | `#FFFFFF` |
| `--bg-2` (raised) | `#1C1F23` | `#EFECE6` |
| `--line` | `#2A2E33` | `#DDD8CF` |
| `--text-1` | `#E8E6E3` | `#1B1C1E` |
| `--text-2` | `#A3A09B` | `#5E5B56` |
| `--accent` (warm amber) | `#E8B04B` | `#A8741F` |
| `--danger` | `#E5484D` | `#C62A2F` |
| `--ok` | `#5BB98C` | `#2F8A5F` |
| `--mute` (a pressed Mute) | `#A3A09B` | `#5E5B56` |
| `--line-strong` (edge of a control, ≥ 3:1) | `#6B7079` | `#7E7A73` |
| `--silent-opacity` | `0.35` | `0.35` |
| `--unplayed-veil` (over audio not played yet: `--bg-1` at 50 %) | `rgb(21 23 26 / 0.5)` | `rgb(255 255 255 / 0.5)` |
| `stem.drums` | `#E07A5F` | `#C45A3E` |
| `stem.bass` | `#8E7CC3` | `#6B58A8` |
| `stem.vocals` | `#E8A5B8` | `#C0607D` |
| `stem.other` | `#6FB3A8` | `#3E8A7E` |
| `stem.guitar` | `#C9A86A` | `#9A7A3A` |
| `stem.piano` | `#8FB3D9` | `#4F7FB0` |
| `stem.aux` | `#9DBF7A` | `#5F8A3A` |
| `section.1` (§4.4.7: six muted greys, none a stem colour: §5.1) | `#7B8794` | `#5C6773` |
| `section.2` | `#918678` | `#756A5C` |
| `section.3` | `#7E9084` | `#5D6F63` |
| `section.4` | `#94808A` | `#75606A` |
| `section.5` | `#7A8F94` | `#587073` |
| `section.6` | `#8D9078` | `#6E7058` |

**State rules**
- An "on" control is filled, an "off" control is only outlined. The difference never depends on color alone.
- Solo on = `--accent` fill. Mute on = `--mute` fill.
- `Raw | Prep` is a segmented control whose selected half uses `--bg-2` with a `--text-2` border, never `--accent`.
- A silent row (muted, or silenced by another stem's solo) draws its waveform greyed and faded (`--silent-opacity`) and says "muted" or "silenced by solo". A soloed stem is never dimmed. Audio that only has not played yet keeps its colour under `--unplayed-veil`.
- A Hybrid Bus row that is off dims its values by colour, never by opacity, because they can still be edited: numbers in `--text-2`, the slider's fill in `--line-strong`.
- One primary (accent) button per screen.
- Controls are at least 44 px high where the mockups show it, and never under 24 × 24 px.

Every text/background pair must meet WCAG AA (4.5:1 for body text). Stem colors are used for waveforms and strip accents, never as the only signal: names and icons always accompany them.

- **Type (studio):** Inter (UI), JetBrains Mono (numbers, timecode) with `font-variant-numeric: tabular-nums`. Scale: 11/12/13/15/18/24.
- **Spacing:** 4 px grid. **Radius (studio):** 6 px (controls), 10 px (panels). **Elevation:** borders over shadows in dark mode.
- **Motion:** 120–180 ms ease-out for UI transitions. No motion on meters other than the data itself. Respect `prefers-reduced-motion`. The opening (700 ms at most) is the one exception to the timing.
- **Window:** at least 1024 × 700. No page scrolls sideways at that size.

### 5.5 Interaction details
- Everything works by keyboard, has a visible focus ring, and reads a clear name and value in VoiceOver.
- Keyboard: `Space` play/pause · `Enter` return to start · `M`/`S` mute/solo focused track · `⇧M` add section marker · `⌥1`–`⌥4` monitor mode · `⌘Z/⇧⌘Z` undo/redo (document-level snapshots; the history belongs to the open project and survives switching between Mix and Split, and is dropped only when the project closes or the core rewrites it, as a prep run does, §4.5) · `⌘B` exact preview, on Master · `⌘E` the Export button, on Export, also from a text field.
- **Tooltips:** one shared tooltip on the less obvious controls: the four steps; Raw, Prep, the Prep Preset cards and the guide; Match to song, Before, After, Level, Tone, Make room, Glue, the nudge, Solo, Mute, the cuts and the monitor modes; the sounds, "Earlier version", Reset, the sliders, the compare switch, the exact preview and the check; the export files and quality. Each is one plain sentence of at most 15 words. It shows on hover and on keyboard focus, `Esc` closes it (and nothing else), it can be hovered, never covers its own control, and is the control's description for VoiceOver.
- Solo: click Solo = exclusive solo · ⌘-click = add/remove from solo. `S` = exclusive solo of the focused track, `M` = mute; both follow the §4.4.3 rules.
- `Space` = play/pause, `Enter` = return to start, on the screen that shows. Both are ignored while a dialog or alert dialog is open, on key repeat, with ⌘, ⌃, ⌥ or ⇧ held, and while the focus is on a control that uses the key itself (button, link, text field, checkbox, radio, select, text area, disclosure summary, editable text). A slider is not one of these.
- `M`/`S` act on the focused stem row, also from a control inside it. They are ignored on key repeat, with a modifier held and while a dialog is open. The letter is the keyboard layout's own, or the key's position on a non-Latin layout.
- A mouse click on a control in a stem row leaves the row focused, so `Space` still plays.
- Faders: drag; `Shift` for fine control; double-click resets; click the value to type an exact number.
- Drag & drop: audio onto the timeline adds an aux layer at the drop position, snapped if Snap is on. Audio onto the Library creates a project. On Split, a WAV or AIFF onto the empty New drums area loads it as the drum loop.
- Empty states always state the next action ("Drop a WAV, FLAC or MP3 here to start a new song").
- Errors: a human sentence + one primary fix + "Copy diagnostics" (redacted log bundle). A Hybrid Bus kernel or worklet that fails to load is such an error on Mix: the bus never plays on without it silently.

### 5.6 Decided: where the redesign met a rule outside §5

Decided by the maintainer on 2026-12-24. Nothing is open.

| # | Point | Decision |
|---|---|---|
| 1 | Stop (§4.4.3) | Stays: a small button next to Play on Split and Mix |
| 2 | "Original or Separated" (§4.4.1, §4.4.3) | Left out |
| 3 | "Fit the drums" without a loop (§4.8.13 H3) | Shows whenever a Hybrid Bus exists. Controls that need the loop are off and say why; Room, Glue and the Bus switch stay usable |
| 4 | Lo-fi card (§4.8.10) | "Gentle tape warmth. Drums and vocals stay clean unless you turn them on." |
| 5 | Six-stem card (§4.8.10) | "Adds guitar and piano. Piano is often weak." |
| 6 | Removal with the user's own Demucs (§2.6, §3.9) | Gone: there is no engine to remove (§2.6) |
| 7 | Text for the user's own Demucs (§2.6) | Gone |
| 8 | How warnings end (§4.8.13) | Alignment: the user places the loop. Inputs changed: a re-run. Tempo: a new loop or a new BPM. An error: a successful retry. Any other match warning: "Dismiss", not stored, and it can return after the next match |
| 9 | The time on Library cards (§4.5) | The existing saved time, labelled "Last saved", and the sort order |

Small read-only core commands and app preferences are allowed for the redesign (Library state, BPM and peaks, the last screen of each song, the opening animation). Project files, audio and renders stay unchanged.

---

## 6. Phased MVP roadmap

### Step 0: Repository bootstrap (≈ ½ day)

GitHub repo, `.gitignore`/`.gitattributes`/`.editorconfig`, directory skeleton (§2.7), then the toolchain scaffold with CI. Done when `main` is pushed, the Tauri window opens in dev and CI is green. CI runs on `macos-15` (pinned; never `macos-latest`, so the image only changes when we choose).

### Milestone 0: Spikes (≈ 1 week, timeboxed; answer questions, ship nothing)

| Spike | Question | Pass criterion |
|---|---|---|
| S1 Web Audio in WKWebView | Can Tauri's macOS webview decode and play 8 × 4-min float32 stems in sync? | No drift after 4 min (null test of 2 identical tracks with one phase-inverted < −80 dB); RAM < 1.2 GB; seek < 150 ms |
| S2 Demucs on MPS | Speed, stability and level fidelity of `htdemucs` on M1 Pro | Throughput recorded; `--float32` stems' sum within ±0.5 dB RMS of source; auto-MPS vs `-d mps` behavior documented |
| S3 Model cache | Where 4.1.0 caches HF weights; does `HF_HOME` redirect it; how to check "cached" offline | Documented commands used by `probe.py` and `fetch_models.py` |
| S4 Packaging | Sign + notarize a Tauri app with PyInstaller `onedir` engine, `uv` and ffmpeg sidecars | Notarized DMG launches on a clean Mac; engine `hello` < 1 s. **Not planned for v1** (no Apple Developer account, §10.1): the clean-Mac launch and `hello` < 1 s checks move to R2/R3 |
| S5 ffmpeg op table | Does the bundled ffmpeg build support every entry in §4.8.6 (per-channel `equalizer`, `asoftclip` oversampling, `amix` normalization, `vibrato` depth mapping)? How fast is it? | Every op compiles, preserves length exactly, and matches its numpy reference within −60 dB residual; 4 stems × 4 min prepped in ≤ 5 s on M1 Pro |
| S6 WASM in AudioWorklet | Can WKWebView instantiate a WASM module inside an AudioWorklet and run the `dsp-kernels` glue compressor + envelope follower for 8 stereo tracks in real time? | No dropouts at 128-frame quantum on M1 Pro; CPU < 15 % of one core; output matches the PyO3 build bit-for-bit on fixtures (same f64 math) or within −120 dBFS **Result (2026-12-22, M2): pass.** CPU is provisional and dropouts are judged by evidence and listening, not counted; see `spikes/wasm-worklet/RESULTS.md` |

### Milestone 1: Engine wrapper + pre-flight installer

*History: the installer, discovery and probe were built as below and later removed (§2.6). Their acceptance lines no longer apply.*

**Scope:** Tauri shell; Rust state machine (§3) with all states; discovery + probe; installer with journal/resume; engine sidecar skeleton (`hello`, `importSource`, `peaks.build`, `analyze.bpm`); separation job queue with progress and cancel; minimal Split screen; Settings ▸ Separation engine (binding info, re-scan, remove separation engine).

**Acceptance**
- Clean Mac (no Python, no Homebrew): consent → install → smoke test → Ready, with no terminal. Measured disk usage is recorded in `install-estimates.json`.
- Existing `~/demucs-env` with Demucs 4.1.0 is detected and bound with zero prompts. A Finder launch (minimal PATH) still finds Homebrew installs.
- Killing the network mid-install shows `E_PIP_NETWORK` or `E_MODEL_NETWORK`. Retry resumes without re-downloading finished parts.
- Force-quitting mid-install leads to `ResumePrompt` on next launch, and both choices work.
- Exit at consent writes nothing outside logs.
- Rust state-machine unit tests cover every transition in §3.3 (table-driven).
- 4-stem separation of a 4-min track on Apple Silicon shows real progress, can be cancelled within 3 s, and leaves no temp files.

**Out of scope:** mixer, mastering, Windows/Linux.

### Milestone 1.5: Prep Presets & stem export

Ships the first end-to-end useful product: AI sketch in, DAW-ready stems out. It doesn't need the mixer.

**Scope:** Prep Preset schema + validator (§4.8.4); planner (§4.8.5); `prep.derive`; op compiler + ffmpeg runner (§4.8.6); linked stem gain (§4.8.7); the 4 built-in Prep Presets (§4.8.10); `prep.json` caching; custom Prep Presets (§4.8.12: All step settings, Save as Custom, rename/delete, load-time validation); Split screen with Prep Preset cards, knobs and plan line; stem player: one synced transport, Solo/Mute per §4.4.3, live playhead + played progress, per-stem level meter; Export Stems dialog (§4.8.9).

**Acceptance**
- Changing the Prep Preset or any knob after separation **never** spawns Demucs (asserted from the job log).
- `minus` derivation: `drums + no_drums − source.44k1` (the conformed source, §4.3) ≤ −100 dBFS peak residual.
- Every prepped file's length equals its input exactly (0 samples difference), for every op and every built-in Prep Preset.
- Each op's ffmpeg output matches its numpy reference within −60 dB residual (golden tests).
- With linked gain, the level ratios between prepped stems equal the ratios produced by the ops alone (±0.01 dB).
- An imported Prep Preset with an unknown op, extra field or out-of-range value is rejected, and the error names the JSON path.
- Exported stems pass the chunk-walker test (`fmt `, `data` only).
- Prep of 4 stems × 4 min ≤ 5 s on M1 Pro (target, revisited after S5).
- A saved custom Prep Preset reloads after restart with identical values and the same `presetHash`. A hand-edited custom file that adds, removes or reorders a step is rejected with the I6 reason. Saving over a custom Prep Preset bumps its version and produces a new cache folder.
- *(removed)* Raw Stems (6). *(Now the weights are inside the app; no consent exists.)*
- Lo-Fi Tape Prep with default settings leaves `drums` bit-identical to the raw stem (apart from the shared linked gain).
- Stem player: solo/mute truth-table and interaction tests (§4.4.3).
- The playhead position comes from the audio clock, with no drift against the audio.
- Waveforms are never blank (resize redraw test).
- After Drum Replacement Prep, `no_drums` plays and the drums guide starts muted.
- The default stem export selection is the Prep Preset's main outputs.

### Milestone 2: Multi-track mixer & layering

**Scope:** `ProjectDocument` + autosave; Library; Studio timeline with peaks; transport; channel strips (trim, fader, pan, HPF, LPF, mute, solo); aux layers (drag & drop, offset, loop, snap to BPM grid with first-beat marker); per-track and master meters (peak/RMS, plus correlation on the master; no live LUFS meter); **seam treatment for looping layers** (§4.4.4, `layer.buildLoop`); offline **mix** render in the engine (no mastering yet) + parity test; undo/redo (the history survives Mix ↔ Split); **monitor section** (§4.7.6) next to the master meters; **interval grid, section markers and loudness lane** (§4.4.7); `ProjectDocument` v3.

**Acceptance**
- Every seam gate of §4.4.4: seam energy, untreated fixtures, white noise, period.
- 6 stems + 2 layers, 5-min song: playback starts < 300 ms after pressing Space; seek < 150 ms; no audible clicks on mute/solo.
- Parity: engine mix render vs `OfflineAudioContext` residual ≤ −60 dBFS RMS.
- Memory ceiling for the case above ≤ 1.2 GB (webview process), with the 1.0 GB budget for inactive variants in force.
  - **Accepted exception for v1** (maintainer, 2026-12-28). The limit and `just check-memory` are unchanged.
    - **8 tracks of 5 minutes:** up to **1252 MB** measured, because of short graphics spikes on Mix. The cause is only partly proven: at the high moments the extra is graphics surfaces that WebKit keeps counted (about 224 MB instead of 92 MB); what makes it keep them is not known.
    - **8 tracks of 10 minutes:** **2052 MB**, one run, no crash. Gaps were not checked, and it has not been tried on an 8 GB Mac.
- Reopening a project restores the exact mix (round-trip test of `project.json`).
- The Raw/Prep toggle switches during playback with no gap or click. A decoded variant switches at once. One that is not decoded keeps the current file playing, decodes (about 150 ms measured) and crossfades at the same position. The active variants are always decoded, and the other variants stay within 1.0 GB, least recently used dropped first (§4.4.1). v1 and v2 `project.json` files migrate to v3 correctly.
- Monitoring: renders and exports are bit-identical whatever the monitor mode; switching modes during playback produces no click (no step > −60 dBFS); Mono of a signal with L = R equals the input; Side-Only of the same signal ≤ −120 dBFS; Small Speaker magnitude response within ±0.5 dB of the specified filters at 50 Hz, 100 Hz, 1 kHz, 4 kHz and 8 kHz.
- Grid: bar lines land exactly on the boundaries computed from BPM + first-beat marker (±1 px at every zoom level); time lines on exact multiples of the chosen interval.
- Sections round-trip through `project.json`; the loudness curve matches a reference BS.1770 short-term implementation within ±0.1 LU on fixtures.

### Milestone 2.5: Drop-in Drum Layer (hybrid bounce)

**Scope:** **§4.8.14 Drum Loop slot** (states, controls, `Track.drumLoop`, `hybrid.align`); §4.8.11 (loop BPM check, bar-length check, onset cross-correlation auto-align against the drums guide, top-3 alternatives + nudge) and **§4.8.13 Hybrid Bus & Auto-Match**: `ProjectDocument` v4 + migration; `dsp-kernels` crate (WASM + PyO3); worklet and engine implementations of `bandwidth`, `tone`, `autoGain`/`balance`, `sat`, `duck`, `room`, `glue`; duck control files; `hybrid.autoMatch` (timing, swing, bandwidth, tone, loudness, glue bisect); Hybrid Bus panel; "Bounce hybrid" via `render.mix`.

**Acceptance**
- Auto-align: synthetic fixture with known offset → within ±2 ms. Real material → first suggestion accepted in ≥ 80% of listening-test cases.
- Every acceptance gate of §4.8.14: alignment, uncertain, A/B, loop muted, parity.
- Parity: each module alone **and** the full bus, preview (`OfflineAudioContext` running the same worklets) vs engine render ≤ −60 dBFS RMS residual.
- Exact bypass (H5): bus disabled or all modules bypassed → residual vs the M2 mix ≤ −120 dBFS. `duck.depthDb = 0` → duck target unchanged to ≤ −120 dBFS. Both compared after the D trim.
- Latency compensation (H4): an impulse at the same timeline sample on a member track and on a non-member track lands on the same output sample, in preview and in render; in the render it lands on that timeline sample (D trimmed). Toggling the bus or any module during playback doesn't shift timing.
- Control-file alignment: an impulse at a known sample in the loop produces the duck curve's onset at `offset + index − lookahead`, exact to the sample, in preview and render (measured after the D trim), including across loop seams.
- Loudness: after Auto-Match, the key track's integrated loudness is within ±0.5 LU of the guide on the fixture set.
- Bandwidth: a fixture with a 16 kHz brick-wall is detected within ±250 Hz; a full-band fixture → `null`.
- Swing: fixtures straight-vs-60% → `swing-mismatch` warning; straight-vs-straight → none; < 16 onsets → `not-enough-onsets`.
- Glue: bisect reaches a mean gain reduction of 1.5 ± 0.1 dB on the fixture set within 12 iterations.
- Idempotence: running Auto-Match twice on unchanged inputs gives byte-identical `values`. A user-edited (`touched`) field survives a normal re-run; "Reset & Match" overwrites it.
- Undo: one undo step reverts every change made by one Auto-Match run.
- Performance: Auto-Match ≤ 5 s for a 4-min track on M1 Pro; full hybrid bus plays without dropouts (8 tracks).
- Dropout evidence: a worklet has no clock (Spike S6), so dropouts cannot be counted there. The bus counts as dropout-free when, over a run of at least 10 minutes on the reference Mac (an M1 Pro if available, otherwise this M2; record which): its kernels use under 50 % of a 128-frame quantum on a main-thread microbench; no output-clock step over 8 ms in the run with the bus (each such step listed with its timestamp) is larger than the largest step in a run of the same length without the bus; the real bus's CPU is measured in the app (§4.8.13); and listening to the whole run finds no clicks or gaps.

### Milestone 3: Analog mastering chain & batch export

**Plan:** five waves.

| Wave | Contents |
|---|---|
| 1 | Engine: mastering modules, Master Presets, `ProjectDocument` v5 (v6 with the sounds 2.0.0), `render.mix` in blocks, finishing, `render.master` |
| 2 | Engine and core: Mix check; export, stems from the mix, batch. App memory headroom |
| 3 | Live preview, exact preview, compare; Master screen |
| 4 | Export screen; "Bounce hybrid" moves there |
| 5 | Acceptance and the maintainer's listening test |

**Scope:** engine mastering modules (§4.7) + Master Presets; Master screen with live approximation, 30 s exact preview, level-matched compare; **Mix check** (§4.7.7); console tolerance (§4.7.2); export (44.1/48 kHz, song-detail tags, optional MP3, local manifest, names and folders, §4.7.5); stems from the mix (after strip, inserts and duck); batch export, each song with its own Master settings. LUFS, true peak, LRA and correlation are readouts of a render (§4.7.3).

**Acceptance**
- Every finished song measures ≤ −1.0 dBTP (independent check with `ffmpeg -af ebur128=peak=true`) on the full test corpus (songs supplied by the maintainer; synthetic test audio until then), including a deliberately hot fixture.
- Exported WAV chunk list = `fmt `, `data` (+ `LIST` only when user tags are set). Verified by a chunk-walker test.
- 48 kHz export: SR conversion happens before the limiter; TP still ≤ −1.0 dBTP.
- Mono-compatibility: all Master Presets keep correlation > 0.3 on the corpus, and the mono sum of their Stereo Character stays within 0.5 dB of bypass (20 Hz–16 kHz).
- Warm adds no DC offset: its average level is below −80 dBFS.
- Console tolerance: at amount 100 % the mono-sum magnitude response stays within 0.1 dB of bypass (20 Hz–16 kHz); the same seed renders bit-identically; live preview vs bounce ≤ −60 dBFS residual for this module.
- Batch of 10 projects completes unattended. One injected failure doesn't stop the rest, and the summary reports it. Each song has its own Master settings.
- An export never overwrites a file, and a cancelled one leaves no half-written file.
- The mixer, the Hybrid Bus, Auto-Match and every render that existed before M3 stay bit-identical; only with Room on may a render differ, by a peak of −120 dBFS at most.
- Renders are chunked and meet the memory target of §4.7.4. On Master the webview stays within the 1200 MB limit of M2 (for the accepted exception, see §6 M2).
- Opening Master does not change `project.json`. Opening a v4 song never migrates it on disk, and its first save keeps a copy of the v4 file.
- Exact preview: < 3 s once the whole-song measurements are cached, wherever the marker is and without rendering from the start of the song; identical to that part of the finished file; the times of a first and a later run are reported.
- The three Master Presets pass the maintainer's listening test.
- Mix check: each metric matches a numpy reference on golden fixtures; results are bit-identical across runs; a polarity-flipped loop fixture warns on `loop-phase`; a loop unlike the old drums is `unsure` and one placed by hand is `info`; a song more than 1 LU under its target warns on `loudness`; an anti-phase fixture warns on `stereo-phase`; a clipped fixture lists every over; a 4-min render takes ≤ 2 s on M2 with 2 tracks, ≤ 2.5 s with 8, and ≤ 500 MB.

### Release gate R: public distribution (before the first build that leaves this Mac)

Not a feature milestone: a set of conditions that must all hold before any build is given to another person. It runs alongside M1.5–M3 and blocks the first public release, whichever milestone that is. Details in §8.1.

**Scope**
- **R1 Own LGPL ffmpeg/ffprobe:** a GitHub Actions workflow downloads the upstream FFmpeg release tarball, verifies its GPG signature, builds `darwin-arm64` with no `--enable-gpl` / `--enable-nonfree` / `--enable-version3`, and publishes the binaries and both source archives as a release with `SHA256SUMS` and a build attestation. It is `.github/workflows/ffmpeg.yml`, which runs `scripts/build-ffmpeg.sh`: FFmpeg 9.0.2 and LAME 3.100 (pinned SHA-256; LAME signs nothing) for macOS 14 or later. A pull request that changes it only builds and tests; the release (`ffmpeg-9.0.2-1`, a pre-release, so that GitHub never shows it as the latest) is made only when the maintainer starts the workflow by hand on `main`. `scripts/sidecars.json` and the source offer point at that release, and `scripts/release.sh` stops if ffmpeg comes from anywhere else. Third-party prebuilt binaries are allowed for development only.
- **R2 Ad-hoc signing & unsigned release:** a release workflow builds the engine with `scripts/fetch-splitter.sh`, ad-hoc signs (`codesign -s -`) the app and every nested Mach-O (about 210, most of them in `splitter/`), then builds an unsigned DMG/ZIP with `SHA256SUMS` and attaches them to the GitHub Release. Developer ID signing and notarization are deferred past v1 (§10.1).
- **R3 Clean machine:** on a fresh macOS user account and on a Mac with no Python, Homebrew, `uv` or Demucs, with the network off, a song imports, splits in both qualities and exports.
- **R4 Licenses view:** Settings ▸ Licenses lists every shipped component with its license text (§9), generated at build time from the dependency manifests plus the sidecar and model entries.
- **R5 Hygiene:** no hard-coded user paths in code (CI check), dev and packaged builds fully separated (§8.1), final product name and bundle ID decided (§10 #1).
- **R6 Model weights: accepted risk** (maintainer, 2026-12-29; replaces the 2026-12-28 form, under which the weights were downloaded and never bundled). **No license was granted for the Demucs weights**: their maintainer wrote that they are "provided only for scientific purposes" (2022) and that their license "is not clear". The app includes them and the maintainer accepts that risk for v1. It holds only while v1 is free and open source, only `htdemucs` and `htdemucs_ft` are included (no 6-stem model), and Settings ▸ Licenses says plainly that they are included without a license, quotes the maintainer with links, and tells people to check their rights before selling music made with the stems. No pop-up. Charging money reopens this.

**Acceptance**
- A DMG/ZIP built by the release workflow from a tag opens on a second, clean Mac after the one documented first-launch step (README "First launch": Open Anyway, or `xattr -cr /Applications/Dubwren.app`), and separates and exports with the network off.
- `codesign --verify --deep --strict` passes on the `.app` (ad-hoc signature); every Mach-O inside it carries a valid ad-hoc signature, including every `.so`/`.dylib` of both engines.
- The release's `SHA256SUMS` lists the DMG/ZIP, and `shasum -a 256 -c SHA256SUMS` passes on the downloaded file.
- The bundled ffmpeg's SHA-256 matches our own release's `SHA256SUMS` before the app is signed (signing rewrites every Mach-O), and `check-ffmpeg-lgpl.sh` passes on it.
- Settings ▸ Licenses shows FFmpeg (LGPL-2.1+, with source offer), LAME (LGPL), Demucs (MIT), Tauri (MIT/Apache-2.0), the dependencies of both Python engines, each model's weights license and each IR's license.
- The packaged engine answers `engine.hello` in < 1 s (CI's 3 s allowance is for unpackaged dev runs only).
- A CI check fails on `/Users/`, `~/demucs-env` or any absolute home path outside tests.

### Later (post-MVP candidates)
Windows/Linux (CUDA locks; WebView2/WebKitGTK audio validation) · native playback backend if needed · **groove lock** (slice-and-shift the loop toward the guide's micro-timing, §4.8.13) · full-band sidechain pumping as an opt-in effect · tempo-matched layers (licensing decision) · key detection · project templates · stem-level "replace drums" workflow with transient alignment · the latest render's curve in the loudness lane, and "Bounce 30 s" on a section (§4.4.7).

---

## 7. Testing strategy (summary)

| Layer | Tooling | Focus |
|---|---|---|
| Rust core | `cargo test` | The engine check, the isolated environment of a split, progress parser against recorded Demucs stderr fixtures |
| Engine | `pytest` | DSP golden files (generated sine/noise/impulse fixtures, never copyrighted audio), true-peak limiter worst cases, BPM estimator on a labeled synthetic set, WAV chunk walker, schema validation |
| Contracts | JSON Schema tests | TS ↔ Pydantic generated types match; old `schemaVersion` migration |
| UI | Vitest + Testing Library (jsdom, mocked `invoke`), axe-core | Mixer interactions; accessibility checks (axe) |
| Parity | Headless Chromium `OfflineAudioContext` vs engine | §4.6 |
| Prep Presets | `pytest` + bundled ffmpeg | Per-op golden tests vs numpy references; length invariant (I1); validator rejection cases (I2); compiler output never contains characters outside the filter-name table and numbers (I3, fuzzed); planner cache decisions; derive null test |
| Hybrid bus | `pytest` + headless Chromium `OfflineAudioContext` + `cargo test` (dsp-kernels) | Per-module and full-bus parity (≤ −60 dBFS); exact bypass (≤ −120 dBFS); latency-compensation impulse alignment (H4); control-file impulse alignment incl. loop seams; Auto-Match fixtures (loudness, bandwidth, swing, glue bisect), idempotence, `touched` protection; WASM vs PyO3 kernel equality |
| Monitoring & timeline | Vitest + headless Chromium `OfflineAudioContext` + `pytest` | Monitor-mode signal tests and click test; exports independent of monitor mode; grid placement math; section round-trip; loudness-curve accuracy |
| Loop seams (M2) | `pytest` + headless Chromium `OfflineAudioContext` | §4.4.4 gates in preview and render: sine fixtures at 4 frequencies × 12 start phases in both modes, untreated fixtures that must click, white noise, 64-repeat period |
| Mix check | `pytest` + Vitest | Each metric vs a numpy reference on golden fixtures; bit-identical across runs; polarity-flip, anti-phase and clipped fixtures; time and memory budget; badge strip, stale badge and jump-to-range |
| Real engine | `cargo test --test separate_real -- --ignored`, run by hand after `just fetch-splitter`; not in CI | A real split with the engine that ships; `scripts/tests/run.sh` checks that a wrong checksum fails the engine build |
| Performance | Benchmarks recorded per release | Separation throughput, render speed, playback start, memory |

---

## 8. Security, privacy & distribution

- **No network.** The app downloads nothing. No update check is built (§10 #12). No telemetry.
- **Process spawning:** argument arrays only, never shell strings. User-chosen paths are canonicalized before use.
- **No user command execution:** the app never runs user-supplied commands or scripts (no post-export hooks). Automation stays outside the app (Folder Actions / Shortcuts).
- **Asset protocol scope:** read-only, limited to the projects root and the app cache.
- **Prep Presets are data, not code:** imported Prep Preset files are validated against the closed op vocabulary (§4.8.4, I2–I3). No field is ever passed to ffmpeg as text, so a shared Prep Preset can't use file-reading filters or inject arguments.
- **Tauri capabilities:** least privilege: the file-open dialog and core events. There is no shell plugin; the Rust core starts the sidecars itself.
- **Code signing (v1):** ad-hoc (`codesign -s -`), no Developer ID, no notarization, no hardened runtime (without notarization it protects nothing, and library validation would reject our ad-hoc `.so`/`.dylib`). Every nested binary (`ffmpeg`, `ffprobe`, the engine executable, every `.so`/`.dylib` inside the PyInstaller `onedir` folder, and every Mach-O in `splitter/`) is re-signed ad hoc with `--force`, then the `.app`: Apple Silicon will not run an unsigned or invalidly signed arm64 binary. Gatekeeper still blocks the first launch of a downloaded copy; the README says how to open it. Developer ID + hardened runtime + notarization (one team ID for every nested binary) is the post-v1 path. 
- **Content-Security-Policy (production, `tauri.conf.json`):** `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src ipc: asset:; object-src 'none'; base-uri 'none'; form-action 'none'`. No `unsafe-eval`, no `unsafe-inline`. `'wasm-unsafe-eval'` lets WebKit compile the `dsp-kernels` WebAssembly in the AudioWorklet (§4.8.13) and allows nothing else: no `eval`, no `new Function`. The Vite dev server sends the same policy plus `'unsafe-inline'` in `script-src` (React refresh) and the HMR websocket, in dev only. It never answers 304: WebKit keeps a cached page's old policy when it does. If a UI library that sets inline `style` attributes arrives, add the narrowest `style-src` rule they need, never a global `unsafe-inline`. Windows/Linux builds add `http://ipc.localhost http://asset.localhost`.
- **Logs** redact the home directory to `~` in "Copy diagnostics".

### 8.1 Release readiness (public distribution)

Dubwren is built to be distributed to other producers, not only run on the developer's Mac. These rules apply from now on, and Release gate R (§6) checks them before the first public build.

**What ships inside the app vs. what the user downloads**

| Component | How it reaches the user | Signed by us? |
|---|---|---|
| Tauri app, frozen Python engine (PyInstaller `onedir`, every `.so`/`.dylib`), `ffmpeg`, `ffprobe` | Inside the `.app`, in an unsigned DMG/ZIP from GitHub Releases, with `SHA256SUMS` | Ad hoc only (`codesign -s -`), every Mach-O. No Developer ID, not notarized (§10.1) |
| Separation engine: Python 3.12, Demucs, PyTorch | Inside the `.app` (`Resources/splitter/`, §2.6) | Ad hoc, every Mach-O |
| Model weights | Inside the `.app`, `splitter/models/` | Not code. Settings ▸ Licenses says they are included with no license granted. |

**Rules**
- **No dev tools assumed.** The target user has no Python, Homebrew, `uv` or Demucs, and needs none.
- **No hard-coded paths.** Every location comes from the bundle, the bundle identifier (`~/Library/Application Support/<id>/`, `~/Library/Caches/<id>/`) or the user's choice. A CI check enforces this.
- **Dev and packaged builds are separate.** Dev builds use `./.dev-data/` for projects and a dev-suffixed identifier for app data, so a developer's machine never shares state with an installed release. Sidecars always resolve from the bundle (packaged) or `src-tauri/binaries/` (dev), never from `PATH`.
- **Binaries we ship are binaries we built or pinned.** Release builds use only our own ffmpeg build (R1). Every sidecar and every part of the separation engine is verified by SHA-256 before it is bundled.
- **One script makes a release.** `.github/workflows/release.yml` (macos-15) runs `scripts/release.sh`, and so can the maintainer's Mac: lint, all tests, `just bundle`, an ad-hoc signature on every nested Mach-O and then on the app, one DMG with a shortcut to Applications, and `SHA256SUMS`. It stops if `scripts/sidecars.json` takes ffmpeg from anywhere but a release of raday146/dubwren, a signature is not valid, a Mach-O is not arm64 or needs more than macOS 14.0, a file names a private folder, the DMG is 2 GiB or more, or the app copied out of the DMG does not start and split a generated tone in both qualities with the network blocked. Started by hand, the workflow only keeps the DMG for 3 days. A tag `v*` makes a **draft** release; only the maintainer publishes it.
- **One place for the version:** `src-tauri/tauri.conf.json`. The app and the DMG's name take it from there, and a tag that does not match it stops the release.
- **Secrets stay in CI.** The updater key, and any signing certificate or notary key added after v1, live only in GitHub Actions secrets, never in the repo or on disk in the workspace (`.gitignore` already blocks `*.p12`, `*.p8`, `*.cer`).
- **License obligations ship with the app.** The LGPL text, the FFmpeg source offer (pointing at the exact upstream tarball and our build workflow), LAME's license and the generated Licenses view are part of every release bundle (R4).
- **The name is final first.** The bundle identifier names the user's data folders and the signing identity; changing it after a public build orphans data (§2.7). §10 #1 must be decided before R closes.

## 9. Licensing check (ship-blocking review in M1)

| Component | License | Note |
|---|---|---|
| Tauri | MIT / Apache-2.0 | OK |
| Demucs, PyTorch and their dependencies | MIT, BSD, Apache-2.0, MPL-2.0 and others | Bundled; license texts in Settings ▸ Licenses. `lameenc` is LGPL-3.0-or-later with LAME 4.0 (LGPL) inside: ship both texts and source links |
| uv | MIT / Apache-2.0 | Build and dev tool; not shipped |
| FFmpeg | **LGPL** build only | Must be an LGPL configuration (no `--enable-gpl` components); ship license and source offer. Development may use a pinned, attested third-party build; **release builds use only our own CI build from GPG-verified upstream source** (Release gate R1, §8.1) |
| LAME (linked into our ffmpeg) | LGPL | Ship its `COPYING` alongside FFmpeg's notice |
| numpy / scipy / soundfile | BSD-style | OK in the frozen engine |
| libsndfile (inside `soundfile`), with mpg123 and LAME | LGPL | A separate dynamic library; ship its license and source links. Its Ogg, Vorbis, FLAC and Opus codecs are BSD-style |
| Spotify `pedalboard` | GPL-3.0 | **Avoided** (would force GPL on the app) |
| `aubio` | GPL-3.0 | **Avoided** (BPM done in-house) |
| Rubber Band | GPL or commercial | Deferred (time-stretch) |
| Model weights | **None granted** for `htdemucs` and `htdemucs_ft` | Bundled; accepted risk for v1 (§6 R6) |
| Room impulse responses | Must be self-recorded or CC0 | Each IR ships with its source and license in Settings ▸ Licenses |

Re-check each license at the release it ships. This table reflects my understanding as of this draft, not legal advice.

## 10. Open questions

1. **Final product name and bundle ID.** **Decided** (maintainer, 2026-12-29): the name is **Dubwren** and the bundle ID `io.github.raday146.dubwren`; the trademark search found nothing similar.
2. **Time-stretching layers:** buy a Rubber Band commercial license, accept a lower-quality permissive stretcher, or keep "matching BPM loops only"?
4. **Copy layers into project** (portable, uses disk) vs reference in place by default?
6. **Windows/Linux timing:** this decides whether WebView2/WebKitGTK validation joins M2 or waits.
10. **IR set for the Hybrid Bus room:** record our own small rooms, or source CC0 IRs? Either way, 2–3 short (0.3–0.6 s) stereo IRs.

### 10.1 Resolved (2026-12-11)

| # | Question | Decision |
|---|---|---|
| 3 | Loudness default | −14 LUFS (decided 2026-12-25). The choices are "As it is", −16 and −14 (§4.7.2) |
| 7 | `no_drums` default method | `minus` (original − drums) by default; "Sum of stems" kept as a UI toggle for tracks with heavy cymbal bleed (§4.8.10) |
| 8 | Lo-Fi Prep drum roll-off | Off by default; enabled by the "Drum tape character" toggle (§4.8.10) |
| 9 | Prep Preset editing in v1 | Value tweaking for all typed steps + "Save as Custom Preset" to local JSON in M1.5; adding/removing/reordering steps and Prep Preset import/export later (§4.8.12) |
| 11 | Kernel strategy | `dsp-kernels` (Rust → WASM for the AudioWorklet + PyO3 for the engine), built with the `libm` crate, confirmed by Spike S6 on 2026-12-22. No JS-worklet fallback (§4.8.13, ADR-0017) |
| 5 | Pricing and license of v1 | Free and open source. Our own code under MIT; dependencies and model weights keep their own terms (2026-12-28) |
| 12 | Updates for public builds | Manual: the user downloads the new DMG/ZIP (2026-12-28) |
| 13 | Apple Developer account and notarization for v1 | No account for v1 (decided 2026-12-24). v1 ships unsigned through GitHub Releases: the app and every nested Mach-O are ad-hoc signed, the DMG/ZIP comes with `SHA256SUMS`, and the README tells users how to open it the first time (Privacy & Security ▸ Open Anyway, or `xattr -cr /Applications/Dubwren.app`). Developer ID signing and notarization are deferred; Spike S4 is not planned for v1 (§6 R2, §8, §8.1) |

---

## Appendix A — IPC contracts

### A.1 UI → Core (Tauri commands)

Payload keys are camelCase. A failed command rejects with a human-readable string.

**App**

| Command | Payload | Returns |
|---|---|---|
| `engine_hello` | — | `{ version, protocol: 1, capabilities: string[] }` |
| `diagnostics_bundle` | `{ report: string }` | `string` (the report plus the last 200 lines of the engine log, home folder written as `~`, §8) |

**Projects**

| Command | Payload | Returns |
|---|---|---|
| `import_dropped_file` | `{ path: string }` | the `analyze.importSource` result (A.3) plus `projectDir`; this creates the project |
| `project_list` | — | last saved first: `{ projectDir, name, sr, channels, durationSec, lufsI: number\|null, truePeakDbtp: number\|null, warnings: string[], importedAt: number, savedAt: number, bpm: number\|null, stemCount: 4\|6\|null, hasGuide: boolean, hasDrumLoop: boolean, hasExports: boolean, peaks: string\|null, sound: "safe"\|"warm"\|"vintage", exportProblem: string\|null }[]`. It only reads. `savedAt` is the document's `updatedAt` in ms (`importedAt` without a readable document), `stemCount` is null until the song is separated, `sound` is the Master Preset the song is finished with (the default one when it was never mastered), `exportProblem` is why it can't be exported (null when it can), `peaks` is the source's existing 4096-level peak file. `hasExports` says that exported audio is in the song's own folder. `name` is the source file's name without its extension; `importedAt` is in ms since 1970 (0 when unknown) |
| `project_trash` | `{ projectId }` | `void`. Moves the project folder to the macOS Trash (§5.3). Rejects while a job has the project, also an export started from another one, and when macOS cannot move it; the folder then stays |
| `source_waveform` | `{ projectId }` | `TrackFile` = `{ name, wav, channels, frames, sampleRate, peaks: { spp, path }[] }` |
| `estimate_project_bpm` | `{ projectId }` | `{ bpm, confidence, alternatives: number[], project: { value, source: "estimated"\|"user" } }` (`project` is what is saved: a tempo the user set wins) |
| `save_project_bpm` | `{ projectId, value: number, source: "estimated"\|"user" }` | `void` |
| `project_open` | `{ projectId }` | `ProjectDocument` (built or migrated first when needed; from v5 on, the migration is in memory only, §4.5) |
| `project_save` | `{ doc: ProjectDocument }` | `{ saved: true, updatedAt }`, or `{ saved: false, doc }` when `doc` is not based on the revision on disk (the current document comes back). Rejects a document that breaks the schema, naming the path; the file is not touched |
| `layer_import` | `{ projectId, path }` | `{ id, name, file, trackFile: TrackFile, warnings: string[] }`: copies `path` into `layers/` as `<id>.original.<ext>`, conforms it to a float32 stereo 44.1 kHz `layers/<id>.wav` (`layer.import`, A.3) and builds its peaks. The UI adds the track to the document (§4.4.4). Rejects a file with no audio or over 30 minutes |
| `layer_file` | `{ projectId, name, file }` | `TrackFile` of a layer's project-relative `file` (only inside `layers/`), for a layer the document already has |
| `layer_build_loop` | `{ doc, trackId }` | `{ loopFile, periodSamples, seamMode }`: `layer.buildLoop` (A.3) into `cache/loops/`, from the document as the UI has it. A looping layer plays this file, never the raw loop (§4.4.4) |
| `hybrid_build_control` | `{ doc, trackId }` | `{ controlFile, periodSamples }`: `hybrid.buildControl` (A.3) into `cache/control/`, from the document as the UI has it, for the bus's key track. The mix plays this file into the duck targets with the key track's own placement (§4.8.13 step 6) |
| `loudness_curve` | `{ projectId }` | `{ file, hopMs: 100, windowMs: 3000 }`: the short-term loudness curve of the conformed source (`analyze.loudnessCurve`, A.3), written once to `cache/loudness/` and read from there afterwards; `file` is a little-endian float32 per hop (§4.4.7) |

**Separation, prep & export**

| Command | Payload | Returns |
|---|---|---|
| `separate` | `{ projectId, stemCount: 4\|6, model?, advanced? }` | `{ jobId }` (low-level; the UI calls `prep_run`) |
| `prep_list_presets` | — | `PrepPreset[]` |
| `prep_custom_failures` | — | `{ file, path, reason }[]` (custom preset files that failed to load) |
| `prep_plan` | `{ projectId, presetId, params?, quality, advanced? }` | `PrepPlan` (§4.8.5) |
| `prep_run` | `{ projectId, presetId, params?, quality, advanced? }` | `{ jobId }` (separation if needed → derive → apply) |
| `prep_tracks` | `{ projectId }` | `PrepTrack[] \| null`, where `PrepTrack` = `{ id, name, role: "main"\|"guide", label: "guide"\|null, muted, variant: "raw"\|"prepped", raw: TrackFile, prepped: TrackFile\|null, lufsI: { raw: number\|null, prepped: number\|null } }` (`lufsI` from `prep.json`, §4.8.8) |
| `prep_applied` | `{ projectId }` | `AppliedPrep \| null` (§4.8.8: `{ presetId, presetVersion, presetHash, params, quality }`) |
| `prep_set_variant` | `{ projectId, trackId, variant: "raw"\|"prepped" }` | `void` |
| `prep_save_custom` | `{ basePresetId, name, values: PresetValues, overwrite?: boolean }` | `PrepPreset` |
| `prep_rename_custom` / `prep_delete_custom` | `{ id, name }` / `{ id }` | `void` |
| `prep_reveal_custom` | `{ file }` | `void` (shows the preset file in Finder) |
| `export_stems` | `{ projectId, settings: { outputs: string[], includeRaw: boolean, format: "pcm24"\|"float32", sampleRate: "source"\|44100\|48000, template: string } }` | `{ jobId }` |
| `export_show_in_finder` | `{ projectId, dir }` | `void` |
| `export_songs` | `{ projectIds: string[], settings: { files: ("master"\|"mp3"\|"mix"\|"stems")[], sampleRate: 44100\|48000, folder?: string\|null } }` | `{ jobId }` (§4.7.5). One song after another, each as it is saved and with its own Master settings; `folder` is where the audio goes, without it each song's `renders/exports/`. `job://done` carries `{ songs: { projectId, files: { kind, name, path, format: "pcm24"\|"mp3"\|"float32", lufsI: number\|null, truePeakDbtp: number\|null, stems?: { trackId, file }[] }[], manifest: string\|null, error: { code, message }\|null }[], cancelled: boolean }`: every song that was exported or failed (`E_EXPORT_NOT_READY`, `E_EXPORT_FAILED`), in order. After a cancel it is still `job://done`, with `cancelled: true` and the songs that were finished before it. For stems, `path` is their folder. `job://progress` has `kind: "export"`, the phases `mastering`, `mp3`, `mixing` and `stems`, the `projectId` it is at, and `pct` of the whole queue. Rejects no song, no file, `mp3` without `master`, another rate, or a folder that is not there |
| `export_name` | `{ doc }` | `string`: what the files of the document as the UI has it, saved or not, will be called, without their endings (§4.7.5) |
| `export_reveal` | `{ path }` | `void`. Shows an exported file, or the stems' folder, in Finder, in any folder. Only a `path` that `export_songs` wrote since the app started; anything else is refused |
| `job_cancel` | `{ jobId }` | `void` |

**Drum Loop** (§4.8.14). Each command changes `project.json` in one write, so the UI takes it as one undo step, and a reopened project has the loop. There is one loop per project; loading another replaces it.

| Command | Payload | Returns |
|---|---|---|
| `drum_loop_load` | `{ projectId, path }` | `{ jobId }`; `job://done` carries `{ id, name, file, trackFile: TrackFile, bars, loopBpm: number\|null, warnings: string[] }`. Copies a WAV or AIFF into `layers/`, conformed to 44.1 kHz (`layer.import`), refuses it with `E_LOOP_TEMPO` when its tempo is more than 1 % from the project's (`hybrid.checkLoop`, nothing is kept), cuts its length to whole bars (`loop.endSec`, when the file is at least that long), and adds the aux track (`loop: true`, `trimDb` −6, `drumLoop` with `loopBpm` (from `hybrid.checkLoop`, left out when that is `null`) and `seam` `fade`/220, guide muted). The same write creates the Hybrid Bus with its defaults, or gives an existing one the loop as its key track (§4.8.13). Needs a drums guide track (`E_LOOP_NO_GUIDE`) and a project tempo (`E_LOOP_NO_TEMPO`) |
| `drum_loop_align` | `{ projectId, lagSec?: number }` | `{ jobId }`; `job://done` carries `{ lagSec, confidence, alternatives: number[], applied: boolean }`. Runs `hybrid.align` and applies its lag (`method: "auto"`, `nudgeMs` back to 0) when `confidence ≥ 0.5`; below that it returns the top-3 lags (`applied: false`) and does not move the loop: the run's confidence and lags are stored in `drumLoop.align` (`lagSec` stays at the lag the loop is placed at, 0 if none) for the user to pick from. With `lagSec` (a lag the user picked from `alternatives`) the engine is not run again: the lag must be one of the `alternatives` stored in `drumLoop.align` by the last run (else `E_ALIGN_BAD_LAG`, worded), and it is applied with that run's confidence and alternatives whatever the confidence, `method` staying `auto`; `/tracks/<id>/offsetSec` is then added to the Hybrid Bus's `touched` when there is a bus |
| `drum_loop_set_nudge` | `{ projectId, ms }` | `void`. `ms` within ±50, from the base `align.lagSec` (§4.8.14); an existing `align` becomes `method: "manual"`; the nudge is added to the Hybrid Bus's `touched` when there is a bus |
| `drum_loop_clear` | `{ projectId }` | `void`. Removes the track and what the Hybrid Bus kept of it; the loop's file stays in `layers/` so that undo has something to play. Nothing to do when there is no loop |
| `hybrid_bus_create` | `{ projectId }` | `void`. The default Hybrid Bus (§4.8.13) for a project whose loop was loaded before there was one. Refused when there is no drum loop; writes nothing when there is a bus |

`job://progress` for these jobs has `kind: "analyze"`. Core sets `offsetSec = max(0, align.lagSec + nudgeMs / 1000)` (§4.8.14), since a track cannot start before the song (§4.5).

**Auto-Match** (§4.8.13)

| Command | Payload | Returns |
|---|---|---|
| `hybrid_auto_match` | `{ projectId, mode: "fill"\|"reset" }` | `{ jobId }`; `job://done` carries `{ patch, record }`: the engine's `hybrid.autoMatch` result (A.3) for the project as saved. A root-relative document patch (pointer → value) and the `AutoMatchRecord` for the UI to apply as one undo step; nothing is written to `project.json` here. `job://progress` has `kind: "analyze"` and the phases `aligning`, `analyzing` and `fitting-glue`. A mode other than the two ends the job with `job://error` and `E_MATCH_BAD_MODE` (the command's own `Err` is a message only, so the check is in the job); every other failure is `E_MATCH_FAILED` with the engine's message (no Hybrid Bus, no key track, no tempo, …) |
| `hybrid_inputs_hash` | `{ doc }` | `string`: `hybrid.inputsHash` (A.3) of the document as the UI has it, saved or not. Compare it with `hybridBus.autoMatch.inputsHash`. Rejects with the engine's message (no Hybrid Bus, no key track, no tempo, a missing file) |

**Mix check and exact preview** (§4.7.7, §4.7.3)

| Command | Payload | Returns |
|---|---|---|
| `mix_check` | `{ projectId }` | `{ jobId }`; `job://done` carries the `MixCheckResult`. Takes the whole finished song as saved, at 44.1 kHz (`render.finished`, A.3), and measures it (`analyze.mixCheck`, A.3). `job://progress` has `kind: "analyze"` and the phases `rendering` (the render's own progress, up to 90 %) and `checking`. Every failure is `E_MIX_CHECK_FAILED` with the reason in words. `project.json` does not change |
| `mix_check_id` | `{ doc }` | `string`: the `renderId` a check of the document as the UI has it, saved or not, would have. Compare it with the last result's. Rejects with the engine's message (a missing file) |
| `render_preview` | `{ projectId, startSec, endSec }` | `{ jobId }`; `job://done` carries `{ path, startSec, durationSec, lufsI, shortTermMaxLufs, truePeakDbtp, lra, mixLufsI, songMixLufsI, renderMs }`: the exact preview (§4.7.3) of the project as saved, a float32 WAV in `cache/master/`. `job://progress` has `kind: "render"` and the phase `rendering`, with the render's own progress. `job_cancel` ends it at once. Every failure is `E_PREVIEW_FAILED` with the reason in words |

### A.2 Core → UI (events)

| Event | Payload |
|---|---|
| `job://progress` | `{ jobId, kind: "separate"\|"render"\|"export"\|"analyze", phase: string, pct: number, etaSec?: number, projectId?: string }` (`projectId` only from `export_songs`) |
| `job://done` | `{ jobId, result: object }` |
| `job://error` | `{ jobId, code: string, message: string, retryable: boolean, details?: string }` |
| `job://stems` | `{ jobId, stage: "separation"\|"derive"\|"prep", tracks: PrepTrack[] }` (a prep job's stem rows after each stage, so stems can be played before the run ends) |

### A.3 Core ⇄ Engine (JSON-RPC 2.0, NDJSON on stdio)

| Method | Params | Result |
|---|---|---|
| `engine.hello` | — | `{ version, protocol: 1, capabilities: string[] }` |
| `project.validate` | `{ doc }` | `{ ok: true, doc }` (migrated to the current version) `\| { ok: false, errors: [{ path, message }] }` |
| `analyze.importSource` | `{ input, projectDir }` | `{ name, sourceWav, conformedWav, sha256, sr, channels, durationSec, lufsI, truePeakDbtp, warnings: string[] }` |
| `analyze.bpm` | `{ wav, priorBpm?, priorOctaves? }` | `{ bpm, confidence, alternatives: number[] }` |
| `peaks.build` | `{ wav, outDir, levels?: [256,1024,4096] }` | `{ files: string[], channels, frames, sampleRate }` |
| `render.mix` | `{ doc, projectDir, out, range?: { startSec, endSec }, sampleRate?, tags? }` | `{ path, durationSec }` (float32 WAV, §4.6), at 44100 unless `sampleRate` is 48000. `progress` at every 5 %, phase `render.mix`. `tags` is `{ title, artist, album?, genre?, year?, track? }`: the filled ones go into a `LIST/INFO` chunk (§4.7.5), here and in the next two |
| `render.stems` | `{ doc, projectDir, outDir, sampleRate?, tags? }` | `{ files: { trackId, path }[] }`: the stems from the mix (§4.7.5), one float32 WAV per audible track, `1.wav`, `2.wav` and so on in the order of the tracks; core gives them their names. `progress` as above, phase `render.stems` |
| `render.finished` | `{ doc, projectDir, out }` | `{ path, renderMs }`: the whole finished song at 44.1 kHz at `out`, a hard link to the one in `cache/master/` where the disk allows it (§4.7.3). `progress` as `render.master`; none when the project has the song already |
| `render.preview` | `{ doc, projectDir, range: { startSec, endSec } }` | `{ path, durationSec, lufsI, shortTermMaxLufs, truePeakDbtp, lra, mixLufsI, songMixLufsI, renderMs }`: that part of the finished song as float32, what the master reads there (`shortTermMaxLufs` is its loudest 3 seconds), the loudness of the mix there, and of the whole mix (`null` when there is nothing to measure). `progress` as `render.finished` |
| `render.master` | `{ doc, projectDir, out, sampleRate, range?: { startSec, endSec }, tags? }`, `sampleRate` 44100 or 48000 | `{ path, lufsI, truePeakDbtp, lra, durationSec, renderMs }` (24-bit WAV, §4.7.4), measured on what was written; `lufsI`, `truePeakDbtp` and `lra` are `null` when there is nothing to measure (silence, or a range that is too short). `progress` at every 5 %, phase `render.master` |
| `render.mp3` | `{ wav, out, tags? }` | `{ path, lufsI, truePeakDbtp, lra }`: a 320 kbps MP3 of `wav` at its rate, with the filled tags as ID3v2.3, measured as it decodes (§4.7.5). `progress` at 0.5 and 1, phase `render.mp3`. `E_EXPORT_MP3` when it cannot be written, also by an ffmpeg without the encoder |
| `prep.validate` | `{ preset, parent? }` | `{ ok: true } \| { ok: false, errors: [{ path, message }] }` (structure lock I6 when `parent` is given) |
| `prep.plan` | `{ projectDir, preset, params?, quality, models: [standard, high], advanced?: { overlap?, shifts? } }` | `PrepPlan` |
| `prep.listPresets` | — | `PrepPreset[]` |
| `prep.customFailures` | — | `{ file, path, reason }[]` |
| `prep.saveCustom` | `{ basePresetId, name, values, overwrite? }` | `PrepPreset` |
| `prep.renameCustom` / `prep.deleteCustom` | `{ id, name }` / `{ id }` | `null` |
| `prep.derive` | `{ stemsDir, conformedWav, derive[] }` | `{ files: string[] }` |
| `prep.apply` | `{ preset, params, stemsDir, outDir }` | `{ files: string[], linkedGainDb, presetHash, compiled: Record<stem, string>, cached }` |
| `export.stems` | `{ projectDir, prepDir, settings }` | `{ files: string[], manifest: string }` |
| `hybrid.buildControl` | `{ doc, trackId, projectDir, outDir }` | `{ controlFile, periodSamples }`: the duck control file (§4.8.13) of a looping layer in a project with a bus; `projectDir` finds the layer's file, as in `layer.buildLoop` |
| `layer.import` | `{ input, projectDir, id }` | `{ name, file, durationSec, channels, sr, warnings: string[] }` (`file` is `layers/<id>.wav`, §4.2) |
| `layer.buildLoop` | `{ doc, trackId, projectDir, outDir }` | `{ loopFile, periodSamples, seamMode }` (§4.4.4) |
| `hybrid.align` | `{ doc, projectDir, trackId }` | `{ lagSec, confidence, alternatives: number[] }` (§4.8.11 step 4, §4.8.14): `lagSec` is the alias winner (never negative: the window starts no earlier than 0), `alternatives` the top-3 lags with `lagSec` first. It changes nothing; core applies it |
| `hybrid.checkLoop` | `{ wav, bpm }` | `{ loopBpm: number \| null, bpmOffPct: number \| null, blocked: boolean, message: string \| null, bars, lengthSec, warnings: string[] }` (§4.8.11 steps 2–3): `blocked` when the loop's tempo is more than 1 % from `bpm`; a `warnings` entry when its length is more than 2 % of a bar from a whole number of bars |
| `analyze.mixCheck` | `{ wav, doc, projectDir }`, `wav` the mastered song of `doc` | `MixCheckResult` (§4.7.7); the loop checks read the tracks in `projectDir` |
| `analyze.mixCheckId` | `{ doc, projectDir }` | `{ renderId }`: what `analyze.mixCheck` of this document would give |
| `hybrid.autoMatch` | `{ doc, projectDir, mode: "fill"\|"reset" }` | `{ patch: Record<string /* root-relative JSON Pointer */, number \| string \| boolean \| null>, record: AutoMatchRecord }` (§4.8.13: what each step writes, the pointer rules, `E_MATCH_*`). It changes nothing: core hands the result to the UI. Progress notifications carry the phases `aligning`, `analyzing` and `glue` |
| `hybrid.inputsHash` | `{ doc, projectDir }` | `{ inputsHash }` (§4.8.13): what a match of the document as it is now would record, with the key track where it is |
| `analyze.loudness` | `{ wav }` | `{ lufsI, truePeakDbtp, lra }` of a written stereo file, with the meters of `render.master` (`null` when there is nothing to measure) |
| `analyze.loudnessCurve` | `{ wav, outDir }` | `{ file, hopMs: 100, windowMs: 3000 }` (little-endian float32 short-term LUFS per hop; value i covers the 3 s starting at i × 100 ms, full windows only; silence is −∞) |

Notifications from the engine: `{"jsonrpc":"2.0","method":"progress","params":{"jobId":"…","phase":"limiter","pct":42}}`.

**Cancel.** The engine has no cancel method, because an engine busy with a call can't be asked to stop. What `job_cancel` does depends on what is running:
- **Separation:** the core kills Demucs's process group (§4.3).
- **Stem export:** the core kills the engine's process group, removes the new entries the job left in the exports folder, and the next call starts a new engine.
- **Export (`export_songs`):** the core kills the engine's process group and removes the song's hidden folder, which holds everything it had written; the next call starts a new engine. The same happens when a file takes more than 15 minutes: that song fails, and the next one starts at once. Any other call that is not answered in time stops the engine too, except `engine.hello`, which may only find it slow to start.
- **Prep (derive, apply):** the engine call runs to its end and the job stops at the next stage boundary.
- **Drum loop, Auto-Match and Mix check:** a queued job is dropped; one the engine has started runs to its end and reports its result.

Error codes are strings shared across core and engine (`E_*`), with human messages written where they are shown: by the core, the screen or the engine, wherever the failure is met. There is no single copy deck.

---

## Appendix B — References

- Demucs (maintained fork): https://github.com/adefossez/demucs, including `docs/release.md` (v4.1.0 notes) and `docs/mac.md`
- Demucs on PyPI: https://pypi.org/project/demucs/
- Archived original repo: https://github.com/facebookresearch/demucs
- TorchAudio 2.9 I/O changes (TorchCodec): https://docs.pytorch.org/audio/stable/torchaudio.html
- Web Audio API spec (BiquadFilterNode, StereoPannerNode): https://www.w3.org/TR/webaudio/
- RBJ Audio EQ Cookbook: https://www.w3.org/TR/audio-eq-cookbook/
- ITU-R BS.1770 (loudness & true peak): https://www.itu.int/rec/R-REC-BS.1770
- Tauri 2 sidecars: https://v2.tauri.app/develop/sidecar/
- uv: https://docs.astral.sh/uv/
