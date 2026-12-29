"""The Hybrid Bus in `render.mix` (SPEC §4.8.13, ADR-0017, ADR-0020): the engine's twin of the
bus's live graph.

A member runs `bandwidth` → `tone` → static gain → (`duck`, a slot) → the sat slot, then joins
the bus sum; `room` returns and `glue` act on that sum. The room's sends are taken from each
member's output after its sat slot (`room_send`), convolved per channel with a generated IR and
added to the sum (`room_return`). Every path into the master sum carries
exactly D base-rate samples, the delay of `sat`'s linear-phase oversampling filters: a member
through its sat slot, a non-member through a plain delay. The caller trims D leading samples from
the render, so the bus adds no offset. D applies whenever `hybridBus` is non-null, whatever is
enabled.

`Member`, `Room` and `Glue` work in blocks and carry their state, for `render.mix`; the functions
over whole arrays are for Auto-Match, which hears 30 seconds.
"""

from functools import cache
from pathlib import Path
from typing import Any

import dsp_kernels
import numpy as np
import soundfile as sf
from scipy.signal import oaconvolve

from dubwren_engine.filters import Filter, lowpass_coefficients, shelf_coefficients
from dubwren_engine.oversample import LATENCY_D, Delay, Oversampled
from dubwren_engine.stereo_kernel import Kernel
from dubwren_engine.track_reader import SR

# The native nodes' Qs (§4.6 linear 0.7071; §4.7.6 for the 4th-order Butterworth sections).
_Q12 = (0.7071,)
_Q24 = (0.5412, 1.3066)
_TONE_CORNERS_HZ = (150.0, 5000.0)


def _filtered(x: np.ndarray, filters: list[Filter]) -> np.ndarray:
    for f in filters:
        x = f.process(x)
    return x


def _bandwidth_filters(module: dict[str, Any] | None) -> list[Filter]:
    if not module or not module["enabled"] or module["freqHz"] is None:
        return []
    qs = _Q24 if module["slope"] == 24 else _Q12
    return [Filter(*lowpass_coefficients(module["freqHz"], q)) for q in qs]


def _tone_filters(module: dict[str, Any] | None) -> list[Filter]:
    if not module or not module["enabled"]:
        return []
    low, high = _TONE_CORNERS_HZ
    shelves = [("low", low, module["lowGainDb"]), ("high", high, module["highGainDb"])]
    return [Filter(*shelf_coefficients(*shelf)) for shelf in shelves if shelf[2] != 0]


def _bandwidth(x: np.ndarray, module: dict[str, Any] | None) -> np.ndarray:
    return _filtered(x, _bandwidth_filters(module))


def _tone(x: np.ndarray, module: dict[str, Any] | None) -> np.ndarray:
    return _filtered(x, _tone_filters(module))


class _Sat:
    """The sat slot: the signal delayed by D, with `sat` (`tanh(k·x)/k` at 4x) mixed in when it is
    on. The dry path is delayed inside the module, so dry and wet stay aligned."""

    def __init__(self, module: dict[str, Any] | None, oversampled: bool) -> None:
        self._dry = Delay(LATENCY_D)
        self._wet = None
        if module and module["enabled"]:
            k = 10 ** (module["driveDb"] / 20)
            self._mix = module["mixPct"] / 100
            self._curve = lambda x: np.tanh(k * x) / k
            self._wet = Oversampled(self._curve) if oversampled else Delay(LATENCY_D)
            self._oversampled = oversampled

    def process(self, x: np.ndarray) -> np.ndarray:
        dry = self._dry.process(x)
        if self._wet is None:
            return dry
        wet = self._wet.process(x if self._oversampled else self._curve(x))
        return (1 - self._mix) * dry + self._mix * wet


class Member:
    """One member's way through its inserts, the duck and its sat slot, in blocks: D samples late,
    float32. `flush` gives the last D. Without `oversampled` the saturation runs at the base rate:
    much faster, with aliases that only a render must not have."""

    def __init__(self, bus: dict[str, Any], track_id: str, oversampled: bool = True) -> None:
        insert = bus["inserts"].get(track_id, {}) if bus["enabled"] else {}
        bandwidth, tone = insert.get("bandwidth"), insert.get("tone")
        self._filters = _bandwidth_filters(bandwidth) + _tone_filters(tone)
        # `autoGain` and `balance`: one gain.
        self._gain_db = insert.get("autoGainDb", 0) + insert.get("balanceDb", 0)
        # The duck's LR4 low-pass; none on a track that never ducks.
        self._low: list[Filter] = []
        if bus["enabled"] and track_id in bus.get("duckTargetIds", ()):
            crossover = lowpass_coefficients(bus["duck"]["crossoverHz"], _Q12[0])
            self._low = [Filter(*crossover), Filter(*crossover)]
        self._sat = _Sat(insert.get("sat"), oversampled)
        self._channels = 2

    def process(self, x: np.ndarray, control: np.ndarray | None = None) -> np.ndarray:
        """`control` is the duck's `c(t) = 1 - g(t)`, one value per frame of `x`. A duck target
        gets the subtractive duck `y = x - c(t)·LP(x)`, LP an LR4 low-pass at `crossoverHz`; with
        `c = 0` the second term is exactly 0, so `y = x`."""
        self._channels = x.shape[1]
        x = _filtered(x, self._filters)
        if self._gain_db:
            x = x * 10 ** (self._gain_db / 20)
        if control is not None and self._low:
            x = x - control[:, None] * _filtered(x, self._low)
        return self._sat.process(x).astype("float32")

    def flush(self) -> np.ndarray:
        return self._sat.process(np.zeros((LATENCY_D, self._channels))).astype("float32")


def member(
    x: np.ndarray, bus: dict[str, Any], track_id: str, control: np.ndarray | None = None
) -> np.ndarray:
    """A member's whole strip output through `Member`: `len(x) + D` frames, float32."""
    way = Member(bus, track_id)
    return np.concatenate([way.process(x, control), way.flush()])


class Glue:
    """The glue compressor on the bus sum, in blocks: the `dsp-kernels` kernel, then `mixPct` of it
    over the sum itself (parallel compression). No look-ahead, so no latency."""

    def __init__(self, module: dict[str, Any]) -> None:
        self._mix = module["mixPct"] / 100
        kernel = dsp_kernels.Glue(
            float(SR),
            module["thresholdDb"],
            module["ratio"],
            module["kneeDb"],
            module["attackMs"],
            module["releaseMs"],
            module["makeupDb"],
        )
        self._kernel = Kernel(kernel)

    def process(self, x: np.ndarray) -> np.ndarray:
        """`x` is float32 `(n, 2)`."""
        wet = self._kernel.process(x)
        if self._mix == 1:
            return wet
        dry = (1 - self._mix) * x.astype("float64")
        return (dry + self._mix * wet.astype("float64")).astype("float32")


def glue(x: np.ndarray, module: dict[str, Any]) -> np.ndarray:
    return Glue(module).process(x)


def bus_glue(bus: dict[str, Any]) -> Glue | None:
    """The bus's glue, when it does anything."""
    on = bus["enabled"] and bus["glue"]["enabled"] and bus["glue"]["mixPct"] > 0
    return Glue(bus["glue"]) if on else None


def master_sum(bus_sum: np.ndarray, bus: dict[str, Any]) -> np.ndarray:
    """The bus sum after its room return and its glue."""
    compressor = bus_glue(bus)
    return compressor.process(bus_sum) if compressor else bus_sum


@cache
def _ir(ir_id: str) -> np.ndarray:
    """A room IR as `(frames, 2)` float64: the generated, pre-normalized file the app ships, read
    as it is (`scripts/gen_ir.py`). The browser's `ConvolverNode` (normalize = false) gets the same
    samples."""
    data, sr = sf.read(Path(__file__).parent / "ir" / f"{ir_id}.wav", dtype="float64")
    if sr != SR or data.shape[1] != 2:
        raise ValueError(
            f"The room IR {ir_id} must be 2 channels at {SR} Hz, not {data.shape[1]} at {sr}."
        )
    return data


def _send_gain(db: float | None) -> float:
    """dB to a linear gain; `None` (no send) is silence."""
    return 0.0 if db is None else 10 ** (db / 20)


def room_send(out: np.ndarray, bus: dict[str, Any], track_id: str) -> np.ndarray:
    """A member's send into the room: its output after the sat slot (so it carries D, like the
    return that comes of it) times its `sendDb`. A missing or `null` send, a disabled room or a
    disabled bus is zeros: exactly nothing."""
    room = bus["room"]
    if not (bus["enabled"] and room["enabled"]):
        return np.zeros_like(out)
    return out * _send_gain(room["sends"].get(track_id))


def room_return(room_in: np.ndarray, bus: dict[str, Any]) -> np.ndarray:
    """The sum of the sends, convolved per channel (L⊛IR_L, R⊛IR_R) with the room's IR, times
    `returnDb`, cut to the length of the sends: to be added to the bus sum, before the glue."""
    if not room_in.any():
        return room_in
    room = bus["room"]
    wet = oaconvolve(room_in.astype("float64"), _ir(room["irId"]), axes=0)[: len(room_in)]
    return (wet * _send_gain(room["returnDb"])).astype("float32")


class Room:
    """`room_return` in blocks: each block's reverb, and what it leaves to ring into the next ones.
    The sums run in another order than over the whole song, which moves a sample by a rounding
    error at most (-120 dBFS is allowed)."""

    def __init__(self, bus: dict[str, Any]) -> None:
        self._ir = _ir(bus["room"]["irId"])
        self._gain = _send_gain(bus["room"]["returnDb"])
        self._ringing = np.zeros((len(self._ir) - 1, 2))

    def process(self, room_in: np.ndarray) -> np.ndarray:
        n = len(room_in)
        wet = np.zeros((n + len(self._ringing), 2))
        wet[: len(self._ringing)] = self._ringing
        if room_in.any():
            wet += oaconvolve(room_in.astype("float64"), self._ir, axes=0)
        self._ringing = wet[n:]
        return (wet[:n] * self._gain).astype("float32")
