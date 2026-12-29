#!/usr/bin/env bash
# Fail on hard-coded user paths (SPEC.md §8.1, Release gate R5).
# Shipped code may not name a home folder or the developer's Demucs env.
# Tests, spikes and docs may, but only with a neutral user name.
# Usage: check-hardcoded-paths.sh [repo-root]
set -euo pipefail

cd "${1:-$(dirname "${BASH_SOURCE[0]}")/..}"

# "[-]" keeps this file from matching itself. Includes not-yet-added files; skips ignored and binary ones.
{ git grep --untracked -IlzE '/(Users|home)/|demucs[-]env' || [ $? -eq 1 ]; } | LC_ALL=C xargs -0 awk '
  FNR == 1 { lenient = FILENAME ~ /(^|\/)(tests|spikes)\/|\.test\.tsx?$|_tests\.rs$|\.md$/; cfg = 0 }
  # An inline Rust test module (by convention the last thing in its file) is a test too.
  cfg && /^mod [a-z_]+ [{]/ { lenient = 1 }
  { cfg = /^#\[cfg\(test\)\]/ }
  {
    line = $0
    if (lenient) {
      gsub(/\/(Users|home)\/(x|me|someone|alice|John Smith)([^A-Za-z0-9._-]|$)/, " ", line)
      bad = line ~ /\/(Users|home)\/[A-Za-z0-9._-]/
    } else {
      bad = line ~ /\/(Users|home)\// ||
        line ~ /demucs[-]env/
    }
  }
  bad { print FILENAME ":" FNR ": " $0; found = 1 }
  END {
    if (found) print "Hard-coded user paths (above). Derive the path; in tests use a neutral user name such as x or me."
    exit found
  }
'
