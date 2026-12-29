"""Seam treatment for a looping layer (SPEC §4.4.4): one period, written once, used by both
preview and render, so parity holds by construction."""

import hashlib
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np

from dubwren_engine.errors import RpcError
from dubwren_engine.track_reader import SR, TrackReader
from dubwren_engine.wav_writer import WavWriter

BLOCK = 10 * SR  # frames treated at a time
CROSSFADE_N, FADE_N = 662, 220  # 15 ms and 5 ms
_VERSION = 1  # of the treatment below; part of the file's hash


def _fail(code: str, message: str) -> RpcError:
    return RpcError(-32061, message, f"E_LOOP_{code}")


def _ramp(n: int) -> np.ndarray:
    """Raised cosine, 0..1, as a column so it scales every channel."""
    return ((1 - np.cos(np.pi * (np.arange(n) + 0.5) / n)) / 2)[:, None]


def _treated(audio: TrackReader, start: int, end: int) -> Iterator[np.ndarray]:
    """The region with its seam treated, in blocks."""
    crossfade = start >= CROSSFADE_N
    tail = end - (CROSSFADE_N if crossfade else FADE_N)
    for at in range(start, end, BLOCK):
        stop = min(at + BLOCK, end)
        y = audio.read(at, stop).astype(np.float64)
        if stop > tail:
            a = max(at, tail)  # the part of the tail in this block, and its place in the ramp
            here, there = slice(a - at, stop - at), slice(a - tail, stop - tail)
            if crossfade:  # equal-power, into what precedes the region
                angle = np.pi / 2 * _ramp(CROSSFADE_N)[there]
                before = audio.read(start - (end - a), start - (end - stop))
                y[here] = y[here] * np.cos(angle) + before * np.sin(angle)
            else:
                y[here] *= 1 - _ramp(FADE_N)[there]
        if not crossfade and at < start + FADE_N:
            a = at - start
            n = min(FADE_N - a, stop - at)
            y[:n] *= _ramp(FADE_N)[a : a + n]
        yield y.astype(np.float32)


def _region(loop: dict[str, Any], frames: int) -> tuple[int, int]:
    start_sec, end_sec = loop.get("startSec"), loop.get("endSec")
    start = 0 if start_sec is None else round(start_sec * SR)
    end = frames if end_sec is None else min(round(end_sec * SR), frames)
    # The room each treatment needs: the crossfade at the end, or a fade at both ends.
    shortest = CROSSFADE_N if start >= CROSSFADE_N else 2 * FADE_N
    if start < 0 or end - start < shortest:
        raise _fail("REGION", "The loop region is too short to loop or outside the file.")
    return start, end


def write_loop(track: dict[str, Any], source: Path, out_dir: Path) -> dict[str, Any]:
    """`<outDir>/<trackId>-<hash>.loop.wav` from the layer's file `source`. The hash covers the
    file, the region and the seam settings, so an existing file is already right."""
    track_id = track["id"]
    if not track_id or track_id != Path(track_id).name or track_id.startswith("."):
        raise _fail("TRACK", "The layer's id cannot name a file.")
    with TrackReader(source) as audio:
        start, end = _region(track["loop"], audio.frames)
        with source.open("rb") as f:
            content = hashlib.file_digest(f, "sha256").hexdigest()
        key = json.dumps([_VERSION, content, start, end, SR, CROSSFADE_N, FADE_N])
        path = out_dir / f"{track_id}-{hashlib.sha256(key.encode()).hexdigest()[:16]}.loop.wav"
        if not path.is_file():
            out_dir.mkdir(parents=True, exist_ok=True)
            with WavWriter(path, audio.channels, SR, "float32") as out:
                for block in _treated(audio, start, end):
                    out.write(block)
    mode = "crossfade" if start >= CROSSFADE_N else "fade"
    return {"loopFile": str(path), "periodSamples": end - start, "seamMode": mode}
