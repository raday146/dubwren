# libsndfile and its codecs: sources

The engine's `soundfile` package (0.14.0) ships `libsndfile_arm64.dylib` as a separate dynamic
library, unmodified. It is built from these releases by
https://github.com/bastibe/libsndfile-binaries (commit `a9a4f7fc136f`, `mac_build.sh`):

| Library | Version | License | Source |
|---|---|---|---|
| libsndfile | 1.2.2 | LGPL-2.1-or-later | https://github.com/libsndfile/libsndfile/releases/tag/1.2.2 |
| mpg123 | 1.32.3 | LGPL-2.1 | https://sourceforge.net/projects/mpg123/files/mpg123/1.32.3/ |
| LAME | 3.100 | LGPL-2.0-or-later | https://sourceforge.net/projects/lame/files/lame/3.100/ |
| libogg | 1.3.5 | BSD-3-Clause | https://downloads.xiph.org/releases/ogg/libogg-1.3.5.tar.gz |
| libvorbis | 1.3.7 | BSD-3-Clause | https://downloads.xiph.org/releases/vorbis/libvorbis-1.3.7.tar.gz |
| FLAC (libFLAC) | 1.4.3 | BSD-3-Clause | https://downloads.xiph.org/releases/flac/flac-1.4.3.tar.xz |
| Opus | 1.4 | BSD-3-Clause | https://downloads.xiph.org/releases/opus/opus-1.4.tar.gz |

You can also request the source from the maintainers of this app at
https://github.com/raday146/dubwren/issues. We will provide it for as long as we distribute the
library.
