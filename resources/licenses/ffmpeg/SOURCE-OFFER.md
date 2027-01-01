# FFmpeg source offer

This app bundles unmodified FFmpeg 9.0.2 (`ffmpeg` and `ffprobe`), built as a static
LGPL-2.1-or-later configuration: no `--enable-gpl`, no `--enable-nonfree`, no `--enable-version3`.
The only third-party library linked in is LAME 3.100 (LGPL-2.0-or-later, `--enable-libmp3lame`); its
licence text is in `../lame/COPYING`. The full FFmpeg licence text is in `COPYING.LGPLv2.1` next to
this file.

You may obtain the complete corresponding source code of the bundled build from either of these
places:

- Upstream FFmpeg 9.0.2 source (unmodified): https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
  (also attached, with its upstream signature, to the release below)
- Our release with the bundled binaries, built by GitHub Actions from that source, with the FFmpeg and
  LAME source archives, `SHA256SUMS` and a build provenance attestation
  (`gh attestation verify <archive> -R raday146/dubwren`):
  https://github.com/raday146/dubwren/releases/tag/ffmpeg-9.0.2-1
  (archive SHA-256 `8d2d5e4ae7303f63d7f89cfebc9d6cfe4043638c36cc088cf3fdb9d92f12d7b6`)

You can also request the source from the maintainers of this app at
https://github.com/raday146/dubwren/issues. We will provide it for as long as we distribute the
binaries.
