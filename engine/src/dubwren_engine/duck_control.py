"""The duck's control file (SPEC §4.8.13, H2): `hybrid.buildControl`.

The key signal is the seam-treated loop (mono, LR4 low-passed at 120 Hz). A peak follower runs over
two concatenated periods and keeps the second, so the release tail wraps at the loop seam. The
curve is normalized by its 99th percentile, turned into `c(t) = 1 - g(t)` and shifted earlier by
the look-ahead, circularly. One period of float32 mono goes to `<outDir>/<trackId>-<hash>.duck.wav`.
"""

import hashlib
import json
import math
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import dsp_kernels
import numpy as np

from dubwren_engine.errors import RpcError
from dubwren_engine.filters import Filter, lowpass_coefficients
from dubwren_engine.track_reader import SR, TrackReader
from dubwren_engine.wav_writer import WavWriter

BLOCK = 10 * SR  # frames at a time

KEY_LOWPASS_HZ = 120.0
ATTACK_MS = 2.0
_VERSION = 1  # of the curve below; part of the file's hash


def _fail(code: str, message: str) -> RpcError:
    return RpcError(-32064, message, f"E_CONTROL_{code}")


def refusal(message: str) -> RpcError:
    return _fail("TRACK", message)


def _envelope(loop: TrackReader, release_ms: float) -> Iterator[np.ndarray]:
    """The key's envelope over the second of two periods of `loop`, float32."""
    lowpass = [Filter(*lowpass_coefficients(KEY_LOWPASS_HZ, 0.7071)) for _ in range(2)]  # LR4
    follower = dsp_kernels.Follower(float(SR), ATTACK_MS, release_ms)
    for period in range(2):
        for at in range(0, loop.frames, BLOCK):
            x = loop.read(at, min(at + BLOCK, loop.frames)).astype("float64").mean(axis=1)
            for f in lowpass:
                x = f.process(x)
            env = np.frombuffer(follower.process(x.astype("<f4").tobytes()), dtype="<f4")
            if period:
                yield env


class _Percentile99:
    """`np.percentile(x, 99)` of `count` values that come in blocks: only the highest hundredth
    is kept."""

    def __init__(self, count: int) -> None:
        self._place = 0.99 * (count - 1)
        self._keep = count - math.floor(self._place)
        self._top = np.zeros(0)

    def add(self, x: np.ndarray) -> None:
        top = np.concatenate([self._top, x.astype("float64")])
        if len(top) > self._keep:
            top = np.partition(top, len(top) - self._keep)[-self._keep :]
        self._top = top

    def value(self) -> float:
        lowest = np.sort(self._top)[:2]
        a, b = float(lowest[0]), float(lowest[-1])
        t = self._place - math.floor(self._place)
        return a + (b - a) * t if t < 0.5 else b - (b - a) * (1 - t)  # as numpy rounds it


def _write_curve(loop: TrackReader, duck: dict[str, Any], path: Path) -> None:
    """`c(t)` for one period of `loop`, float32 mono, in blocks."""
    n = loop.frames
    with tempfile.TemporaryFile(dir=path.parent) as envelope:
        p99 = _Percentile99(n)
        for env in _envelope(loop, float(duck["releaseMs"])):
            envelope.write(env.tobytes())
            p99.add(env)
        top = p99.value()

        def curve(start: int, stop: int) -> np.ndarray:
            envelope.seek(start * 4)
            env = np.frombuffer(envelope.read((stop - start) * 4), "<f4").astype("float64")
            e = np.clip(env / top, 0.0, 1.0) if top > 0 else np.zeros_like(env)
            return (1.0 - 10.0 ** (-duck["depthDb"] * e / 20.0)).astype("float32")

        ahead = round(duck["lookaheadMs"] * SR / 1000) % n
        with WavWriter(path, 1, SR, "float32") as out:
            for first, last in ((ahead, n), (0, ahead)):  # earlier, around the seam
                for at in range(first, last, BLOCK):
                    out.write(curve(at, min(at + BLOCK, last))[:, None])


def write_control(
    track: dict[str, Any], loop_file: Path, duck: dict[str, Any], out_dir: Path
) -> dict[str, Any]:
    """`<outDir>/<trackId>-<hash>.duck.wav` for the loop in `loop_file`. The hash covers the loop
    file, its region and the duck parameters, so an existing file is already right."""
    track_id = track["id"]
    if not track_id or track_id != Path(track_id).name or track_id.startswith("."):
        raise _fail("TRACK", "The layer's id cannot name a file.")
    with loop_file.open("rb") as f:
        content = hashlib.file_digest(f, "sha256").hexdigest()
    region = [track["loop"].get("startSec"), track["loop"].get("endSec")]
    params = [duck[k] for k in ("depthDb", "crossoverHz", "releaseMs", "lookaheadMs")]
    key = json.dumps([_VERSION, content, region, SR, *params])
    path = out_dir / f"{track_id}-{hashlib.sha256(key.encode()).hexdigest()[:16]}.duck.wav"
    with TrackReader(loop_file) as loop:
        if not path.is_file():
            out_dir.mkdir(parents=True, exist_ok=True)
            _write_curve(loop, duck, path)
        period = loop.frames
    return {"controlFile": str(path), "periodSamples": period}
