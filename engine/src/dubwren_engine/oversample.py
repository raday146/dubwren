"""4x oversampling around a memoryless curve, in blocks (SPEC §4.8.13 `sat`, §4.7.2 saturation).

The filters are the linear-phase half-band FIRs of `os4x_fir.json`, so up and down together delay
the signal by exactly `LATENCY_D` base-rate samples.
"""

import json
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from scipy.signal import upfirdn

_FIR = json.loads((Path(__file__).parent / "os4x_fir.json").read_text())
_H1, _H2 = (np.array(stage["taps"]) for stage in _FIR["stages"])
# Up and down each delay (2·g1 + g2) samples at 4x, so 2·(2·g1 + g2) / 4 at the base rate.
LATENCY_D: int = (2 * (len(_H1) // 2) + len(_H2) // 2) // 2
# An output sample depends on this many input samples before it (the filters are symmetric).
_REACH = 2 * LATENCY_D

# One channel per thread: the filters are most of a render, and scipy runs them without the GIL.
# These jobs start no others, so tracks rendered in parallel can share the pool.
_CHANNELS = ThreadPoolExecutor(max_workers=4, thread_name_prefix="sat")


class Oversampled:
    """`curve` at four times the rate, `LATENCY_D` samples late. Fed in blocks, it gives the same
    bits as in one piece: an output sample is one sum over the inputs it reaches back to, so each
    block is computed with those in front of it."""

    def __init__(self, curve: Callable[[np.ndarray], np.ndarray]) -> None:
        self._curve = curve
        self._past: np.ndarray | None = None

    def process(self, x: np.ndarray) -> np.ndarray:
        """`x` is `(frames, channels)` float64; as many frames come back."""
        past = np.zeros((_REACH, x.shape[1])) if self._past is None else self._past
        x = np.concatenate([past, x])
        self._past = x[len(x) - _REACH :]

        def channel(c: int) -> np.ndarray:
            up = upfirdn(2 * _H1, x[:, c], up=2)
            up = upfirdn(2 * _H2, up, up=2)
            down = upfirdn(_H2, self._curve(up), down=2)
            return upfirdn(_H1, down, down=2)[_REACH : len(x)]

        return np.stack(list(_CHANNELS.map(channel, range(x.shape[1]))), axis=1)


class Delay:
    """`frames` samples of delay, in blocks."""

    def __init__(self, frames: int) -> None:
        self._frames = frames
        self._past: np.ndarray | None = None

    def process(self, x: np.ndarray) -> np.ndarray:
        if self._frames == 0:
            return x
        if self._past is None:
            self._past = np.zeros((self._frames, *x.shape[1:]), dtype=x.dtype)
        x = np.concatenate([self._past, x])
        self._past = x[len(x) - self._frames :]
        return x[: len(x) - self._frames]
