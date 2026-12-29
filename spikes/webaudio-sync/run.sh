#!/usr/bin/env bash
# The memory check (SPEC.md §6 M2), run by `just check-memory`: the app's Mix screen over 8 tracks,
# each with its two variants, 300 s long by default. Usage: run.sh [project-dir] [seconds]
# Tiles the project's 4 raw + 4 prep stems into out/stems, builds, runs.
# S1_SPLIT=1 plays on Split first, with every stem switched to Raw, and then opens Mix. S1_DISTINCT=1 gives it 8 different
# synthetic recordings instead of the project's 4 used twice (kept in out/distinct for the next run).
# S1_MASTER=1 (with Split first) goes on from Mix to Master: live preview, compare, the check, all
# settings, and three exact previews.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
project="$(cd "${1:-$root/.dev-data/Projects/my-song-000000}" && pwd)"
seconds="${2:-}"
export S1_SECONDS="${seconds:-300}"
export PATH="/opt/homebrew/opt/rustup/bin:$PATH"

shopt -s nullglob
ffmpeg=("$root"/src-tauri/binaries/ffmpeg-*-apple-darwin)
raw=("$project"/stems/*/{drums,bass,vocals,other}.wav)
prep=("$project"/stems/*/prep/*/{drums,bass,vocals,other}.wav)
[ -x "${ffmpeg[0]:-}" ] || { echo "no ffmpeg: run 'just fetch-sidecars'" >&2; exit 1; }
[ "${#raw[@]}" -ge 4 ] && [ "${#prep[@]}" -ge 4 ] || { echo "need 4 raw + 4 prep stems in $project" >&2; exit 1; }

rm -rf "$here/out/stems"
mkdir -p "$here/out/stems"
if [ -n "${S1_DISTINCT:-}" ]; then
  (cd "$root/engine" && uv run python "$here/synth.py" "$here/out/distinct" "$S1_SECONDS")
  ln "$here"/out/distinct/*.wav "$here/out/stems/"
else
  tile() { "${ffmpeg[0]}" -v error -stream_loop -1 -i "$1" -t "$S1_SECONDS" -c:a pcm_f32le "$here/out/stems/$2"; }
  for f in "${raw[@]:0:4}"; do tile "$f" "raw-$(basename "$f")"; done
  for f in "${prep[@]:0:4}"; do tile "$f" "prep-$(basename "$f")"; done
fi

vite="$root/node_modules/.bin/vite"
cd "$here"
# Four more tracks over the same audio: a link has its own path, so it is decoded on its own.
[ -n "${S1_DISTINCT:-}" ] || for side in raw prep; do
  for pair in drums:guitar bass:piano vocals:layer1 other:layer2; do
    ln "out/stems/$side-${pair%:*}.wav" "out/stems/$side-${pair#*:}.wav"
  done
done
# Stands for what the engine cuts from the finished song: 30 s, silent like the rest.
"${ffmpeg[0]}" -v error -ss 60 -i out/stems/raw-drums.wav -t 30 -af volume=0 -c:a pcm_f32le out/stems/exact.wav
"$vite" build --config mix/vite.config.ts --logLevel warn
CARGO_TARGET_DIR="$root/target" exec cargo run --release --manifest-path src-tauri/Cargo.toml \
  --features tauri/custom-protocol
