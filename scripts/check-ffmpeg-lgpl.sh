#!/usr/bin/env bash
# Fail unless every given ffmpeg/ffprobe binary is an LGPL build (SPEC.md §9, ADR-0007).
# Two independent signals: the configure line has no --enable-gpl / --enable-nonfree, and the
# binary's own licence banner (`-L`) says "Lesser General Public License".
# Usage: check-ffmpeg-lgpl.sh <binary>...
set -euo pipefail

[ "$#" -gt 0 ] || { echo "usage: $0 <binary>..." >&2; exit 2; }

status=0
for bin in "$@"; do
  if [ ! -x "$bin" ]; then
    echo "LGPL check: $bin is missing or not executable" >&2
    status=1
    continue
  fi
  config="$("$bin" -version 2>&1 | grep -m1 '^ *configuration:' || true)"
  banner="$("$bin" -L 2>&1 || true)"
  if [ -z "$config" ]; then
    echo "LGPL check: $bin reports no build configuration" >&2
    status=1
  elif printf '%s\n' "$config" | grep -Eq -- '--enable-(gpl|nonfree)( |$)'; then
    echo "LGPL check: $bin is built with --enable-gpl or --enable-nonfree" >&2
    status=1
  elif ! printf '%s\n' "$banner" | tr '\n' ' ' | grep -q 'GNU Lesser General Public'; then
    echo "LGPL check: $bin's licence banner is not the GNU LGPL" >&2
    status=1
  else
    echo "LGPL check: $bin ok"
  fi
done
exit "$status"
