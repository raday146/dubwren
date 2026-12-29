"""The engine's clean WAV writer (SPEC §4.7.5): a `fmt ` chunk and a `data` chunk, nothing else.

libsndfile adds `fact`/`PEAK` chunks to float files and nothing here may inherit metadata, so the
header is written by hand. 24-bit PCM gets TPDF dither; 32-bit float is written as is. Both use
the plain 16-byte `fmt ` (format tag 1 for PCM, 3 for IEEE float). `WavWriter` takes the audio in
blocks and fills in the sizes at the end. A `LIST/INFO` chunk follows only when the user filled in
at least one of the song's details.
"""

import os
import struct
import unicodedata
from collections.abc import Mapping
from math import gcd
from pathlib import Path
from typing import Self

import numpy as np
from scipy.signal import resample_poly

_PCM, _FLOAT = 1, 3
_FULL_SCALE_24 = 2**23
_TAGS = {
    "title": b"INAM",
    "artist": b"IART",
    "album": b"IPRD",
    "genre": b"IGNR",
    "year": b"ICRD",
    "track": b"ITRK",
}
_BREAKS = ("Cc", "Zl", "Zp")
DITHER_DRAWS = 2  # random numbers per sample of 24-bit audio


def resample(data: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """Polyphase-resample `(frames, channels)` float audio; the same filter as the import."""
    if sr_in == sr_out:
        return data
    g = gcd(sr_out, sr_in)
    return resample_poly(data, sr_out // g, sr_in // g, axis=0).astype("float32")


def _pcm24(data: np.ndarray, rng: np.random.Generator) -> bytes:
    """Scaled to 24-bit integers with TPDF dither (two uniform ±½ LSB terms), clipped, packed."""
    scaled = data.astype("float64") * _FULL_SCALE_24
    # Frame by frame (`DITHER_DRAWS` a sample), so the noise does not depend on the block size.
    noise = rng.random((*scaled.shape, DITHER_DRAWS)).sum(axis=-1) - 1.0
    ints = np.clip(np.rint(scaled + noise), -_FULL_SCALE_24, _FULL_SCALE_24 - 1).astype("<i4")
    return ints.view("u1").reshape(-1, 4)[:, :3].tobytes()  # little-endian: drop the top byte


def _chunk(name: bytes, body: bytes) -> bytes:
    return name + struct.pack("<I", len(body)) + body + b"\0" * (len(body) & 1)


def filled_tags(tags: Mapping[str, str]) -> dict[str, str]:
    """The song details that are filled in, in the order they are written. Only control characters
    and line breaks go: joiners and direction marks are part of a text."""
    filled = {}
    for key in _TAGS:
        text = "".join(" " if unicodedata.category(c) in _BREAKS else c for c in tags.get(key, ""))
        if text := text.strip():
            filled[key] = text
    return filled


def _info(tags: Mapping[str, str]) -> bytes:
    """The `LIST/INFO` chunk with the filled tags, or nothing. Each is UTF-8 and ends in a zero."""
    entries = b"".join(
        _chunk(_TAGS[key], text.encode("utf-8", "replace") + b"\0")
        for key, text in filled_tags(tags).items()
    )
    return _chunk(b"LIST", b"INFO" + entries) if entries else b""


class WavWriter:
    """A WAV written block by block: `with WavWriter(...) as out: out.write(block)`. It is there,
    whole, once the `with` ends without an error. After an error there is no new file, and one
    that was there before is untouched."""

    def __init__(
        self,
        path: Path,
        channels: int,
        sample_rate: int,
        fmt: str,
        rng: np.random.Generator | None = None,
        tags: Mapping[str, str] | None = None,
    ) -> None:
        if fmt not in ("pcm24", "float32"):
            raise ValueError(f"unknown WAV format {fmt!r}")
        self._rng = (rng or np.random.default_rng()) if fmt == "pcm24" else None
        bits, tag = (24, _PCM) if fmt == "pcm24" else (32, _FLOAT)
        block = channels * bits // 8
        self._fmt = struct.pack(
            "<HHIIHH", tag, channels, sample_rate, sample_rate * block, block, bits
        )
        self._size = 0
        self._info = _info(tags or {})
        self._path, self._tmp = path, path.with_name(path.name + ".tmp")
        self._file = self._tmp.open("wb")
        self._file.write(self._header())

    def _header(self) -> bytes:
        padded = self._size + (self._size & 1)
        riff = 4 + 8 + len(self._fmt) + 8 + padded + len(self._info)
        return (
            b"RIFF" + struct.pack("<I", riff) + b"WAVE"
            + b"fmt " + struct.pack("<I", len(self._fmt)) + self._fmt
            + b"data" + struct.pack("<I", self._size)
        )  # fmt: skip

    def write(self, data: np.ndarray) -> None:
        """The next `(frames, channels)` of float audio."""
        payload = (
            np.ascontiguousarray(data, dtype="<f4").tobytes()
            if self._rng is None
            else _pcm24(data, self._rng)
        )
        self._file.write(payload)
        self._size += len(payload)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, kind: object, *_exc: object) -> None:
        try:
            with self._file:
                if kind is None:
                    self._file.write(b"\0" * (self._size & 1) + self._info)
                    self._file.seek(0)
                    self._file.write(self._header())
            if kind is None:
                os.replace(self._tmp, self._path)
        finally:
            self._tmp.unlink(missing_ok=True)


def write_wav(
    path: Path,
    data: np.ndarray,
    sample_rate: int,
    fmt: str,
    rng: np.random.Generator | None = None,
    tags: Mapping[str, str] | None = None,
) -> None:
    """Write `(frames, channels)` float audio as `pcm24` (TPDF dither) or `float32`."""
    with WavWriter(path, data.shape[1], sample_rate, fmt, rng, tags) as out:
        out.write(data)
