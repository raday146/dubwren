#!/usr/bin/env bash
# Build our own ffmpeg and ffprobe (SPEC.md §6 R1, §9) from verified upstream sources, test them and
# lay out what a release of them holds: the archive that scripts/fetch-sidecars.sh can read, the two
# binaries, both source archives and SHA256SUMS. .github/workflows/ffmpeg.yml runs it.
#
# The configuration is that of the third-party build it replaces (`ffmpeg -version` of 9.0.2-full from
# eli4n/ffmpeg-build), on macOS 14 or later. Apple chips only. Needs gpg and the Xcode command line tools.
# Usage: build-ffmpeg.sh <output-dir>
set -euo pipefail

FFMPEG=9.0.2
RELEASE="ffmpeg-$FFMPEG-1" # the last number counts our builds of this version
LAME=3.100
# LAME does not sign its releases.
LAME_SHA256=ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e
# The FFmpeg release signing key, https://ffmpeg.org/download.html#releases. The key itself is
# downloaded; this fingerprint is what is trusted.
FFMPEG_KEY=FCF986EA15E6E293A5644F10B4322F04D67658D8
export MACOSX_DEPLOYMENT_TARGET=14.0

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "${1:?usage: build-ffmpeg.sh <output-dir>}"
OUT="$(cd "$1" && pwd)"

die() { echo "build-ffmpeg: $*" >&2; exit 1; }
[ "$(uname -sm)" = "Darwin arm64" ] || die "needs a Mac with an Apple chip"
command -v gpg >/dev/null || die "'gpg' is required"

# A fixed path, because `ffmpeg -version` shows it.
WORK=/tmp/dubwren-ffmpeg
PREFIX="$WORK/prefix"
rm -rf "$WORK"
mkdir -p "$WORK/gnupg"
chmod 700 "$WORK/gnupg"
export GNUPGHOME="$WORK/gnupg"
trap 'gpgconf --kill all >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

fetch() { curl --fail --location --silent --show-error --retry 3 --proto '=https' "$1" -o "$2"; }

echo "── sources"
cd "$OUT"
fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG.tar.xz" "ffmpeg-$FFMPEG.tar.xz"
fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG.tar.xz.asc" "ffmpeg-$FFMPEG.tar.xz.asc"
fetch "https://ffmpeg.org/ffmpeg-devel.asc" "$WORK/key.asc"
fetch "https://downloads.sourceforge.net/project/lame/lame/$LAME/lame-$LAME.tar.gz" "lame-$LAME.tar.gz"

gpg --batch --quiet --import "$WORK/key.asc"
# VALIDSIG ends with the fingerprint of the primary key. A good signature by any other key is not enough.
status="$(gpg --batch --status-fd 1 --verify "ffmpeg-$FFMPEG.tar.xz.asc" "ffmpeg-$FFMPEG.tar.xz" || true)"
signer="$(awk '$2 == "VALIDSIG" { print $NF }' <<<"$status")"
[ "$signer" = "$FFMPEG_KEY" ] || die "no valid signature by $FFMPEG_KEY on FFmpeg's source"
echo "FFmpeg $FFMPEG: signed by $signer"
echo "$LAME_SHA256  lame-$LAME.tar.gz" | shasum -a 256 -c - || die "wrong SHA-256 for LAME's source"

jobs="$(sysctl -n hw.ncpu)"

echo "── LAME $LAME"
tar -xzf "lame-$LAME.tar.gz" -C "$WORK"
(
  cd "$WORK/lame-$LAME"
  # LAME 3.100 calls functions it never declares, which newer compilers refuse; its config.sub
  # does not know "arm64-apple".
  CC="clang -arch arm64" CFLAGS="-O2 -Wno-implicit-function-declaration" ac_cv_prog_cc_c23=no \
    ./configure --prefix="$PREFIX" --host=aarch64-apple-darwin --build=aarch64-apple-darwin \
    --disable-shared --enable-static --disable-frontend --disable-decoder --disable-gtktest \
    --disable-dependency-tracking
  make -j"$jobs" install
) >"$WORK/lame.log" 2>&1 || { tail -40 "$WORK/lame.log" >&2; die "LAME did not build"; }

echo "── FFmpeg $FFMPEG"
tar -xJf "ffmpeg-$FFMPEG.tar.xz" -C "$WORK"
(
  cd "$WORK/ffmpeg-$FFMPEG"
  # --extra-version stays "full": the version string is part of the Prep Preset hash (SPEC.md §4.8.4).
  ./configure --prefix="$PREFIX" \
    --extra-cflags="-I$PREFIX/include -arch arm64" \
    --extra-ldflags="-L$PREFIX/lib -arch arm64 " \
    --pkg-config-flags=--static --extra-version=full \
    --disable-autodetect --disable-doc --disable-ffplay --disable-debug \
    --enable-zlib --enable-libmp3lame
  make -j"$jobs"
) >"$WORK/ffmpeg.log" 2>&1 || { tail -40 "$WORK/ffmpeg.log" >&2; die "FFmpeg did not build"; }

name="$RELEASE-darwin-arm64"
mkdir -p "$WORK/$name/licenses"
cp "$WORK/ffmpeg-$FFMPEG/ffmpeg" "$WORK/ffmpeg-$FFMPEG/ffprobe" "$WORK/$name/"
cp "$WORK/ffmpeg-$FFMPEG/COPYING.LGPLv2.1" "$WORK/$name/licenses/"
cp "$WORK/lame-$LAME/COPYING" "$WORK/$name/licenses/COPYING.LAME"

echo "── tests"
"$HERE/check-ffmpeg-lgpl.sh" "$WORK/$name/ffmpeg" "$WORK/$name/ffprobe"
for bin in "$WORK/$name/ffmpeg" "$WORK/$name/ffprobe"; do
  tool="$(basename "$bin")"
  [ "$(lipo -archs "$bin")" = arm64 ] || die "$tool is not arm64 only"
  minimum="$(vtool -show-build "$bin" | awk '$1 == "minos" { print $2 }')"
  [ "$minimum" = "$MACOSX_DEPLOYMENT_TARGET" ] || die "$tool needs macOS $minimum"
  foreign="$(otool -L "$bin" | tail -n +2 | grep -vE '^[[:space:]]+(/usr/lib/|/System/Library/)' || true)"
  [ -z "$foreign" ] || die "$tool needs a library that is not part of macOS: $foreign"
  # "[U]" keeps scripts/check-hardcoded-paths.sh from taking this line for such a path.
  if LC_ALL=C grep -qaE '/[U]sers/' "$bin"; then die "$tool names a home folder"; fi
  echo "$tool: arm64, macOS $minimum or later, only macOS libraries"
done
ff="$WORK/$name/ffmpeg"
"$ff" -v error -f lavfi -i "sine=frequency=440:duration=2" -ac 2 -b:a 320k "$WORK/tone.mp3"
[ "$("$WORK/$name/ffprobe" -v error -show_entries stream=codec_name -of csv=p=0 "$WORK/tone.mp3")" = mp3 ] ||
  die "it wrote no MP3"
loud="$("$ff" -hide_banner -nostats -i "$WORK/tone.mp3" -af ebur128 -f null - 2>&1 | awk '$1 == "I:" { v = $2 } END { print v }')"
awk -v l="$loud" 'BEGIN { exit !(l != "" && l < -5 && l > -40) }' || die "it read its own MP3 back at '$loud' LUFS"
echo "writes and reads MP3 ($loud LUFS)"
"$ff" -version | head -3

echo "── package"
install -m 755 "$WORK/$name/ffmpeg" "$WORK/$name/ffprobe" "$OUT/"
tar -czf "$OUT/$name.tar.gz" -C "$WORK" "$name"
shasum -a 256 "$name.tar.gz" ffmpeg ffprobe "ffmpeg-$FFMPEG.tar.xz" "ffmpeg-$FFMPEG.tar.xz.asc" \
  "lame-$LAME.tar.gz" >SHA256SUMS
cat SHA256SUMS
