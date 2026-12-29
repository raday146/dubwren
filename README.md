# Dubwren

Dubwren is a desktop app for Mac that turns a music sketch into a finished song. It splits a song into drums, bass, vocals and the rest, helps you swap the drums for your own loop and fits it to the song, and lets you mix, master and export as WAV or MP3. It works well for lo-fi and for AI-generated sketches.

It runs on your Mac, offline. There is no account, no cloud processing and no telemetry.

## What you need

- A Mac with an Apple chip (M1 or later)
- macOS 14 or later

## Install

Downloads come with the first release. There is nothing to download yet; until then you can build the app yourself (see below).

When there is a release, drag `Dubwren.app` to `/Applications`.

### The macOS warning

Dubwren is not signed with an Apple Developer ID and not notarized, so macOS blocks the first launch of a downloaded copy.

1. Open the app. macOS says it cannot verify it.
2. Open **System Settings ▸ Privacy & Security**, find the message about Dubwren, click **Open Anyway** and confirm.

Or remove the download flag in Terminal, then open the app as usual:

```sh
xattr -cr /Applications/Dubwren.app
```

A release comes with a `SHA256SUMS` file. To check your download, run this in the folder that holds both:

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
```

The line for your file must say `OK`.

## Build it

On a Mac with an Apple chip you need the Xcode Command Line Tools, Rust (installed with `rustup`; the version is in `rust-toolchain.toml`), Node 22, `uv`, `just` and `jq`.

```sh
npm install
just bundle   # builds target/release/bundle/macos/Dubwren.app
just dev      # or run it with hot reload
```

The first build downloads about 1 GB, including the separation engine and its models.

To test and lint:

```sh
(cd ui && npx playwright install --only-shell chromium)   # once
just test
just lint
```

[SPEC.md](SPEC.md) describes how the app works and is the source of truth. [GLOSSARY.md](GLOSSARY.md) defines the terms, and [docs/adr/](docs/adr/) records the decisions.

## Licenses

Dubwren's own code is under the [MIT license](LICENSE). That license does not cover the Demucs model weights or other people's code ([what it covers](LICENSE-SCOPE.md)). Their licenses are in [resources/licenses/](resources/licenses/), and the app lists them under Settings ▸ Licenses.

### The Demucs model weights

The Demucs model weights that split your songs are included in the app. **No license was granted for them.** Demucs's maintainer wrote: ["The license of the weights is not clear"](https://github.com/adefossez/demucs#license) and "I sadly cannot help granting a license", and in 2022 that they are ["provided only for scientific purposes"](https://github.com/facebookresearch/demucs/issues/327#issuecomment-1134828611).

Before you sell music made with these stems, check that you have the right to.
