#!/usr/bin/env bash
# Tests for scripts/check-ffmpeg-lgpl.sh and scripts/fetch-sidecars.sh.
# Black-box: fake binaries and file:// "downloads"; no network, no real ffmpeg needed.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(dirname "$HERE")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fails=0
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
expect_ok()   { local name="$1"; shift; if "$@" >"$WORK/out" 2>&1; then pass "$name"; else fail "$name"; sed 's/^/     /' "$WORK/out"; fi; }
expect_fail() { local name="$1"; shift; if "$@" >"$WORK/out" 2>&1; then fail "$name (expected failure)"; else pass "$name"; fi; }
expect_file() { if [ -e "$2" ]; then pass "$1"; else fail "$1"; fi; }
expect_no_file() { if [ ! -e "$2" ]; then pass "$1"; else fail "$1"; fi; }

# A fake ffmpeg: prints a configuration line and a licence blurb, like the real one.
fake_ffmpeg() { # <path> <configuration> <license-line>
  cat >"$1" <<SH
#!/bin/sh
if [ "\$1" = "-L" ]; then echo "$3"; exit 0; fi
echo "ffmpeg version 1.2.3 Copyright (c) the FFmpeg developers"
echo "  configuration: $2"
SH
  chmod +x "$1"
}

LGPL_LINE="modify it under the terms of the GNU Lesser General Public"
GPL_LINE="modify it under the terms of the GNU General Public License"

# ── check-ffmpeg-lgpl.sh ─────────────────────────────────────────────────────
fake_ffmpeg "$WORK/good" "--disable-gpl --enable-libopus" "$LGPL_LINE"
fake_ffmpeg "$WORK/gpl" "--enable-version3 --enable-gpl --enable-libx264" "$GPL_LINE"
fake_ffmpeg "$WORK/nonfree" "--enable-nonfree --enable-libfdk-aac" "$LGPL_LINE"
fake_ffmpeg "$WORK/gpl-by-license" "--enable-libopus" "$GPL_LINE"

expect_ok   "lgpl check accepts an LGPL build"          "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/good"
expect_fail "lgpl check rejects --enable-gpl"           "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/gpl"
expect_fail "lgpl check rejects --enable-nonfree"       "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/nonfree"
expect_fail "lgpl check rejects a GPL licence banner"   "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/gpl-by-license"
expect_fail "lgpl check rejects a missing binary"       "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/nope"
expect_fail "lgpl check fails if any one binary is bad" "$SCRIPTS/check-ffmpeg-lgpl.sh" "$WORK/good" "$WORK/gpl"

# ── fetch-sidecars.sh ────────────────────────────────────────────────────────
# A fake ffmpeg archive (ffmpeg + ffprobe + licences/) and a fake uv archive.
mk_fixture() { # <good|gpl>
  local kind="$1" dir="$WORK/fixture-$1" cfg lic
  rm -rf "$dir"
  mkdir -p "$dir/ff/licenses" "$dir/uvroot/uv-fake"
  if [ "$kind" = good ]; then cfg="--disable-gpl"; lic="$LGPL_LINE"; else cfg="--enable-gpl"; lic="$GPL_LINE"; fi
  fake_ffmpeg "$dir/ff/ffmpeg" "$cfg" "$lic"
  fake_ffmpeg "$dir/ff/ffprobe" "$cfg" "$lic"
  echo "licence text" >"$dir/ff/licenses/COPYING"
  printf '#!/bin/sh\necho "uv 9.9.9"\n' >"$dir/uvroot/uv-fake/uv"
  chmod +x "$dir/uvroot/uv-fake/uv"
  tar -C "$dir/ff" -czf "$dir/ff.tar.gz" .
  tar -C "$dir/uvroot" -czf "$dir/uv.tar.gz" .
}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
mk_manifest() { # <fixture-dir> <ffmpeg-sha> <uv-sha> <out> [ffprobe-sha]
  local d="$1" probe_sha="${5:-$(sha "$1/ff/ffprobe")}"
  jq -n --arg ff "file://$d/ff.tar.gz" --arg uv "file://$d/uv.tar.gz" --arg ffs "$2" --arg uvs "$3" \
    --arg ffm "$(sha "$d/ff/ffmpeg")" --arg ffp "$probe_sha" --arg uvb "$(sha "$d/uvroot/uv-fake/uv")" '{
    target: "test-triple",
    archives: [
      {name: "ffmpeg", version: "1.2.3", url: $ff, sha256: $ffs, lgplCheck: true,
       binaries: {ffmpeg: {path: "ffmpeg", sha256: $ffm}, ffprobe: {path: "ffprobe", sha256: $ffp}},
       licenses: "licenses"},
      {name: "uv", version: "9.9.9", url: $uv, sha256: $uvs, lgplCheck: false,
       binaries: {uv: {path: "uv-fake/uv", sha256: $uvb}}, licenses: null}]}' >"$4"
}
fetch() { SIDECARS_MANIFEST="$1" SIDECARS_DIR="$2" "$SCRIPTS/fetch-sidecars.sh"; }

mk_fixture good
G="$WORK/fixture-good"
mk_manifest "$G" "$(sha "$G/ff.tar.gz")" "$(sha "$G/uv.tar.gz")" "$WORK/good.json"
expect_ok "fetch installs every binary under its target-triple name" fetch "$WORK/good.json" "$WORK/bin1"
for b in ffmpeg ffprobe uv; do
  expect_file "installed $b-test-triple" "$WORK/bin1/$b-test-triple"
done
expect_file "fetch copies bundled licence texts" "$WORK/bin1/licenses/ffmpeg/COPYING"
rm "$G/ff.tar.gz" "$G/uv.tar.gz"
expect_ok "fetch is idempotent (no re-download once verified)" fetch "$WORK/good.json" "$WORK/bin1"

mk_fixture good
mk_manifest "$G" "$(printf 'bad' | shasum -a 256 | cut -d' ' -f1)" "$(sha "$G/uv.tar.gz")" "$WORK/badsum.json"
expect_fail "fetch rejects a wrong checksum" fetch "$WORK/badsum.json" "$WORK/bin2"
expect_no_file "nothing installed after a checksum failure" "$WORK/bin2/ffmpeg-test-triple"

# Archive hash is right, one extracted binary is not what the manifest pins.
mk_fixture good
mk_manifest "$G" "$(sha "$G/ff.tar.gz")" "$(sha "$G/uv.tar.gz")" "$WORK/badbin.json" \
  "$(printf 'bad' | shasum -a 256 | cut -d' ' -f1)"
expect_fail "fetch rejects a binary whose SHA-256 is not the pinned one" fetch "$WORK/badbin.json" "$WORK/bin4"
expect_no_file "no binary installed after a per-binary mismatch" "$WORK/bin4/ffmpeg-test-triple"

# An installed binary that changes on disk is not trusted on re-run: it is fetched and checked again.
mk_manifest "$G" "$(sha "$G/ff.tar.gz")" "$(sha "$G/uv.tar.gz")" "$WORK/tamper.json"
expect_ok "fetch installs for the tamper check" fetch "$WORK/tamper.json" "$WORK/bin5"
echo "tampered" >>"$WORK/bin5/ffmpeg-test-triple"
rm "$G/ff.tar.gz"
expect_fail "fetch notices a tampered installed binary and fails when it cannot re-verify" fetch "$WORK/tamper.json" "$WORK/bin5"

mk_fixture gpl
P="$WORK/fixture-gpl"
mk_manifest "$P" "$(sha "$P/ff.tar.gz")" "$(sha "$P/uv.tar.gz")" "$WORK/gpl.json"
expect_fail "fetch fails the build on a GPL ffmpeg" fetch "$WORK/gpl.json" "$WORK/bin3"
expect_no_file "GPL binaries are removed" "$WORK/bin3/ffmpeg-test-triple"

# ── fetch-splitter.sh ────────────────────────────────────────────────────────
printf 'not a python' >"$WORK/py.tgz"
jq -n --arg url "file://$WORK/py.tgz" --arg sha "$(printf 'bad' | shasum -a 256 | cut -d' ' -f1)" \
  '{lock: "resources/locks/demucs-4.1.0-macos-arm64.txt", python: {url: $url, sha256: $sha}, models: {}}' \
  >"$WORK/splitter.json"
expect_fail "splitter build fails on a wrong checksum" env SPLITTER_MANIFEST="$WORK/splitter.json" \
  SPLITTER_DIR="$WORK/splitter" SPLITTER_CACHE="$WORK/splitter-cache" "$SCRIPTS/fetch-splitter.sh"
expect_no_file "nothing built after a checksum failure" "$WORK/splitter/files.json"

# ── check-hardcoded-paths.sh ─────────────────────────────────────────────────
# Paths are assembled from $U so that this file passes the check itself.
U=/Users H=/home
paths_repo() { # <file> <line>...  -> a fresh git repo holding only that file
  rm -rf "$WORK/repo" && mkdir -p "$WORK/repo/$(dirname "$1")" && git init -q "$WORK/repo"
  local file="$1"; shift
  printf '%s\n' "$@" >"$WORK/repo/$file"
}
paths_check() { "$SCRIPTS/check-hardcoded-paths.sh" "$WORK/repo"; }

paths_repo src/a.ts "const dir = '~/Music';"
expect_ok   "paths check accepts code without home paths" paths_check
paths_repo src/a.ts "const dir = '$U/x/models';"
expect_fail "paths check rejects a home path in code, placeholder or not" paths_check

# Tests, spikes and docs may use a neutral user name, never a real one.
for f in ui/src/a.test.tsx src-tauri/tests/fixtures/a.json src-tauri/src/env/x_tests.rs spikes/s.py SPEC.md; do
  paths_repo "$f" "\"$U/x/a:$U/me/b $U/someone\" '$U/alice/c' $U/John Smith: not.toContain(\"$U/\")"
  expect_ok   "paths check accepts neutral user names in $f" paths_check
  paths_repo "$f" "\"$U/x/a:$U/jdoe/.cache\""
  expect_fail "paths check rejects a real user name in $f" paths_check
done
paths_repo src/a.test.ts "$H/jdoe/x"
expect_fail "paths check rejects a real Linux home too" paths_check
paths_repo src/a.test.ts "$U/meredith/x"
expect_fail "paths check does not take a name for neutral by its prefix" paths_check

paths_repo src-tauri/src/a.rs 'fn a() {}' '#[cfg(test)]' 'mod tests {' "    const H: &str = \"$U/someone\";" '}'
expect_ok   "paths check treats an inline Rust test module as a test" paths_check
paths_repo src-tauri/src/a.rs "const H: &str = \"$U/someone\";" '#[cfg(test)]' 'mod tests {' '}'
expect_fail "paths check still rejects a path above the test module" paths_check
paths_repo src-tauri/src/a.rs '#[cfg(test)]' 'mod testutil;' "const H: &str = \"$U/someone\";"
expect_fail "paths check does not take a test-only mod declaration for a test module" paths_check

D=demucs-env
paths_repo src/a.rs "home.join(\"$D/bin/python\")"
expect_fail "paths check rejects the developer's Demucs env in code" paths_check
paths_repo src-tauri/tests/a.rs "home.join(\"$D\")"
expect_ok   "paths check allows it in tests" paths_check

# ── check-release-build.sh ───────────────────────────────────────────────────
release_repo() { # <core source line> <engine source line> <string in the binary, repo-relative or literal>
  rm -rf "$WORK/rel"; mkdir -p "$WORK/rel/src-tauri/src" "$WORK/rel/engine/src"
  echo "$1" >"$WORK/rel/src-tauri/src/a.rs"
  echo "$2" >"$WORK/rel/engine/src/a.py"
  printf '\000\001%s\000' "$3" >"$WORK/rel/app"
}
release_check() { "$SCRIPTS/check-release-build.sh" "$WORK/rel/app" "$WORK/rel"; }
REL="$(cd "$WORK" && pwd -P)/rel"
OK_RS='Command::new("/usr/bin/open"); Command::new(&config.program)'

release_repo "$OK_RS" 'subprocess.run([ffmpeg])' "/elsewhere/src-tauri"
expect_ok   "release check accepts a build with bundle paths only" release_check
for dir in src-tauri engine resources .dev-data; do
  release_repo "$OK_RS" '' "$REL/$dir/x"
  expect_fail "release check rejects a binary naming the repo's $dir" release_check
done
release_repo 'Command::new("uv").arg("run")' '' ''
expect_fail "release check rejects a program looked up on PATH" release_check
release_repo "$OK_RS" 'path = shutil.which("ffmpeg")' ''
expect_fail "release check rejects a PATH lookup in the engine" release_check
release_repo "$OK_RS" 'subprocess.run(["ffmpeg", "-i", src])' ''
expect_fail "release check rejects a bare program name in the engine" release_check
release_repo "$OK_RS" '' ''
echo 'Command::new("python3")' >"$WORK/rel/src-tauri/src/a_tests.rs"
expect_ok   "release check leaves test-only code alone" release_check
rm "$WORK/rel/app"
expect_fail "release check fails without a binary" release_check

echo
if [ "$fails" -eq 0 ]; then echo "all script tests passed"; else echo "$fails script test(s) failed"; exit 1; fi
