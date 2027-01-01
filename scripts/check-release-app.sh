#!/usr/bin/env bash
# Fail unless a signed Dubwren.app may leave this Mac (SPEC.md §6 R2, §8.1): every Mach-O in it is
# arm64 only, allows macOS 14.0 and carries a valid signature, and no file names a private folder.
# Usage: check-release-app.sh <Dubwren.app>          all checks
#        check-release-app.sh --machos <Dubwren.app>  list the Mach-O files
#        check-release-app.sh --paths <folder>        only the private folders (needs no Mac)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
MINIMUM=14.0

# GitHub's own build machines, then examples and author names in the sources of Python and of its
# packages. Any other name stops the release: look at the file before adding one here.
KNOWN='runner|alex|Barney|distutils|distutilsN|foo|fooz|guido|guido\.foobar\.txt|kleinber|lysandre|to|trentm|user|wauplin|weif'

machos() {
  # A file with several architectures gets one more line for each of them.
  find "$1" -type f -exec file --no-pad --separator '|' {} + |
    awk -F '|' '$2 ~ /Mach-O/ && $1 !~ / \(for architecture / { print $1 }'
}

private_paths() { # <folder>
  local hits names
  hits="$(LC_ALL=C grep -rlaF "$ROOT/" "$1" || true)"
  if [ -n "$hits" ]; then
    echo "These name the checkout they were built from ($ROOT):"
    head -20 <<<"$hits"
    return 1
  fi
  names="$(LC_ALL=C grep -rhoaE '/(Users|home)/[A-Za-z0-9._-]+' "$1" | sort -u | grep -vE "^/(Users|home)/($KNOWN)$" || true)"
  [ -z "$names" ] && return 0
  echo "Private folders:"
  while read -r name; do
    echo "$name in $(LC_ALL=C grep -rlaF "$name" "$1" | head -5 | tr '\n' ' ')"
  done <<<"$names"
  return 1
}

case "${1:-}" in
  --machos) machos "${2:?a folder}"; exit ;;
  --paths) private_paths "${2:?a folder}"; exit ;;
esac

app=${1:?usage: check-release-app.sh <Dubwren.app>}
found=0
count=0
while read -r bin; do
  count=$((count + 1))
  arch="$(lipo -archs "$bin")"
  [ "$arch" = arm64 ] || { echo "$bin is $arch, not arm64"; found=1; }
  # Old linkers write LC_VERSION_MIN_MACOSX ("version"), new ones LC_BUILD_VERSION ("minos").
  needs="$(vtool -show-build "$bin" | awk '$1 == "minos" || ($1 == "version" && !v) { v = $2 } END { print v }')"
  [ -n "$needs" ] && [ "$(printf '%s\n' "$needs" "$MINIMUM" | sort -V | tail -1)" = "$MINIMUM" ] ||
    { echo "$bin needs macOS ${needs:-(unknown)}, more than $MINIMUM"; found=1; }
  codesign --verify --strict "$bin" || found=1
done < <(machos "$app")
[ "$count" -gt 0 ] || { echo "no Mach-O files in $app"; found=1; }

codesign --verify --deep --strict "$app" || found=1
private_paths "$app" || found=1

[ "$found" -eq 0 ] && echo "$count Mach-O files: arm64, macOS $MINIMUM, signed; no private paths"
exit "$found"
