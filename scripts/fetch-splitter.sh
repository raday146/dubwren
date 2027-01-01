#!/usr/bin/env bash
# Build the separation engine that ships inside the app (SPEC.md §2.6) into target/splitter/:
# Python, the locked packages and the model weights, from their official sources. Nothing of it
# is in git. Every download has a pinned SHA-256 (the adapter's splitter file for Python and the
# weights, the lock file for the packages) and a wrong one is fatal.
#
# Re-running is cheap: a finished build of the same pins is kept, and downloads are cached in
# target/splitter-cache/.
#
# Env overrides (used by the tests): SPLITTER_MANIFEST, SPLITTER_DIR, SPLITTER_CACHE.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="${SPLITTER_MANIFEST:-$ROOT/src-tauri/src/splitter/demucs.json}"
DEST="${SPLITTER_DIR:-$ROOT/target/splitter}"
CACHE="${SPLITTER_CACHE:-$ROOT/target/splitter-cache}"

for tool in curl jq shasum tar uv; do
  command -v "$tool" >/dev/null || { echo "fetch-splitter: '$tool' is required" >&2; exit 1; }
done

sha256_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

fetch() { # <url> <sha256> : prints the path of the verified file in the cache
  local url="$1" want="$2" file="$CACHE/$2" got
  if [ ! -f "$file" ] || [ "$(sha256_of "$file")" != "$want" ]; then
    echo "downloading $url" >&2
    curl --fail --location --silent --show-error "$url" -o "$file.part"
    got="$(sha256_of "$file.part")"
    if [ "$got" != "$want" ]; then
      rm -f "$file.part"
      echo "fetch-splitter: SHA-256 mismatch for $url (expected $want, got $got)" >&2
      return 1
    fi
    mv "$file.part" "$file"
  fi
  printf '%s\n' "$file"
}

LOCK="$ROOT/$(jq -r '.lock' "$MANIFEST")"
STAMP="$(cat "$MANIFEST" "$LOCK" "${BASH_SOURCE[0]}" | shasum -a 256 | cut -d' ' -f1)"
if [ "$(cat "$DEST/.stamp" 2>/dev/null)" = "$STAMP" ]; then
  echo "separation engine: already built"
  exit 0
fi

mkdir -p "$CACHE"
rm -rf "$DEST" "$DEST.tmp"
mkdir -p "$DEST.tmp"

archive="$(fetch "$(jq -r '.python.url' "$MANIFEST")" "$(jq -r '.python.sha256' "$MANIFEST")")"
tar -xzf "$archive" -C "$DEST.tmp" # makes python/
PY="$DEST.tmp/python/bin/python3.12"

# --no-deps: the lock is complete, and leaves hf-xet out on purpose (downloads are never made).
UV_CACHE_DIR="$CACHE/uv" MACOSX_DEPLOYMENT_TARGET=14.0 uv pip install --quiet --python "$PY" \
  --break-system-packages --no-deps --require-hashes --link-mode copy -r "$LOCK"

# What a split never loads: installers, Tk, headers, build tools and the command-line scripts.
L="$DEST.tmp/python/lib/python3.12"
SP="$L/site-packages"
rm -rf "$DEST.tmp/python"/{include,share} \
  "$DEST.tmp/python/lib"/{tcl9,tcl9.0,tk9.0,itcl4.3.9,thread3.0.7,libtcl9.0.dylib,libtcl9tk9.0.dylib,pkgconfig} \
  "$L"/{idlelib,tkinter,turtledemo,ensurepip,test,lib2to3} "$L"/config-3.12* "$L"/lib-dynload/_tkinter* \
  "$SP/pip" "$SP"/pip-*.dist-info "$SP/torch"/{include,share,test} "$SP/torch/bin"/protoc*
find "$DEST.tmp/python/bin" -mindepth 1 ! -name python3.12 -delete
# The app copies files, not links.
find "$DEST.tmp/python" -type l -delete

# The weights, laid out as the Hugging Face cache that Demucs reads offline.
while read -r model repo revision; do
  hub="$DEST.tmp/models/hub/models--${repo//\//--}"
  mkdir -p "$hub/refs" "$hub/snapshots/$revision"
  printf %s "$revision" >"$hub/refs/main"
  while read -r name sha; do
    file="$(fetch "https://huggingface.co/$repo/resolve/$revision/$name" "$sha")"
    cp "$file" "$hub/snapshots/$revision/$name"
  done < <(jq -r --arg m "$model" '.models[$m].files | to_entries[] | "\(.key) \(.value)"' "$MANIFEST")
done < <(jq -r '.models | to_entries[] | "\(.key) \(.value.repo) \(.value.revision)"' "$MANIFEST")

# Compiled ahead: the app never writes into its own bundle. `unchecked-hash` so that a copy with
# new file times still uses them.
find "$DEST.tmp" -name __pycache__ -type d -prune -exec rm -rf {} +
"$PY" -I -B -m compileall -q -j0 --invalidation-mode unchecked-hash -s "$DEST.tmp" \
  "$DEST.tmp/python/lib" >/dev/null

# Every file and its size: what the app checks before a split, to say "damaged" in one sentence.
# A Mach-O file has no size here (only its presence is checked): signing the app rewrites it.
"$PY" -I -B - "$DEST.tmp" <<'PY'
import json, os, sys

root = sys.argv[1]
sizes = {}
for folder, _, names in os.walk(root):
    for name in names:
        path = os.path.join(folder, name)
        with open(path, "rb") as file:
            macho = file.read(4) in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe")
        sizes[os.path.relpath(path, root)] = None if macho else os.path.getsize(path)
with open(os.path.join(root, "files.json"), "w") as out:
    json.dump(sizes, out, sort_keys=True)
PY

printf %s "$STAMP" >"$DEST.tmp/.stamp"
mv "$DEST.tmp" "$DEST"
echo "separation engine: built $(du -sh "$DEST" | cut -f1) in $DEST"
