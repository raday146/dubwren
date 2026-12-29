#!/usr/bin/env bash
# Fetch the pinned sidecar binaries (ffmpeg, ffprobe, uv) into the git-ignored sidecar folder,
# named <name>-<target-triple> as Tauri's `externalBin` expects (SPEC.md §2.6, §2.7, §9).
#
# Two SHA-256 gates, both pinned in scripts/sidecars.json, both fatal: the downloaded archive, then
# every binary extracted from it (before any binary is executed or installed). The ffmpeg build must
# also pass scripts/check-ffmpeg-lgpl.sh or the run fails and the binaries are removed. Re-running is
# cheap: binaries already installed with the pinned SHA-256 are not downloaded again.
#
# Env overrides (used by the tests): SIDECARS_MANIFEST, SIDECARS_DIR.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
MANIFEST="${SIDECARS_MANIFEST:-$HERE/sidecars.json}"
DEST="${SIDECARS_DIR:-$ROOT/src-tauri/binaries}"

for tool in curl jq shasum tar; do
  command -v "$tool" >/dev/null || { echo "fetch-sidecars: '$tool' is required" >&2; exit 1; }
done

TARGET="$(jq -r '.target' "$MANIFEST")"
mkdir -p "$DEST"
WORK="$(mktemp -d "$DEST/.fetch.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

sha256_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

installed() { # <archive-json> : every binary is in place and still has its pinned SHA-256
  local a="$1" bin want
  while read -r bin want; do
    [ -x "$DEST/$bin-$TARGET" ] && [ "$(sha256_of "$DEST/$bin-$TARGET")" = "$want" ] || return 1
  done < <(jq -r '.binaries | to_entries[] | "\(.key) \(.value.sha256)"' <<<"$a")
}

lgpl_check() { # <archive-json> <dir> <suffix> : run the LGPL check when the archive asks for it
  local a="$1" dir="$2" suffix="$3" bins=()
  [ "$(jq -r '.lgplCheck' <<<"$a")" = true ] || return 0
  while read -r bin; do bins+=("$dir/$bin$suffix"); done < <(jq -r '.binaries | keys[]' <<<"$a")
  "$HERE/check-ffmpeg-lgpl.sh" "${bins[@]}"
}

purge() { # <archive-json>
  local a="$1"
  while read -r bin; do rm -f "$DEST/$bin-$TARGET"; done < <(jq -r '.binaries | keys[]' <<<"$a")
}

fetch_one() { # <archive-json>
  local a="$1" name url sha tmp
  name="$(jq -r '.name' <<<"$a")"; url="$(jq -r '.url' <<<"$a")"; sha="$(jq -r '.sha256' <<<"$a")"

  if installed "$a"; then
    echo "$name: already installed ($(jq -r '.version' <<<"$a"))"
    lgpl_check "$a" "$DEST" "-$TARGET" || { purge "$a"; return 1; }
    return 0
  fi

  tmp="$WORK/$name"; mkdir -p "$tmp/x"
  echo "$name: downloading $url"
  curl --fail --location --silent --show-error "$url" -o "$tmp/archive"
  if [ "$(sha256_of "$tmp/archive")" != "$sha" ]; then
    echo "$name: SHA-256 mismatch (expected $sha, got $(sha256_of "$tmp/archive"))" >&2
    return 1
  fi
  tar -xf "$tmp/archive" -C "$tmp/x"

  # Hash every binary before anything executes it (the LGPL check runs it), and before installing,
  # so neither a tampered nor a GPL build lands in the sidecar folder.
  while read -r bin rel want; do
    cp "$tmp/x/$rel" "$tmp/$bin"
    if [ "$(sha256_of "$tmp/$bin")" != "$want" ]; then
      echo "$name: SHA-256 mismatch for $bin (expected $want, got $(sha256_of "$tmp/$bin"))" >&2
      return 1
    fi
  done < <(jq -r '.binaries | to_entries[] | "\(.key) \(.value.path) \(.value.sha256)"' <<<"$a")
  lgpl_check "$a" "$tmp" "" || return 1

  while read -r bin; do
    install -m 755 "$tmp/$bin" "$DEST/$bin-$TARGET"
  done < <(jq -r '.binaries | keys[]' <<<"$a")
  local lic; lic="$(jq -r '.licenses // empty' <<<"$a")"
  if [ -n "$lic" ]; then
    rm -rf "$DEST/licenses/$name"; mkdir -p "$DEST/licenses"
    cp -R "$tmp/x/$lic" "$DEST/licenses/$name"
  fi
  echo "$name: installed $(jq -r '.version' <<<"$a")"
}

while read -r archive; do
  fetch_one "$archive"
done < <(jq -c '.archives[]' "$MANIFEST")
