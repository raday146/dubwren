# Dubwren dev tasks. `just --list` shows them.

# Shared by `gen-contracts` and the engine test that checks the committed models are current.
codegen-args := "--input-file-type jsonschema --output-model-type pydantic_v2.BaseModel --target-python-version 3.12 --use-annotated --use-union-operator --disable-timestamp --formatters ruff-format"

default:
    @just --list

# Run the Tauri app with hot reload (starts the Vite dev server).
dev: fetch-splitter
    npm run tauri dev

# Download the pinned, checksummed sidecars (ffmpeg, ffprobe; uv for dev builds only) into src-tauri/binaries/ (git-ignored).
# Idempotent; also fails if the ffmpeg build is not LGPL. Tauri's build script needs them to exist.
fetch-sidecars:
    scripts/fetch-sidecars.sh

# Build the separation engine that ships inside the app into target/splitter/ (git-ignored): Python,
# the locked packages and the model weights, every download checksummed. Idempotent. `dev` uses it too.
fetch-splitter:
    scripts/fetch-splitter.sh

# Write the Settings > Licenses list (`npm run build` does this itself; run it to see the list in `dev`).
licenses: fetch-sidecars
    node scripts/gen-licenses.mjs

# All tests: scripts, Rust, UI (Vitest and headless Chromium), contracts (Vitest), engine (pytest).
test: test-scripts test-resources test-rust test-ui test-audio test-contracts test-engine

test-scripts:
    scripts/tests/run.sh
    node --test scripts/tests/*.test.mjs

# Nothing to test since the installer's scripts went; CI still calls it, so it stays until
# .github/workflows/ci.yml drops the step.
test-resources:
    @echo "no resource scripts to test"

test-rust: fetch-sidecars
    cargo test --workspace

test-ui:
    npm test -w @dubwren/ui

# The mix graph rendered in headless Chromium (Playwright), and against the engine's render
# (parity, which runs the engine with `uv`). Once per machine:
# `cd ui && npx playwright install --only-shell chromium`.
test-audio: build-wasm
    npm run test:audio -w @dubwren/ui

# M2's memory ceiling in the real macOS webview (needs a project with 4 raw + 4 prep stems in
# .dev-data, or pass its folder). Opens a silent window for about two minutes.
check-memory *project: fetch-sidecars build-wasm
    spikes/webaudio-sync/run.sh {{project}}

test-contracts:
    npm test -w @dubwren/contracts

# Everything: the engine's tests, plus the kernels' WASM vs PyO3 comparison. The macOS CI job runs
# `test-engine-core` and leaves that file to Linux's `test-kernels`.
test-engine: test-engine-core
    cd engine && uv run pytest tests/test_dsp_kernels.py

# The engine's tests without the kernels' WASM comparison file (macOS CI: 10x the minutes). The WASM
# is still built: test_hybrid_glue.py compares one signal against it.
test-engine-core: fetch-sidecars build-wasm
    cd engine && uv run pytest --ignore tests/test_dsp_kernels.py

# CI splits `test-engine-core` in two. These files need macOS: the bundled ffmpeg (a macOS binary), and
# for render_preview APFS `clonefile`, without which some of its tests pass without testing anything.
# Linux runs every other file. Both lists come from this one, so no file drops out.
mac_tests := "import_source layer_import loudness_curve mp3 prep_apply prep_builtins prep_compile prep_lofi prep_run render_master render_preview render_stems"

test-engine-mac: fetch-sidecars
    cd engine && uv run pytest $(printf 'tests/test_%s.py ' {{mac_tests}})

test-engine-linux: build-wasm
    cd engine && uv run pytest --ignore tests/test_dsp_kernels.py $(printf -- '--ignore tests/test_%s.py ' {{mac_tests}})

# The kernels' own tests, and the WASM vs PyO3 equality (CI runs this one on Linux).
test-kernels: build-wasm
    cargo test -p dsp-kernels
    cd engine && uv run pytest tests/test_dsp_kernels.py

# rust-toolchain.toml lists the WASM target, but a toolchain that is already installed never gets it
# (`rustup show active-toolchain` succeeds), so add it explicitly. Skipped where there is no rustup.
wasm-target:
    if command -v rustup >/dev/null; then rustup target add wasm32-unknown-unknown; fi

# dsp-kernels (SPEC §4.8.13), one source, two builds. The WASM one, for the AudioWorklet, lands in
# target/wasm32-unknown-unknown/release/dsp_kernels.wasm.
build-wasm: wasm-target
    cargo build --release -p dsp-kernels --target wasm32-unknown-unknown

# The PyO3 one, for the engine: maturin builds it into the engine's environment (cargo on PATH).
build-pyext:
    cd engine && uv sync --reinstall-package dsp-kernels

build-kernels: build-wasm build-pyext

# The kernels' share of a 128-frame quantum on the main thread (SPEC §6 M2.5, the first part of the
# dropout evidence). A measurement, not a test: nothing is asserted and CI does not run it.
# `just bench-kernels 30 8` is 30 s of audio through 8 chains (Spike S6's load).
bench-kernels *args: build-wasm
    node scripts/bench-kernels.mjs {{args}}

# All linters (check only, no writes).
lint: lint-paths lint-rust lint-ui lint-contracts lint-engine

# Freeze the engine (PyInstaller onedir) into engine/dist/dubwren-engine/. It gets an environment
# of its own, without the dev tools, on a uv-managed Python: a Homebrew or system one does not
# survive the move to another Mac.
build-engine:
    cd engine && UV_PROJECT_ENVIRONMENT=../target/engine-freeze uv run --frozen --managed-python --no-default-groups --group build pyinstaller --noconfirm --onedir --name dubwren-engine --specpath build --collect-data dubwren_engine --exclude-module setuptools --exclude-module _distutils_hack --exclude-module packaging src/dubwren_engine/__main__.py

# The unsigned Dubwren.app, both engines inside, in target/release/bundle/macos/ (release signing is R2). Checks
# the binary it built and asks the bundled engine to answer, on temporary folders.
bundle: fetch-sidecars fetch-splitter build-engine build-wasm
    npm run tauri build -- --config src-tauri/tauri.bundle.conf.json
    scripts/check-release-build.sh target/release/bundle/macos/Dubwren.app/Contents/MacOS/dubwren
    DUBWREN_BUNDLE="$PWD/target/release/bundle/macos/Dubwren.app" cargo test -p dubwren --test packaged_launch the_bundled_engine -- --ignored

# A release build may not reach the source folder or look a program up on PATH (SPEC.md §8.1).
# Built as `tauri build` does (custom-protocol); only the binary is read, so an empty ui/dist will do.
check-release: fetch-sidecars
    mkdir -p ui/dist
    cargo build --release -p dubwren --features tauri/custom-protocol
    scripts/check-release-build.sh target/release/dubwren

# No hard-coded user paths (SPEC.md §8.1).
lint-paths:
    scripts/check-hardcoded-paths.sh

lint-rust: lint-rust-app lint-rust-kernels

# The app's crates build on macOS only.
lint-rust-app: fetch-sidecars
    cargo clippy --workspace --all-targets -- -D warnings

# What needs no Mac (CI runs it on Linux).
lint-rust-kernels: wasm-target
    cargo fmt --all --check
    cargo clippy -p dsp-kernels --features py -- -D warnings
    cargo clippy -p dsp-kernels --target wasm32-unknown-unknown -- -D warnings

lint-ui:
    npm run typecheck -w @dubwren/ui
    npm run lint -w @dubwren/ui

lint-contracts:
    npm run typecheck -w @dubwren/contracts

lint-engine:
    cd engine && uv run ruff check .
    cd engine && uv run ruff format --check .

# Regenerate the room's impulse responses (resources/ir, the engine's ir/, ui/src/mix/roomIrs.ts). Deterministic.
gen-ir:
    cd engine && uv run python ../scripts/gen_ir.py

# Regenerate contracts: JSON Schema from the TS types, then the engine's Pydantic models from it.
gen-contracts:
    npm run gen -w @dubwren/contracts
    cd engine && uv run datamodel-codegen {{codegen-args}} --input ../contracts/prep-preset.schema.json --output src/dubwren_engine/prep_preset_models.py
    cd engine && uv run datamodel-codegen {{codegen-args}} --input ../contracts/project.schema.json --output src/dubwren_engine/project_models.py

# Apply formatters.
fmt:
    cargo fmt --all
    npm run format -w @dubwren/ui
    cd engine && uv run ruff format .
