#!/usr/bin/env bash
# Build, sign and check the Dubwren DMG (SPEC.md §6 R2) into target/release/dmg/, with SHA256SUMS.
# .github/workflows/release.yml runs it, and it runs the same on a Mac with the tools the README
# names. It publishes nothing and asks for no password.
#
# RELEASE_TAG, when set, must be "v" and the version in src-tauri/tauri.conf.json.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

version="$(jq -r .version src-tauri/tauri.conf.json)"
if [ -n "${RELEASE_TAG:-}" ] && [ "$RELEASE_TAG" != "v$version" ]; then
  echo "release: the tag is $RELEASE_TAG, but src-tauri/tauri.conf.json says $version" >&2
  exit 1
fi
# SPEC.md §6 R1: what we ship is our own ffmpeg. The same manifest as scripts/fetch-sidecars.sh.
jq -e '[.archives[] | select(.binaries | has("ffmpeg") or has("ffprobe")) | .url
  | test("^https://github\\.com/raday146/dubwren/releases/download/[^/]+/[^/]+$")] | length > 0 and all' \
  "${SIDECARS_MANIFEST:-scripts/sidecars.json}" >/dev/null || {
  echo "release: ffmpeg is not from a release of raday146/dubwren (scripts/sidecars.json)" >&2
  exit 1
}
[ "${1:-}" != --check-tag ] || exit 0

step=""
step_start=0
step() { # <name>, or nothing to close the last one
  [ -z "$step" ] || echo "── $step: $((SECONDS - step_start)) s"
  step="${1:-}"
  step_start=$SECONDS
  [ -z "$step" ] || echo "── $step"
}

# A panic message names its source file: without these, the folders of whoever built the app ship
# in it. Set for every step, so that nothing is compiled twice.
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=~"$'\x1f'"--remap-path-prefix=$ROOT=dubwren"$'\x1f'"-Cstrip=symbols"

built=target/release/bundle/macos/Dubwren.app
out=target/release/dmg
dmg="$out/Dubwren-$version.dmg"

step "lint"
just lint
step "test"
just test

step "bundle"
# Nothing left from an earlier build goes into a release: not the app, nor the environment that the
# engine is frozen from, nor the kernels that uv keeps whatever the flags were.
rm -rf "$built" "$out" target/engine-freeze engine/build engine/dist
mkdir -p "$out"
(cd engine && UV_PROJECT_ENVIRONMENT=../target/engine-freeze uv sync --quiet --frozen --managed-python \
  --no-default-groups --group build --reinstall-package dsp-kernels)
just bundle
# Signing changes the files, so this is the last moment to compare them with their pins.
for tool in ffmpeg ffprobe; do
  cmp "$built/Contents/MacOS/$tool" "src-tauri/binaries/$tool-aarch64-apple-darwin"
done

step "sign"
xattr -cr "$built"
scripts/check-release-app.sh --machos "$built" | tr '\n' '\0' |
  xargs -0 -n 20 -P 4 codesign --force --sign - 2>"$out/codesign.log" || { cat "$out/codesign.log"; exit 1; }
rm "$out/codesign.log"
codesign --force --sign - "$built"

step "check the app"
scripts/check-release-app.sh "$built"

step "DMG"
work="$(mktemp -d)"
work="$(cd "$work" && pwd -P)"
pid=""
cleanup() {
  [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
  hdiutil detach -quiet "$work/volume" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir "$work/stage" "$work/volume" "$work/home"
cp -Rc "$built" "$work/stage/" 2>/dev/null || ditto "$built" "$work/stage/Dubwren.app"
ln -s /Applications "$work/stage/Applications"
hdiutil create -quiet -volname Dubwren -srcfolder "$work/stage" -format ULMO "$dmg"
rm -rf "$work/stage"
size="$(stat -f %z "$dmg")"
# GitHub takes no release file of 2 GiB or more.
[ "$size" -lt 2147483648 ] || { echo "release: the DMG is $size bytes, 2 GiB or more" >&2; exit 1; }

step "check the DMG"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/volume" "$dmg"
[ "$(readlink "$work/volume/Applications")" = /Applications ]
app="$work/Dubwren.app"
ditto "$work/volume/Dubwren.app" "$app"
hdiutil detach -quiet "$work/volume"
codesign --verify --deep --strict "$app"
shown="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
[ "$shown" = "$version" ] || { echo "release: the app says it is $shown, not $version" >&2; exit 1; }

# With no network, a home folder of its own, and no way to write into the real one.
# Not a function: in the background that would put a shell between this script and the app.
offline=(env "HOME=$work/home" "CFFIXED_USER_HOME=$work/home" "TMPDIR=$work" sandbox-exec -p
  "(version 1)(allow default)(deny network*)(deny file-write* (subpath \"$HOME\"))")
if "${offline[@]}" curl --silent --max-time 10 https://github.com >/dev/null; then
  echo "release: the network is not blocked" >&2
  exit 1
fi

"${offline[@]}" "$app/Contents/MacOS/dubwren" >"$work/app.log" 2>&1 &
pid=$!
engine=""
for _ in $(seq 60); do
  sleep 1
  engine="$(pgrep -P "$pid" -f dubwren-engine || true)"
  [ -z "$engine" ] || break
done
sleep 10 # two health checks
if [ -z "$engine" ] || ! kill -0 "$pid" "$engine" || grep -q "health check failed" "$work/app.log"; then
  echo "release: the app from the DMG did not start" >&2
  cat "$work/app.log" >&2
  exit 1
fi
kill "$pid"
wait "$pid" 2>/dev/null || true
pid=""
echo "the app starts, and its audio engine answers"

"${offline[@]}" "$app/Contents/Resources/splitter/python/bin/python3.12" -I -B -c 'import torch
print("This Mac has a GPU for the split." if torch.backends.mps.is_available() else "NO GPU ON THIS MAC: the split runs on the processor.")'
tests="$(cargo test -p dubwren --test packaged_launch --test packaged_split --no-run --message-format=json |
  jq -r 'select(.executable and .profile.test) | .executable')"
[ "$(wc -l <<<"$tests")" -eq 2 ]
while read -r test; do
  DUBWREN_BUNDLE="$app" "${offline[@]}" "$test" the_bundled --ignored --nocapture
done <<<"$tests"

step "SHA256SUMS"
(cd "$out" && shasum -a 256 "$(basename "$dmg")" >SHA256SUMS && cat SHA256SUMS)
step
echo "$dmg: $((size / 1000000)) MB; the app: $(du -sm "$app" | cut -f1) MB; $((SECONDS / 60)) min in all"
