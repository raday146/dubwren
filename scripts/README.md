# scripts

Dev tooling: fetch sidecar binaries (ffmpeg, ffprobe, uv) and the separation engine,, signing and release scripts.

Implements: SPEC.md §2.7. See the root SPEC.md.

## Sidecars

- `sidecars.json` pins each download: version, URL, the archive's SHA-256 and the SHA-256 of every
  binary inside it. It is the single record of the
  bundled versions; core embeds it (`src-tauri/src/sidecar.rs`), so the ffmpeg version can feed the
  Prep Preset hash (SPEC.md §4.8.5).
- `fetch-sidecars.sh` (`just fetch-sidecars`) downloads, verifies and installs them into
  `src-tauri/binaries/` as `<name>-<target-triple>` (git-ignored). Archive and binary hashes are both checked before any binary is executed or installed; a mismatch
  fails the run. Re-running is a no-op once the installed binaries match their pinned hashes.
- `check-ffmpeg-lgpl.sh` fails unless ffmpeg/ffprobe have no `--enable-gpl` / `--enable-nonfree` and
  print an LGPL licence banner. `fetch-sidecars.sh` runs it on every run.
- `tests/run.sh` (`just test-scripts`) tests both scripts with fake binaries and `file://` archives.

## The separation engine

`fetch-splitter.sh` (`just fetch-splitter`; `dev` and `bundle` run it) builds `target/splitter/`
(git-ignored), the engine that ships inside the app (SPEC.md §2.6): the pinned Python from
python-build-standalone, the packages of `resources/locks/demucs-4.1.0-macos-arm64.txt` installed with
their hashes, and the pinned model files from Hugging Face. The pins are in
`src-tauri/src/splitter/demucs.json`. A wrong SHA-256 fails the build. Downloads are kept in
`target/splitter-cache/`; a second run does nothing.

`uv` is a build and dev tool only (`"shipped": false` in `sidecars.json`): it builds the engine and
runs the audio engine of a dev build.

## Release build

`just bundle` freezes the engine, builds the separation engine and builds the unsigned `Dubwren.app` with
`src-tauri/tauri.bundle.conf.json` (`release.sh` signs it; nothing is notarized). A plain `tauri build`
makes no bundle, so there is none without the engine.

`release.sh` makes the DMG that people download (SPEC.md §6 R2): lint, all tests, `just bundle`, ad-hoc
signatures, `target/release/dmg/Dubwren-<version>.dmg` and `SHA256SUMS`. It then runs the app from the
DMG with the network blocked and lets it split a tone. It publishes nothing and keeps away from your
songs. `.github/workflows/release.yml` runs the same script; a tag `v<version>` also makes a draft
release. The version is the one in `src-tauri/tauri.conf.json`.

`check-release-app.sh` holds its checks on the signed app: every Mach-O is arm64, allows macOS 14.0 and
has a valid signature, and no file names a private folder. A name it does not know stops the release:
look at the file it names before adding the name to its list.

`check-release-build.sh` (`just check-release`, also run by CI and `just bundle`) fails when the
compiled app names the checkout it was built from, or when core or the engine looks a program up on
`PATH` (SPEC.md §8.1).

## Hard-coded paths

`check-hardcoded-paths.sh` (`just lint-paths`, SPEC.md §8.1) fails when shipped code names a home
folder or `demucs-env`. Tests, spikes and docs may, but only with a
neutral user name (`x`, `me`, `someone`, `alice`, `John Smith`). `tests/run.sh` covers it too.

To bump a sidecar: change `version`, `url` and every `sha256` in `sidecars.json`, and the matching entry
in `resources/licenses/index.json` (a Rust test checks they agree). The same holds for the
PyInstaller bootloader's entry and the version in `engine/uv.lock`.

### Where the ffmpeg build comes from

FFmpeg publishes source only, so there is no official LGPL macOS binary. The pinned archive is the
`full` darwin-arm64 build of [eli4n/ffmpeg-build](https://github.com/eli4n/ffmpeg-build) release
`9.0.2-r2`: built by that repo's GitHub Actions workflow from the upstream FFmpeg 9.0.2 tarball,
with a build provenance attestation (`gh attestation verify <archive> -R eli4n/ffmpeg-build`) and
`SHA256SUMS`. The pins in `sidecars.json` were taken from that release and the attestation was checked
when they were set; the script itself enforces only the pinned hashes and the LGPL check.

`build-ffmpeg.sh` makes our own build, which replaces that one before the first release (SPEC.md §6 R1):
the same configuration for macOS 14 or later, from FFmpeg's GPG-checked source and LAME's pinned one.
`.github/workflows/ffmpeg.yml` runs it. To publish it, start that workflow by hand on `main`; then take
the archive's URL and the hashes from the release's `SHA256SUMS` into `sidecars.json`, and change
`resources/licenses/ffmpeg/SOURCE-OFFER.md` with it. After a change to the build, raise the last
number of `RELEASE` in the script first.

## Licenses (Settings > Licenses)

`gen-licenses.mjs` writes `ui/src/licenses/generated.json` (git-ignored). `npm run build -w
@dubwren/ui`, and so `tauri build`, runs it first; `just licenses` runs it alone for `just dev`.

- **Picked up by themselves:** Rust crates (`Cargo.lock`), the interface's npm packages, the engine's
  Python dependencies (`engine/uv.lock`) and every lock in `resources/locks/*.txt`. The two Python
  sets are installed into `target/licenses/`, so a cold `uv` cache downloads them once (torch included).
- **Added by hand** (sidecars, models, IRs, runtimes, anything a manifest does not name, such as a
  bundled Python or the PyInstaller bootloader): an object in `resources/licenses/index.json` with
  `name`, `version`, `spdx`, `licenseFiles` (paths in that folder) and `sourceOffer` (path or `null`);
  optional `homepage` and `note`. A sidecar lists its binaries in `sidecars`, an IR its `.wav` paths
  in `files`; the build fails for one with no entry, and for any component with no license text.
- `resources/licenses/spdx/` holds the standard texts used when a package publishes no license file.
