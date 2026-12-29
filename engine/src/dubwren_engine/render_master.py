"""`render.master` (SPEC §4.7.1, §4.7.4): the mix through the mastering chain, to a 24-bit WAV.

Every gain comes from the whole song, also when only a range is written: the first render of a
song measures it, and the result is kept in `cache/master/` under a key of everything it depends
on. After that a render is one pass, in blocks, so memory does not grow with the song.
"""

import hashlib
import json
import os
import tempfile
import time
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path
from typing import IO, Any, NamedTuple

import dsp_kernels
import numpy as np
import soundfile as sf

from dubwren_engine import render_mix
from dubwren_engine.master_presets import effective
from dubwren_engine.mastering import Colour, on_time
from dubwren_engine.meters import LoudnessMeter, PeakMeter
from dubwren_engine.notify import Steps
from dubwren_engine.polyphase import resampled, to_rate
from dubwren_engine.stereo_kernel import Kernel
from dubwren_engine.track_reader import SR
from dubwren_engine.wav_writer import DITHER_DRAWS, WavWriter

# Part of the cache key: raise it with any change to what the mix or the chain sounds like.
_VERSION = 3
_MAX_PASSES = 3
# The limiter aims this far under the ceiling, for what its moving gain adds between two samples
# and for meters that differ a little from ours.
_MARGIN_DB = 0.05
_DITHER_SEED = 1
# The share of the work that measuring the song is, and that preparing the audio is of that.
_MEASURING, _PREPARING = 0.75, 0.7


class _Gains(NamedTuple):
    """What the whole song decides: the static gain (auto gain and loudness), and where the
    limiter's own ceiling must be for the result to stay under the wanted one. Also the most that
    the limiter turns the song down then, which is only shown."""

    gain_db: float
    ceiling_db: float
    reduction_db: float


def _limiter(gains: _Gains, release_ms: float, rate: int) -> Any:
    return dsp_kernels.Limiter(float(rate), gains.ceiling_db, float(release_ms))


def _limited(blocks: Iterable[np.ndarray], gains: _Gains, kernel: Any) -> Iterator[np.ndarray]:
    """Steps 7 and 8: the static gain and the limiter `kernel`."""
    limiter = Kernel(kernel, kernel.latency)
    gain = 10 ** (gains.gain_db / 20)
    return on_time(blocks, lambda x: limiter.process(x * gain), limiter.latency)


def _stored(file: IO[bytes]) -> Iterator[np.ndarray]:
    file.seek(0)
    while data := file.read(render_mix.BLOCK * 8):
        yield np.frombuffer(data, "<f4").reshape(-1, 2)


def _measure(
    blocks: Iterable[np.ndarray],
    colour: Colour,
    chain: dict[str, Any],
    rate: int,
    file: IO[bytes],
    checked: Callable[[Iterable[np.ndarray]], Iterable[np.ndarray]],
) -> _Gains:
    """The gains of a whole song. `blocks` is the song after `colour` at the export rate; it is
    kept in `file`, because the limiter runs over it more than once. `checked` follows the first
    of those runs, which is nearly always the only one."""
    meter = LoudnessMeter(rate)
    for block in blocks:
        file.write(block.astype("<f4").tobytes())
        meter.add(block)
    gain, loudness, target = colour.auto_gain_db(), meter.integrated(), chain["loudnessTarget"]
    if target is not None and loudness is not None:
        gain = target - loudness  # the auto gain is a part of it
    ceiling = chain["limiter"]["ceilingDbtp"]
    gains = _Gains(gain, ceiling - _MARGIN_DB, 0.0)
    for _ in range(_MAX_PASSES):
        peak = PeakMeter()
        kernel = _limiter(gains, chain["limiter"]["releaseMs"], rate)
        for block in _limited(checked(_stored(file)), gains, kernel):
            peak.add(block)
        level = peak.dbtp()
        if level is None or level <= ceiling:
            return gains._replace(reduction_db=kernel.reduction_db)
        gains = gains._replace(ceiling_db=gains.ceiling_db - (level - ceiling) - _MARGIN_DB)
    raise render_mix.fail("PEAK", "The song could not be brought under the peak ceiling.")


def gains_key(
    project: Path, doc: dict[str, Any], chain: dict[str, Any], rate: int, frames: int
) -> str:
    """Everything the gains depend on. A track that is not heard is not in it. Files count by path,
    size and time of change: hashing the audio would take longer than the 30-second preview may."""
    heard = render_mix.audible(doc["tracks"])
    tracks = [{k: v for k, v in t.items() if k not in ("name", "color")} for t in heard]
    bus = doc["hybridBus"] and {
        k: v for k, v in doc["hybridBus"].items() if k not in ("touched", "autoMatch")
    }
    stats = [render_mix.track_path(project, t).stat() for t in heard]
    files = [(s.st_size, s.st_mtime_ns) for s in stats]
    settings = {k: v for k, v in chain.items() if k not in ("presetId", "presetVersion")}
    inputs = [_VERSION, tracks, bus, files, settings, rate, frames]
    return hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()[:32]


def _gains_file(project: Path, key: str) -> Path:
    return project / "cache/master" / f"{key}.json"


def reduction_db(project: Path, key: str) -> float | None:
    """The most that the limiter turns down the song with this key; `None` before its first
    render."""
    gains = _read_gains(_gains_file(project, key))
    return None if gains is None else gains.reduction_db


def _read_gains(path: Path) -> _Gains | None:
    try:
        return _Gains(**json.loads(path.read_text()))
    except (OSError, ValueError, TypeError):
        return None  # not measured yet, or a broken file: measure (again)


def _write_gains(path: Path, gains: _Gains) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(gains._asdict()))
    os.replace(tmp, path)


class Meters:
    """What a finished file reads: `{ lufsI, truePeakDbtp, lra }`."""

    def __init__(self, rate: int) -> None:
        self._loudness, self._peak = LoudnessMeter(rate), PeakMeter()

    def add(self, block: np.ndarray) -> None:
        self._loudness.add(block)
        self._peak.add(block)

    def levels(self) -> dict[str, float | None]:
        return {
            "lufsI": _rounded(self._loudness.integrated()),
            "truePeakDbtp": _rounded(self._peak.dbtp()),
            "lra": _rounded(self._loudness.range()),
        }

    def short_term_max(self) -> float | None:
        return _rounded(self._loudness.short_term_max())


def _write(
    out: Path, blocks: Iterable[np.ndarray], rate: int, start: int, tags: dict[str, str] | None
) -> Meters:
    """Step 10: dither and write. The noise of a frame depends only on its place in the song, so a
    range has the same."""
    noise = np.random.PCG64(_DITHER_SEED)
    noise.advance(start * 2 * DITHER_DRAWS)
    meters = Meters(rate)
    with WavWriter(out, 2, rate, "pcm24", np.random.Generator(noise), tags) as wav:
        for block in blocks:
            meters.add(block)
            wav.write(block)
    return meters


def _rounded(value: float | None) -> float | None:
    return None if value is None else round(value, 2)


def metered(wav: Path) -> Meters:
    """The meters of `render_master` after a written stereo file."""
    with sf.SoundFile(wav) as file:
        meters = Meters(file.samplerate)
        for block in file.blocks(render_mix.BLOCK, dtype="float32", always_2d=True):
            meters.add(block)
    return meters


def loudness_of(wav: Path) -> dict[str, float | None]:
    """`analyze.loudness`: `{ lufsI, truePeakDbtp, lra }` of a written stereo file."""
    return metered(wav).levels()


def render_master(
    params: dict[str, Any],
    heard: Callable[[Iterable[np.ndarray]], Iterable[np.ndarray]] = lambda mix: mix,
) -> dict[str, Any]:
    """`{ doc, projectDir, out, sampleRate, range?, tags? }` -> `{ path, lufsI, truePeakDbtp, lra,
    durationSec, renderMs }`, measured on what was written (`null` when there is nothing to
    measure: silence, or a range that is too short). The mix passes through `heard` on its way."""
    began = time.monotonic()
    doc = render_mix.checked_document(params["doc"])
    project, out = Path(params["projectDir"]), Path(params["out"])
    rate = render_mix.export_rate(params)
    chain = effective(doc["master"])
    frames = render_mix.song_frames(project, doc)
    first, last = render_mix.span(params.get("range"), frames)
    start = round(first * rate / SR)
    end = -(-last * rate // SR) if last == frames else round(last * rate / SR)
    progress = Steps("render.master")

    def coloured(colour: Colour, upto: int, share: tuple[float, float]) -> Iterator[np.ndarray]:
        """Steps 1-6 over the first `upto` frames of the mix."""
        mix = progress.over(render_mix.mix_blocks(project, doc, upto), upto, *share)
        blocks = colour.run(heard(mix))
        return blocks if rate == SR else resampled(blocks, to_rate(rate))

    def finish(blocks: Iterable[np.ndarray], gains: _Gains) -> Meters:
        kernel = _limiter(gains, chain["limiter"]["releaseMs"], rate)
        limited = _limited(blocks, gains, kernel)
        return _write(out, render_mix.cut(limited, start, end), rate, start, params.get("tags"))

    out.parent.mkdir(parents=True, exist_ok=True)
    cached = _gains_file(project, gains_key(project, doc, chain, rate, frames))
    gains = _read_gains(cached)
    if gains is None:
        # A file without a name: it is gone however this ends.
        with tempfile.TemporaryFile(dir=out.parent) as file:
            colour = Colour(chain)
            prepared = _MEASURING * _PREPARING
            end_of_song = -(-frames * rate // SR)
            gains = _measure(
                coloured(colour, frames, (0.0, prepared)),
                colour,
                chain,
                rate,
                file,
                lambda stored: progress.over(stored, end_of_song, prepared, _MEASURING),
            )
            _write_gains(cached, gains)
            stored = progress.over(_stored(file), end, _MEASURING, 1.0)
            meters = finish(stored, gains)
    else:
        # A second more than the range, for the latencies; in whole blocks, as the song has them,
        # because Room rounds by the block.
        block = render_mix.BLOCK
        upto = min(-(-(last + SR) // block) * block, frames)
        meters = finish(coloured(Colour(chain), upto, (0.0, 1.0)), gains)
    progress.at(1.0)
    return {
        "path": str(out),
        **meters.levels(),
        "durationSec": (end - start) / rate,
        "renderMs": round((time.monotonic() - began) * 1000),
    }
