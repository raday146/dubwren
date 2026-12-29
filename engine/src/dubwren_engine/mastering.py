"""The colour of the mastering chain (SPEC §4.7.1 steps 1-5, §4.7.2): input trim, saturation, wow
and flutter, stereo character with console tolerance, and gain drift, at 44.1 kHz.

Every module takes and returns `(frames, 2)` float32 blocks of any size, carries its state, and
may come out `latency` samples late; `Colour` trims that, so the song stays where it is. A module
that is off is not run at all.
"""

import math
from collections.abc import Callable, Iterable, Iterator
from typing import Any, NamedTuple, Protocol

import dsp_kernels
import numpy as np

from dubwren_engine.filters import Filter, allpass, dc_blocker, peaking, shelf_coefficients
from dubwren_engine.oversample import LATENCY_D, Delay, Oversampled
from dubwren_engine.stereo_kernel import Kernel
from dubwren_engine.track_reader import SR

TUBE_BIAS = 0.15
_DC_HZ = 5.0
_TONE_HZ = 10_000.0
_BELLS_HZ, _BELL_Q, _BELL_DB = (100.0, 1000.0, 8000.0), 0.7, 0.25
_ALLPASS_HZ, _ALLPASS_SHIFT = 18_000.0, 0.08

# The random movements are the same in every render of every song (§4.7.2: the same settings give
# the same file); only console tolerance has a seed the user can change.
WOW_SEED, GAIN_DRIFT_SEED = 1, 2


class _Module(Protocol):
    latency: int

    def process(self, x: np.ndarray) -> np.ndarray: ...


class _Trim:
    latency = 0

    def __init__(self, db: float) -> None:
        self._gain = 10 ** (db / 20)

    def process(self, x: np.ndarray) -> np.ndarray:
        return (x * self._gain).astype("float32")


class Saturation:
    """Tape: `tanh(k·x)/tanh(k)`. Tube: the same curve moved by a bias, which adds even harmonics,
    normalized the same way (0 stays 0 and 1 stays 1). A curve that is not symmetric also adds a DC
    offset, which the DC blocker takes away. Then tape's tone shelf, and the mix with the dry
    signal. `auto_gain_db` is the gain that brings the level back to the input's; it needs the
    whole song, so the caller applies it afterwards (every later module is linear)."""

    latency = LATENCY_D

    def __init__(self, module: dict[str, Any]) -> None:
        k = 10 ** (module["driveDb"] / 20)
        bias = TUBE_BIAS if module["type"] == "tube" else 0.0
        rest = math.tanh(k * bias)
        scale = math.tanh(k * (1 + bias)) - rest
        self._curve = Oversampled(lambda x: (np.tanh(k * (x + bias)) - rest) / scale)
        self._dc = dc_blocker(_DC_HZ)
        tone = module["toneDb"] if module["type"] == "tape" else 0
        self._tone = Filter(*shelf_coefficients("high", _TONE_HZ, tone)) if tone else None
        self._dry = Delay(LATENCY_D)
        self._mix = module["mixPct"] / 100
        self._auto_gain = module["autoGain"]
        self._energy_in = self._energy_out = 0.0

    def process(self, x: np.ndarray) -> np.ndarray:
        x = x.astype("float64")
        dry, wet = self._dry.process(x), self._dc.process(self._curve.process(x))
        if self._tone:
            wet = self._tone.process(wet)
        y = ((1 - self._mix) * dry + self._mix * wet).astype("float32")
        self._energy_in += float(np.sum(dry**2))
        self._energy_out += float(np.sum(y.astype("float64") ** 2))
        return y

    def auto_gain_db(self) -> float:
        if not self._auto_gain or self._energy_in <= 0 or self._energy_out <= 0:
            return 0.0
        # A thousandth of a dB: how a sum rounds depends on the block size, the gain must not.
        return round(10 * math.log10(self._energy_in / self._energy_out), 3)


def _wow_flutter(module: dict[str, Any]) -> Kernel:
    keys = ("wowCents", "wowHz", "flutterCents", "flutterHz", "drift")
    kernel = dsp_kernels.WowFlutter(float(SR), *(float(module[k]) for k in keys), WOW_SEED)
    return Kernel(kernel, kernel.latency)


def _gain_drift(module: dict[str, Any]) -> Kernel:
    depth, period = float(module["depthDb"]), float(module["periodSec"])
    return Kernel(dsp_kernels.GainDrift(float(SR), depth, period, GAIN_DRIFT_SEED))


def mulberry32(seed: int) -> Iterator[float]:
    """Random numbers in 0..1 that JavaScript can draw too, for the live preview (§4.7.2)."""
    mask = 0xFFFFFFFF
    a = seed
    while True:
        a = (a + 0x6D2B79F5) & mask
        t = ((a ^ (a >> 15)) * (a | 1)) & mask
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & mask)) & mask
        yield (t ^ (t >> 14)) / 2**32


class ConsoleTolerance(NamedTuple):
    """How far the left channel is off; the right one is off by the opposite. `corner_shift` is the
    distance between the two all-pass corners."""

    bells_db: list[float]
    corner_shift: float


def console_tolerance(seed: int, amount_pct: float) -> ConsoleTolerance:
    draw = mulberry32(seed)
    amount = amount_pct / 100
    bells = [_BELL_DB * amount * (2 * next(draw) - 1) for _ in _BELLS_HZ]
    return ConsoleTolerance(bells, _ALLPASS_SHIFT * amount * (1 if next(draw) < 0.5 else -1))


class Shelves:
    """A low and a high shelf, as the preview's `BiquadFilterNode`s compute them."""

    latency = 0

    def __init__(self, module: dict[str, Any]) -> None:
        self._filters = [
            Filter(*shelf_coefficients(kind, module[f"{kind}Hz"], module[f"{kind}Db"]))
            for kind in ("low", "high")
            if module[f"{kind}Db"]
        ]

    def process(self, x: np.ndarray) -> np.ndarray:
        for f in self._filters:
            x = f.process(x)
        return x.astype("float32")


class Stereo:
    """Small gain and delay differences between the channels, the width, and the console."""

    latency = 0

    def __init__(self, module: dict[str, Any]) -> None:
        half = module["asymDb"] / 2
        self._gains = np.array([10 ** (half / 20), 10 ** (-half / 20)])
        self._late = Delay(module["asymDelaySamples"])
        self._width = module["widthPct"] / 100
        console = module["consoleTolerance"]
        self._console: list[list[Filter]] = [[], []]
        if console["enabled"]:
            off = console_tolerance(console["seed"], console["amountPct"])
            self._console = [
                [
                    *(
                        peaking(hz, sign * db, _BELL_Q)
                        for hz, db in zip(_BELLS_HZ, off.bells_db, strict=True)
                    ),
                    allpass(_ALLPASS_HZ * (1 + sign * off.corner_shift / 2)),
                ]
                for sign in (1, -1)
            ]

    def process(self, x: np.ndarray) -> np.ndarray:
        x = x * self._gains
        left, right = x[:, 0], self._late.process(x[:, 1])
        if self._width != 1:
            mid, side = (left + right) / 2, (left - right) / 2 * self._width
            left, right = mid + side, mid - side
        channels = []
        for channel, filters in zip((left, right), self._console, strict=True):
            for f in filters:
                channel = f.process(channel)
            channels.append(channel)
        return np.stack(channels, axis=1).astype("float32")


def on_time(
    blocks: Iterable[np.ndarray], process: Callable[[np.ndarray], np.ndarray], latency: int
) -> Iterator[np.ndarray]:
    """A stream through `process`, which is `latency` samples late: as long as it was, and in the
    same place."""
    early = latency
    for block in blocks:
        y = process(block)
        if early < len(y):
            yield y[early:]
        early = max(early - len(y), 0)
    if latency:
        yield process(np.zeros((latency, 2), dtype="float32"))[early:]


class Colour:
    """Steps 1-5 for one render of one song."""

    def __init__(self, settings: dict[str, Any]) -> None:
        self._modules: list[_Module] = []
        self._saturation: Saturation | None = None
        if settings["inputTrimDb"]:
            self._modules.append(_Trim(settings["inputTrimDb"]))
        if settings["saturation"]["enabled"]:
            self._saturation = Saturation(settings["saturation"])
            self._modules.append(self._saturation)
        shelves = settings.get("shelves")
        if shelves and (shelves["lowDb"] or shelves["highDb"]):
            self._modules.append(Shelves(shelves))
        if settings["wowFlutter"]["enabled"]:
            self._modules.append(_wow_flutter(settings["wowFlutter"]))
        if settings["stereo"]["enabled"]:
            self._modules.append(Stereo(settings["stereo"]))
        if settings["gainDrift"]["enabled"]:
            self._modules.append(_gain_drift(settings["gainDrift"]))
        self.latency = sum(m.latency for m in self._modules)

    def _process(self, x: np.ndarray) -> np.ndarray:
        for module in self._modules:
            x = module.process(x)
        return x

    def run(self, blocks: Iterable[np.ndarray]) -> Iterator[np.ndarray]:
        """The song through every module that is on."""
        return on_time(blocks, self._process, self.latency)

    def auto_gain_db(self) -> float:
        """Saturation's auto gain, once the whole song has run; 0 when there is none."""
        return self._saturation.auto_gain_db() if self._saturation else 0.0
