"""Sample-rate conversion in blocks: `scipy.signal.resample_poly`, any part of its output at a
time. An output sample is one sum over the inputs its filter reaches, so the bits do not depend on
how the output is cut."""

from collections.abc import Callable, Iterable, Iterator
from math import gcd

import numpy as np
from scipy.signal import firwin, upfirdn


class Polyphase:
    """`sr_in` to `sr_out`. The default filter is `resample_poly`'s; `reach` is its half length in
    samples of the slower rate and `cutoff` a fraction of that rate's Nyquist."""

    def __init__(
        self,
        sr_in: int,
        sr_out: int,
        dtype: str = "float32",
        reach: int = 10,
        cutoff: float = 1.0,
        beta: float = 5.0,
    ) -> None:
        g = gcd(sr_in, sr_out)
        self.up, self.down = sr_out // g, sr_in // g
        fastest = max(self.up, self.down)
        half = reach * fastest
        taps = firwin(2 * half + 1, cutoff / fastest, window=("kaiser", beta)).astype(dtype)
        taps *= self.up
        # Zeros in front bring the filter's middle, and so output 0, onto a whole output sample.
        pad = self.down - half % self.down
        self._skip = (half + pad) // self.down
        self._taps = np.concatenate([np.zeros(pad, dtype=dtype), taps])

    def frames(self, frames_in: int) -> int:
        return -(-frames_in * self.up // self.down)

    def read(
        self, source: Callable[[int, int], np.ndarray], frames_in: int, start: int, stop: int
    ) -> np.ndarray:
        """Output frames `start` to `stop`; `source(a, b)` gives input frames, all of them inside
        `0..frames_in`."""
        first, last = start + self._skip, stop + self._skip - 1
        a = max(-(-(first * self.down - len(self._taps) + 1) // self.up), 0)
        a -= a % self.down  # where an input sample and an output sample meet
        b = min(last * self.down // self.up + 1, frames_in)
        x = source(a, b)
        y = upfirdn(self._taps, x, self.up, self.down, axis=0)
        at = first - a * self.up // self.down
        y = y[at : at + stop - start]
        if len(y) < stop - start:  # past the last input the filter reaches
            tail = np.zeros((stop - start - len(y), y.shape[1]), dtype=y.dtype)
            y = np.concatenate([y, tail])
        return y

    def ready(self, frames_in: int) -> int:
        """How many output frames need nothing past the first `frames_in` input frames."""
        return max(-(-frames_in * self.up // self.down) - self._skip, 0)

    def oldest(self, start: int) -> int:
        """The first input frame that output from `start` on may still read."""
        first = (start + self._skip) * self.down - len(self._taps)
        return max(first // self.up - self.down, 0)


class Resampler:
    """A stream of `(frames, channels)` blocks at the other rate: `process` gives what is ready
    after each block, `flush` the rest."""

    def __init__(self, converter: Polyphase) -> None:
        self._converter = converter
        self._held: np.ndarray | None = None
        # The input frame `_held` starts at, the frames in, the frames out.
        self._first = self._have = self._done = 0

    def _source(self, a: int, b: int) -> np.ndarray:
        assert self._held is not None and a >= self._first
        return self._held[a - self._first : b - self._first]

    def _until(self, stop: int) -> np.ndarray:
        out = self._converter.read(self._source, self._have, self._done, stop)
        self._done = stop
        return out

    def process(self, block: np.ndarray) -> np.ndarray:
        self._held = block if self._held is None else np.concatenate([self._held, block])
        self._have += len(block)
        ready = self._converter.ready(self._have)
        if ready <= self._done:
            return block[:0]
        out = self._until(ready)
        keep = max(self._converter.oldest(ready), self._first)
        self._held, self._first = self._held[keep - self._first :], keep
        return out

    def flush(self) -> np.ndarray:
        frames = self._converter.frames(self._have)
        if self._held is None or frames <= self._done:
            return np.zeros((0, 2), dtype="float32")
        return self._until(frames)


def resampled(blocks: Iterable[np.ndarray], converter: Polyphase) -> Iterator[np.ndarray]:
    """A stream of `(frames, channels)` blocks at the other rate."""
    resampler = Resampler(converter)
    for block in blocks:
        if len(out := resampler.process(block)):
            yield out
    if len(out := resampler.flush()):
        yield out


def to_rate(rate: int) -> Polyphase:
    """The mix's 44.1 kHz to the export `rate`: flat to 19.9 kHz, and 100 dB down where the images
    start."""
    return Polyphase(44_100, rate, reach=72, cutoff=0.952, beta=10.0)
