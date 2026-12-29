"""Biquads that keep their state from block to block. scipy's `lfilter` runs the same recursion
whether it gets a signal whole or in pieces, so the bits are the same."""

import math

import numpy as np
from scipy.signal import lfilter

from dubwren_engine.track_reader import SR


class Filter:
    """`lfilter(b, a, x)` along the frames, in blocks."""

    def __init__(self, b: list[float], a: list[float]) -> None:
        self._b, self._a = b, a
        self._state: np.ndarray | None = None

    def process(self, x: np.ndarray) -> np.ndarray:
        if self._state is None:
            self._state = np.zeros((max(len(self._a), len(self._b)) - 1, *x.shape[1:]))
        y, self._state = lfilter(self._b, self._a, x, axis=0, zi=self._state)
        return y


def lowpass_coefficients(freq: float, q: float) -> tuple[list[float], list[float]]:
    """RBJ Audio-EQ-Cookbook low-pass, as `BiquadFilterNode` computes it (linear Q): `(b, a)`."""
    w0 = 2 * math.pi * freq / SR
    cos, alpha = math.cos(w0), math.sin(w0) / (2 * q)
    return [(1 - cos) / 2, 1 - cos, (1 - cos) / 2], [1 + alpha, -2 * cos, 1 - alpha]


def shelf_coefficients(kind: str, freq: float, gain_db: float) -> tuple[list[float], list[float]]:
    """The Web Audio spec's `lowshelf` / `highshelf` (S = 1, so α = sin(ω0)/√2): `(b, a)`."""
    a = 10 ** (gain_db / 40)
    w0 = 2 * math.pi * freq / SR
    cos, root = math.cos(w0), 2 * math.sqrt(a) * math.sin(w0) / math.sqrt(2)
    sign = 1 if kind == "low" else -1  # the high shelf is the low shelf with cos(ω0) negated
    c = sign * cos
    b = [
        a * ((a + 1) - (a - 1) * c + root),
        sign * 2 * a * ((a - 1) - (a + 1) * c),
        a * ((a + 1) - (a - 1) * c - root),
    ]
    den = [
        (a + 1) + (a - 1) * c + root,
        sign * -2 * ((a - 1) + (a + 1) * c),
        (a + 1) + (a - 1) * c - root,
    ]
    return b, den


def dc_blocker(freq: float) -> Filter:
    """First-order high-pass (bilinear, -3 dB at `freq`): takes away a constant offset."""
    t = math.tan(math.pi * freq / SR)
    return Filter([1 / (1 + t), -1 / (1 + t)], [1.0, (t - 1) / (t + 1)])


def peaking(freq: float, gain_db: float, q: float) -> Filter:
    """The RBJ Audio-EQ-Cookbook bell, as `BiquadFilterNode` computes it."""
    a = 10 ** (gain_db / 40)
    w0 = 2 * math.pi * freq / SR
    cos, alpha = math.cos(w0), math.sin(w0) / (2 * q)
    return Filter(
        [1 + alpha * a, -2 * cos, 1 - alpha * a], [1 + alpha / a, -2 * cos, 1 - alpha / a]
    )


def allpass(corner: float) -> Filter:
    """First-order all-pass with the phase of the analog one at `corner`, `-2·atan(f/corner)`, in
    the band (no pre-warping: near Nyquist that would magnify a small shift of the corner)."""
    t = math.pi * corner / SR
    c = (t - 1) / (t + 1)
    return Filter([c, 1.0], [1.0, c])
