# lameenc and the LAME library inside it: sources

The separation engine holds `lameenc` 1.9.0 (LGPL-3.0-or-later), unmodified, as a separate compiled
Python module (`python/lib/python3.12/site-packages/lameenc*.so`) into which LAME 4.0
(LGPL-2.0-or-later) is linked. Demucs imports it; this module isn't used for MP3 export.
You may replace the module with your own build.

| Library | Version | License | Source |
|---|---|---|---|
| lameenc | 1.9.0 | LGPL-3.0-or-later | https://github.com/chrisstaite/lameenc and https://pypi.org/project/lameenc/1.9.0/ |
| LAME | 4.0 | LGPL-2.0-or-later | https://sourceforge.net/projects/lame/files/lame/4.0/ |

The LGPL 3.0 text is under `lameenc` in this list; the GPL 3.0 it adds to is below. LAME's own
license is in `lame/COPYING`.

You can also request the source from the maintainers of this app at
https://github.com/raday146/dubwren/issues. We will provide it for as long as we distribute the
binaries.
