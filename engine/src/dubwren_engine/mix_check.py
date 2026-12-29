"""`analyze.mixCheck` (SPEC §4.7.7): plain measurements of a finished song, each with a published
engineering norm to compare it with. It changes no audio and gives no overall score.

The song is read in blocks, so memory does not grow with it.
"""

import hashlib
import json
import math
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, NamedTuple

import dsp_kernels
import numpy as np
import soundfile as sf
from scipy.signal import butter, sosfilt

from dubwren_engine.hybrid_align import Residual, residual
from dubwren_engine.hybrid_bus import LATENCY_D
from dubwren_engine.master_presets import effective
from dubwren_engine.meters import LoudnessMeter, PeakMeter
from dubwren_engine.render_master import gains_key, reduction_db
from dubwren_engine.render_mix import (
    audible,
    checked_document,
    fail,
    song_frames,
    track_blocks,
    track_path,
)
from dubwren_engine.stereo_kernel import planes
from dubwren_engine.track_reader import SR

_BLOCK_SEC = 5
_HOPS_PER_SEC, _WINDOW_HOPS = 10, 4  # windows of 400 ms, one every 100 ms, as BS.1770 has them
_LOW_HZ = 150
# Mean square under which there is nothing to judge (-70 dBFS, BS.1770's absolute gate): the left
# and right of dither are unrelated, which would look like a phase problem in every quiet passage.
_NOTHING = 1e-7
_LOSS_CAP_DB = 100.0  # for a low end that cancels completely
# An over reaches full scale, which in a 24-bit file is this code.
_FULL_SCALE = 1 - 2**-23

_MAX_TRUE_PEAK = -1.0
_MAX_LOSS_DB = 3.0
_MAX_LAG_MS = 5.0
_MAX_UNDER_TARGET_LU = 1.0
# How §4.7.7 found these two: a groove that is not the guide's matches it by less, and only a
# flipped loop, not one that is a little off or unrelated, correlates by less.
_MIN_MATCH = 0.5
_FLIPPED = -0.5

RATE = SR  # the check's own render needs no other: the mix is made at this rate


class _Value(NamedTuple):
    name: str
    value: float | None  # `None`: there is nothing to measure
    unit: str


def _rounded(value: float | None, digits: int) -> float | None:
    return None if value is None else round(value, digits) + 0.0  # never -0.0


def _check(
    name: str,
    measured: str,
    values: list[_Value],
    warning: bool | str,
    ranges: list[tuple[float, float]] | None = None,
) -> dict[str, Any]:
    """`warning` is a status by its name when it is neither of the two usual ones."""
    checked = {
        "id": name,
        "measured": measured,
        "values": [v._asdict() for v in values],
        "status": warning if isinstance(warning, str) else "warning" if warning else "pass",
    }
    if ranges:
        checked["ranges"] = [[round(a, 5), round(b, 5)] for a, b in ranges]
    return checked


class _LowBand:
    """Under 150 Hz: a 4th-order Butterworth, in blocks."""

    def __init__(self, rate: int) -> None:
        self._sections = butter(4, _LOW_HZ, fs=rate, output="sos")
        self._state = np.zeros((len(self._sections), 2, 2))

    def process(self, x: np.ndarray) -> np.ndarray:
        y, self._state = sosfilt(self._sections, x, axis=0, zi=self._state)
        return y


class _Phase:
    """The correlation of left and right in windows of 400 ms."""

    def __init__(self, rate: int) -> None:
        self._hop = rate // _HOPS_PER_SEC
        self._sums: list[np.ndarray] = []

    def add(self, x: np.ndarray) -> None:
        """Every block but the last is a whole number of hops."""
        x = x[: len(x) // self._hop * self._hop].astype("float64")
        left, right = x[:, 0], x[:, 1]
        products = np.stack([left * left, right * right, left * right], axis=1)
        self._sums.append(products.reshape(-1, self._hop, 3).sum(axis=1))

    def check(self) -> dict[str, Any]:
        sums = np.concatenate([np.zeros((0, 3)), *self._sums])
        n = max(len(sums) - _WINDOW_HOPS + 1, 0)
        windows = sum((sums[i : i + n] for i in range(_WINDOW_HOPS)), np.zeros((n, 3)))
        left, right, both = windows.T / (_WINDOW_HOPS * self._hop)
        heard = left + right > 2 * _NOTHING
        # A sound on one side only is not out of phase with anything.
        related = (left > _NOTHING) & (right > _NOTHING)
        level = np.sqrt(left * right)
        r = np.divide(both, level, out=np.zeros(n), where=related)
        mean = worst = None
        if heard.any():
            mean = _rounded(float(r[heard].mean()), 3)
            worst = _rounded(float(r[heard].min()), 3)
        bad = np.flatnonzero(heard & (np.round(r, 3) < 0))
        ranges = _joined(
            (int(i) / _HOPS_PER_SEC, (int(i) + _WINDOW_HOPS) / _HOPS_PER_SEC) for i in bad
        )
        values = [_Value("mean", mean, ""), _Value("worst", worst, "")]
        return _check("stereo-phase", "master", values, bool(ranges), ranges)


def _joined(ranges: Iterator[tuple[float, float]]) -> list[tuple[float, float]]:
    """Ranges in order of their start; those that touch become one."""
    out: list[tuple[float, float]] = []
    for start, end in ranges:
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], end)
        else:
            out.append((start, end))
    return out


class _LowEnd:
    """What the low end loses when left and right are summed."""

    def __init__(self, rate: int) -> None:
        self._low = _LowBand(rate)
        self._stereo = self._mono = 0.0
        self._frames = 0

    def add(self, x: np.ndarray) -> None:
        y = self._low.process(x.astype("float64"))
        self._stereo += float(np.sum(y**2)) / 2
        self._mono += float(np.sum(((y[:, 0] + y[:, 1]) / 2) ** 2))
        self._frames += len(y)

    def check(self) -> dict[str, Any]:
        loss = None
        if self._stereo > _NOTHING * self._frames:
            left = self._mono / self._stereo
            loss = min(-10 * math.log10(left), _LOSS_CAP_DB) if left > 0 else _LOSS_CAP_DB
        loss = _rounded(loss, 2)
        warning = loss is not None and loss > _MAX_LOSS_DB
        return _check("mono-low-end", "master", [_Value("lossDb", loss, "dB")], warning)


def _blocks(wav: Path) -> Iterator[np.ndarray]:
    with sf.SoundFile(wav) as file:
        yield from file.blocks(_BLOCK_SEC * file.samplerate, dtype="float32", always_2d=True)


def _overs(wav: Path, rate: int) -> list[tuple[float, float]]:
    """Where the song reaches full scale, on a sample or between two: one range for each time."""
    meter = dsp_kernels.TruePeak()
    found: list[np.ndarray] = []
    at = 0
    last = None
    for block in _blocks(wav):
        if last is None:
            meter.hold(float(block[0, 0]), float(block[0, 1]))
        last = block[-1:]
        found.append(np.array(meter.reaching(*planes(block), _FULL_SCALE), dtype="int64") + at)
        at += len(block)
    if last is not None:  # the last level is as late as the meter
        rest = np.repeat(last, meter.latency, axis=0)
        found.append(np.array(meter.reaching(*planes(rest), _FULL_SCALE), dtype="int64") + at)
    frames = np.concatenate([np.zeros(0, dtype="int64"), *found])
    if not len(frames):
        return []
    runs = np.split(frames, np.flatnonzero(np.diff(frames) > 1) + 1)
    return [(max(int(run[0]), 0) / rate, min(int(run[-1]) + 1, at) / rate) for run in runs]


def _loudness(
    lufs: float | None, true_peak: float | None, reduction: float | None, target: float | None
) -> dict[str, Any]:
    reasons = []
    if true_peak is not None and true_peak > _MAX_TRUE_PEAK:
        reasons.append("peak")
    if lufs is not None and target is not None and round(target - lufs, 2) > _MAX_UNDER_TARGET_LU:
        reasons.append("quiet")
    values = [
        _Value("lufsI", lufs, "LUFS"),
        _Value("truePeakDbtp", true_peak, "dBTP"),
        _Value("reductionDb", reduction, "dB"),
    ]
    checked = _check("loudness", "master", values, bool(reasons))
    return {**checked, "reasons": reasons} if reasons else checked


def _master_checks(
    wav: Path, target: float | None, reduction: float | None
) -> list[dict[str, Any]]:
    """The four checks of the mastered song: loudness, stereo phase, mono low end, clipping.
    `reduction` is what the limiter did to it, which the file does not show."""
    try:
        info = sf.info(wav)
    except sf.LibsndfileError as exc:
        raise fail("BAD_AUDIO", f"Cannot read {wav.name}: {exc}") from exc
    if info.channels != 2:
        raise fail("BAD_AUDIO", f"{wav.name} is not a stereo file.")
    rate = info.samplerate
    loudness, peak, phase, low = LoudnessMeter(rate), PeakMeter(), _Phase(rate), _LowEnd(rate)
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="check") as pool:
        for block in _blocks(wav):
            for job in [pool.submit(m.add, block) for m in (loudness, peak, phase, low)]:
                job.result()
    level = peak.dbtp()
    # Only a song that gets there is read again for the places.
    reaches = level is not None and level >= 20 * math.log10(_FULL_SCALE)
    overs = _overs(wav, rate) if reaches else []
    count = [_Value("overs", len(overs), "count")]
    return [
        _loudness(
            _rounded(loudness.integrated(), 2), _rounded(level, 2), _rounded(reduction, 2), target
        ),
        phase.check(),
        low.check(),
        _check("clipping", "master", count, bool(overs), overs),
    ]


def _drum_loop(doc: dict[str, Any]) -> dict[str, Any] | None:
    """The drum loop, when it is in the mix: a muted one is not."""
    return next((t for t in audible(doc["tracks"]) if t.get("drumLoop") is not None), None)


def _guide_of(doc: dict[str, Any], loop: dict[str, Any]) -> dict[str, Any] | None:
    return next((t for t in doc["tracks"] if t["id"] == loop["drumLoop"]["guideTrackId"]), None)


def _loop_residual(project: Path, doc: dict[str, Any], loop: dict[str, Any]) -> Residual | None:
    guide, bpm = _guide_of(doc, loop), doc["bpm"]["value"]
    return residual(project, loop, guide, bpm) if guide and bpm else None


def _loop_checks(
    loop: dict[str, Any], found: Residual | None, correlation: float | None
) -> list[dict[str, Any]]:
    """What the two measurements of the loop say. Where the user placed it by hand it is where they
    want it, so the numbers are only information. Where the old drums play another groove, there is
    nothing to judge it by."""
    align = loop["drumLoop"]["align"]
    lag = _rounded(abs(found.ms), 2) if found else None
    late = lag is not None and lag > _MAX_LAG_MS
    timing: bool | str = late
    # A loop that is not on time can look flipped: the timing comes first.
    phase: bool | str = "unsure" if late else correlation is not None and correlation < _FLIPPED
    if align and align["method"] == "manual":
        timing = phase = "info"
    elif found is None or found.match < _MIN_MATCH:
        timing = phase = "unsure"
    ranges = [found.compared] if found and timing is True else None
    return [
        _check("loop-timing", "mix", [_Value("lagMs", lag, "ms")], timing, ranges),
        _check("loop-phase", "mix", [_Value("correlation", correlation, "")], phase),
    ]


def _loop_correlation(project: Path, doc: dict[str, Any], loop: dict[str, Any]) -> float | None:
    """The loop against the sum of the other members under 150 Hz, both as they reach the Hybrid
    Bus, from where the loop comes in."""
    bus = doc["hybridBus"]
    members = set(bus["members"]) if bus else {t["id"] for t in doc["tracks"]}
    heard = [t for t in audible(doc["tracks"]) if t is loop or t["id"] in members]
    correlation = None
    if len(heard) > 1:
        frames = song_frames(project, doc)
        start = round(loop["offsetSec"] * SR) + (LATENCY_D if bus else 0)
        loop_low, others_low = _LowBand(SR), _LowBand(SR)
        at, products = 0, np.zeros(3)
        # The aliases of a saturation that is not oversampled do not reach the low band.
        blocks = track_blocks(project, {**doc, "tracks": heard}, frames, oversampled=False)
        for tracks, outputs in blocks:
            a, b = np.zeros((2, *outputs[0].shape))
            for rendered, out in zip(tracks, outputs, strict=True):
                part = a if rendered.id == loop["id"] else b
                part += out
            a, b = loop_low.process(a), others_low.process(b)
            into = max(start - at, 0)
            at += len(a)
            a, b = a[into:], b[into:]
            products += [np.sum(a * a), np.sum(b * b), np.sum(a * b)]
        silent = 2 * _NOTHING * max(at - start, 1)
        if products[0] > silent and products[1] > silent:
            r = products[2] / math.sqrt(products[0] * products[1])
            correlation = _rounded(float(r), 3)
    return correlation


def _song_key(project: Path, doc: dict[str, Any]) -> str:
    return gains_key(project, doc, effective(doc["master"]), RATE, song_frames(project, doc))


def _render_id(project: Path, doc: dict[str, Any]) -> str:
    """Names the render that a check of `doc` measures: everything the mastered song depends on,
    and, with a drum loop, what its timing is compared with."""
    key = _song_key(project, doc)
    loop = _drum_loop(doc)
    guide = _guide_of(doc, loop) if loop else None
    compared: list[Any] = []
    if guide:
        stat = track_path(project, guide).stat()
        compared = [doc["bpm"]["value"], stat.st_size, stat.st_mtime_ns]
    return hashlib.sha256(json.dumps([key, compared]).encode()).hexdigest()[:32]


def mix_check_id(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir }` -> `{ renderId }`: another one than a check's means that the project
    changed since."""
    return {"renderId": _render_id(Path(params["projectDir"]), checked_document(params["doc"]))}


def mix_check(params: dict[str, Any]) -> dict[str, Any]:
    """`{ wav, doc, projectDir }` -> `MixCheckResult` (§4.7.7). `wav` is the mastered song of
    `doc`; the loop checks read the tracks."""
    doc, project = checked_document(params["doc"]), Path(params["projectDir"])
    render_id = _render_id(project, doc)
    loop = _drum_loop(doc)
    with ThreadPoolExecutor(max_workers=2, thread_name_prefix="loop") as pool:
        measures = (_loop_residual, _loop_correlation) if loop else ()
        jobs = [pool.submit(measure, project, doc, loop) for measure in measures]
        target = effective(doc["master"])["loudnessTarget"]
        reduction = reduction_db(project, _song_key(project, doc))
        loudness, phase, low, clipping = _master_checks(Path(params["wav"]), target, reduction)
        measured = [job.result() for job in jobs]
    checks = [loudness, phase, low, *(_loop_checks(loop, *measured) if loop else []), clipping]
    return {"renderId": render_id, "checks": checks}
