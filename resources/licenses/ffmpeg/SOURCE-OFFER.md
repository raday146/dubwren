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
- The release that produced the bundled binaries, built by GitHub Actions from that source, with its
  FFmpeg and LAME source tarballs, `SHA256SUMS` and a build provenance attestation
  (`gh attestation verify <archive> -R eli4n/ffmpeg-build`):
  https://github.com/eli4n/ffmpeg-build/releases/tag/9.0.2-r2
  (archive SHA-256 `50fb11f6febd443815c9b262c1beafc1cad3616f3f4103c295a3de7ea3b9e839`)

You can also request the source from the maintainers of this app at
https://github.com/raday146/dubwren/issues. We will provide it for as long as we distribute the
binaries.
