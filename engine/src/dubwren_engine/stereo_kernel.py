"""What every `dsp-kernels` kernel over a stereo signal needs: audio crosses as float32 bytes."""

from typing import Protocol

import numpy as np


class _StereoKernel(Protocol):
    def process(self, left: bytes, right: bytes) -> tuple[bytes, bytes]: ...


def planes(x: np.ndarray) -> tuple[bytes, bytes]:
    """Both channels of `(frames, 2)` audio."""
    left, right = (np.ascontiguousarray(x[:, c], dtype="<f4").tobytes() for c in (0, 1))
    return left, right


class Kernel:
    """A kernel that works on `(frames, 2)` blocks and gives float32."""

    def __init__(self, kernel: _StereoKernel, latency: int = 0) -> None:
        self._kernel = kernel
        self.latency = latency

    def process(self, x: np.ndarray) -> np.ndarray:
        out = self._kernel.process(*planes(x))
        return np.stack([np.frombuffer(y, "<f4") for y in out], axis=1)
