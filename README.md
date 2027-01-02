# Dubwren

**Turn a music sketch into a finished song, right on your Mac.**

Free and open source. No account and no upload. Your music stays on your computer.

![The Dubwren start screen: three songs as cards, each with its waveform, length and tempo, above an area where you can drop a new song](docs/assets/welcome.png)

## How it works

1. **Drop in a song.** Your original file is never changed.
2. **Split it** into drums, bass, vocals and the rest.
3. **Swap the drums.** Add your own loop, and Dubwren helps fit it to the song.
4. **Mix, master and export** as WAV or MP3.

![The Mix screen: the song's music, its old drums on mute and a new drum loop on a timeline, with controls below to fit the drums and set the levels](docs/assets/mix.png)

## Where it runs

| Your computer | Dubwren |
| --- | --- |
| Mac with an Apple chip (M1 or later), macOS 14 or later | [Available](https://github.com/raday146/dubwren/releases/latest) |
| Linux (x86_64) | Planned, after the first Mac release |
| Windows and Intel Mac | Not planned right now |

## Download

The download is about 675 MB, and the installed app takes about 1.4 GB.

1. [Download Dubwren](https://github.com/raday146/dubwren/releases/latest).
2. Drag `Dubwren.app` to your `/Applications` folder.
3. Open it, and follow the steps below when macOS blocks it.

### The macOS warning

Dubwren is not signed with an Apple Developer ID and not notarized, so macOS blocks the first launch of a downloaded copy.

1. Open the app. macOS says it cannot verify it.
2. Open **System Settings ▸ Privacy & Security** and find the message about Dubwren.
3. Click **Open Anyway** and confirm.

If you prefer Terminal, you can instead remove the download flag, then open the app as usual:

```sh
xattr -cr /Applications/Dubwren.app
```

#### Check your download (optional)

A release comes with a `SHA256SUMS` file. In Terminal, run this in the folder that holds both that file and your download:

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
```

The line for your file must say `OK`.

## Questions

### Is it free?

Yes. Dubwren is free, and its own code is open source.

### Does my music leave my Mac?

No. Dubwren works offline, on your Mac. There is no account, no cloud processing and no telemetry.

### Why is the download so big?

The splitter and its models are inside the app, so it works offline.

### Can I sell my music?

We can't promise that. No license was granted for the models that split your songs. Read [the note about the Demucs model weights](#the-demucs-model-weights) before you sell anything made with them.

## For developers

You can build the app yourself.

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
