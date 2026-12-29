#!/usr/bin/env bash
# Fail if a release build reaches the source folder or looks a program up on PATH (SPEC.md §8.1).
# The compiled binary is searched for the checkout it was built from; core and the engine, for a
# program named without a path. Only literal names are seen: a launch command built from parts is
# covered by src-tauri/tests/packaged_launch.rs.
# Usage: check-release-build.sh <release-binary> [repo-root]
set -euo pipefail

binary=${1:?usage: check-release-build.sh <release-binary> [repo-root]}
root=$(cd "${2:-$(dirname "${BASH_SOURCE[0]}")/..}" && pwd -P)

[ -f "$binary" ] || { echo "no release binary at $binary"; exit 1; }

found=0
# Not the root itself: a macOS binary's symbol table names its object files under target/.
for dir in src-tauri engine resources .dev-data; do
  if LC_ALL=C grep -qaF "$root/$dir" "$binary"; then
    echo "$binary names $root/$dir: a release build must not reach the source folder"
    found=1
  fi
done

# Core's *_tests.rs files are not in the build.
if grep -rnE 'Command::new\("[^/"]+"' "$root/src-tauri/src" --include='*.rs' --exclude='*_tests.rs' ||
  grep -rnE 'shutil\.which|subprocess\.[A-Za-z_]+\(\[?["'"'"'][^/"'"'"']+["'"'"']' "$root/engine/src" --include='*.py'; then
  echo "Programs looked up on PATH (above). Spawn a sidecar by its path, a macOS tool by /usr/bin/..."
  found=1
fi

exit "$found"
