"""Loudness, loudness range and true peak of a song that comes in blocks (SPEC §4.7.1 step 9).

The K-weighting is BS.1770's own ("DeMan"). `loudness.integrated_lufs` uses pyloudnorm's default
filter, which reads a few hundredths lower; Auto-Match depends on it, so it stays as it is.
"""

import math
from typing import Self

import dsp_kernels
import numpy as np
import pyloudnorm

from dubwren_engine.filters import Filter
from dubwren_engine.stereo_kernel import planes

_HOPS_PER_SEC = 10
_BLOCK_HOPS, _SHORT_TERM_HOPS = 4, 30  # 400 ms and 3 s
_ABSOLUTE_GATE = -70.0


def _lufs(power: np.ndarray) -> np.ndarray:
    with np.errstate(divide="ignore"):  # silence is -inf
        return -0.691 + 10 * np.log10(power)


class LoudnessMeter:
    """BS.1770-4 integrated loudness and EBU Tech 3342 loudness range. It keeps one number per
    100 ms."""

    def __init__(self, sr: int) -> None:
        stages = pyloudnorm.Meter(sr, filter_class="DeMan")._filters.values()
        self._filters = [Filter(stage.b, stage.a) for stage in stages]
        self._hop = sr // _HOPS_PER_SEC
        self._rest = np.zeros(0)
        self._energy: list[np.ndarray] = []

    def add(self, x: np.ndarray) -> None:
        y = x.astype("float64")
        for f in self._filters:
            y = f.process(y)
        power = np.concatenate([self._rest, np.sum(y**2, axis=1)])
        whole = len(power) // self._hop * self._hop
        self._rest = power[whole:].copy()
        self._energy.append(power[:whole].reshape(-1, self._hop).sum(axis=1))

    def hops(self) -> np.ndarray:
        """What the meter keeps: the K-weighted energy of every 100 ms."""
        return np.concatenate([np.zeros(0), *self._energy])

    @classmethod
    def of(cls, sr: int, hops: np.ndarray) -> Self:
        """A meter that has heard the audio of `hops`, all of another's or a stretch of them."""
        meter = cls(sr)
        meter._energy = [hops]
        return meter

    def _windows(self, hops: int) -> np.ndarray:
        """The mean square of every window of `hops`, one per hop."""
        energy = self.hops()
        if len(energy) < hops:
            return np.zeros(0)
        return np.convolve(energy, np.ones(hops), "valid") / (hops * self._hop)

    def _gated(self, hops: int, relative_gate: float) -> np.ndarray:
        power = self._windows(hops)
        power = power[_lufs(power) > _ABSOLUTE_GATE]
        if not len(power):
            return power
        return power[_lufs(power) > _lufs(power.mean()) + relative_gate]

    def integrated(self) -> float | None:
        """LUFS; `None` for silence or less than 400 ms."""
        power = self._gated(_BLOCK_HOPS, -10.0)
        return float(_lufs(power.mean())) if len(power) else None

    def short_term_max(self) -> float | None:
        """The loudest 3 seconds, LUFS; `None` for silence or less than 3 s."""
        power = self._windows(_SHORT_TERM_HOPS)
        top = float(_lufs(power.max())) if len(power) else _ABSOLUTE_GATE
        return top if top > _ABSOLUTE_GATE else None

    def range(self) -> float | None:
        """LU; `None` for silence or less than 3 s."""
        power = self._gated(_SHORT_TERM_HOPS, -20.0)
        if not len(power):
            return None
        low, high = np.percentile(_lufs(power), [10, 95])
        return float(high - low)


class PeakMeter:
    """True peak: the highest level between the samples too. A file may begin or end in the middle
    of a sound; its first and last sample are held there, because the step to silence is not in
    the audio."""

    def __init__(self) -> None:
        self._kernel = dsp_kernels.TruePeak()
        self._peak = 0.0
        self._last: np.ndarray | None = None

    def add(self, x: np.ndarray) -> None:
        if not len(x):
            return
        if self._last is None:
            self._kernel.hold(float(x[0, 0]), float(x[0, 1]))
        self._last = x[-1:]
        self._peak = self._kernel.process(*planes(x))

    def dbtp(self) -> float | None:
        """The peak of all that was added (nothing can be added after it); `None` for silence."""
        if self._last is not None:
            self.add(np.repeat(self._last, self._kernel.latency, axis=0))
        return 20 * math.log10(self._peak) if self._peak > 0 else None
