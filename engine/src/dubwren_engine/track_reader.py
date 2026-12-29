"""A track's audio at 44.1 kHz, a stretch at a time, as `decodeAudioData` would hand it to the
mixer's graph."""

from pathlib import Path
from typing import Self

import numpy as np
import soundfile as sf

from dubwren_engine.errors import RpcError
from dubwren_engine.polyphase import Polyphase

SR = 44_100


def _bad(message: str) -> RpcError:
    return RpcError(-32060, message, "E_RENDER_BAD_AUDIO")


class TrackReader:
    """An open audio file: `frames` at 44.1 kHz, `channels` 1 or 2. Close it, or use `with`."""

    def __init__(self, path: Path) -> None:
        self._name = path.name
        try:
            self._file = sf.SoundFile(path)
        except sf.LibsndfileError as exc:
            raise _bad(f"Cannot read {path.name}: {exc}") from exc
        self.channels: int = self._file.channels
        if self.channels > 2:
            self._file.close()
            raise _bad(f"{path.name} has more than two channels.")
        rate = self._file.samplerate
        self._resampler = None if rate == SR else Polyphase(rate, SR)
        self.frames: int = (
            self._resampler.frames(self._file.frames) if self._resampler else self._file.frames
        )

    def _native(self, start: int, stop: int) -> np.ndarray:
        try:
            self._file.seek(start)
            data = self._file.read(stop - start, dtype="float32", always_2d=True)
        except sf.LibsndfileError as exc:
            raise _bad(f"Cannot read {self._name}: {exc}") from exc
        if len(data) != stop - start:
            raise _bad(f"{self._name} ends before its header says.")
        return data

    def read(self, start: int, stop: int) -> np.ndarray:
        """Frames `start` to `stop` (inside `0..frames`), `(stop - start, channels)` float32."""
        if stop <= start:
            return np.zeros((0, self.channels), dtype="float32")
        if self._resampler is None:
            return self._native(start, stop)
        return self._resampler.read(self._native, self._file.frames, start, stop)

    def close(self) -> None:
        self._file.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


def read_track(path: Path) -> np.ndarray:
    """The whole file, `(frames, 1 or 2)`."""
    with TrackReader(path) as track:
        return track.read(0, track.frames)


class Placed:
    """A track on the song's timeline: silence, then the file from `offset` on, once or (a loop)
    again and again."""

    def __init__(self, path: Path, offset: int, loop: bool) -> None:
        self._track = TrackReader(path)
        self._offset, self._loop = offset, loop

    def read(self, start: int, stop: int) -> np.ndarray:
        """Frames `start` to `stop` of the timeline, float64."""
        out = np.zeros((stop - start, self._track.channels))
        length = self._track.frames
        at = max(start, self._offset)
        while at < stop and length:
            into = at - self._offset
            if self._loop:
                into %= length
            elif into >= length:
                break
            n = min(length - into, stop - at)
            out[at - start : at - start + n] = self._track.read(into, into + n)
            at += n
        return out

    def close(self) -> None:
        self._track.close()
