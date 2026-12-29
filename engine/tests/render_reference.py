"""`render.mix` as it was before it worked in blocks: whole tracks in memory. Copied, not
imported, from the engine at commit 716a1e3, so the block-wise render has something to be compared
with, bit for bit, on any machine. Never "fix" or simplify it.
"""

import json
import math
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from pathlib import Path
from typing import Any

import dsp_kernels
import numpy as np
import soundfile as sf
from scipy.signal import lfilter, oaconvolve, upfirdn

import dubwren_engine
from dubwren_engine.render_mix import build_control, build_layer_loop
from dubwren_engine.wav_writer import resample

SR = 44_100
_PACKAGE = Path(dubwren_engine.__file__).parent
CROSSFADE_N, FADE_N = 662, 220
_Q = 0.7071
_HPF_OFF_HZ, _LPF_OFF_HZ = 10.0, SR / 2

_FIR = json.loads((_PACKAGE / "os4x_fir.json").read_text())
_H1, _H2 = (np.array(stage["taps"]) for stage in _FIR["stages"])
# Up and down each delay (2·g1 + g2) samples at 4x, so 2·(2·g1 + g2) / 4 at the base rate.
LATENCY_D: int = (2 * (len(_H1) // 2) + len(_H2) // 2) // 2

# The native nodes' Qs (§4.6 linear 0.7071; §4.7.6 for the 4th-order Butterworth sections).
_Q12 = (0.7071,)
_Q24 = (0.5412, 1.3066)
_TONE_CORNERS_HZ = (150.0, 5000.0)

# One channel of a sat's filters per thread: they are most of a render, and scipy runs them without
# the GIL. Its jobs start no others, so members rendered in parallel can share it.
_CHANNELS = ThreadPoolExecutor(max_workers=4, thread_name_prefix="sat")


def _lowpass(x: np.ndarray, freq: float, q: float) -> np.ndarray:
    """The RBJ Audio-EQ-Cookbook low-pass, as `BiquadFilterNode` computes it (linear Q)."""
    w0 = 2 * math.pi * freq / SR
    cos, alpha = math.cos(w0), math.sin(w0) / (2 * q)
    b = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2]
    return lfilter(b, [1 + alpha, -2 * cos, 1 - alpha], x, axis=0)


def _shelf(x: np.ndarray, kind: str, freq: float, gain_db: float) -> np.ndarray:
    """The Web Audio spec's `lowshelf` / `highshelf` (S = 1, so α = sin(ω0)/√2)."""
    if gain_db == 0:
        return x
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
    return lfilter(b, den, x, axis=0)


def _bandwidth(x: np.ndarray, module: dict[str, Any] | None) -> np.ndarray:
    if not module or not module["enabled"] or module["freqHz"] is None:
        return x
    for q in _Q24 if module["slope"] == 24 else _Q12:
        x = _lowpass(x, module["freqHz"], q)
    return x


def _tone(x: np.ndarray, module: dict[str, Any] | None) -> np.ndarray:
    if not module or not module["enabled"]:
        return x
    low, high = _TONE_CORNERS_HZ
    return _shelf(_shelf(x, "low", low, module["lowGainDb"]), "high", high, module["highGainDb"])


def _static_gain(x: np.ndarray, insert: dict[str, Any]) -> np.ndarray:
    """`autoGain` and `balance`: one gain."""
    db = insert.get("autoGainDb", 0) + insert.get("balanceDb", 0)
    return x * 10 ** (db / 20) if db else x


def _duck(
    x: np.ndarray, bus: dict[str, Any], track_id: str, control: np.ndarray | None
) -> np.ndarray:
    """The subtractive duck of a duck target, before its sat slot: `y = x - c(t)·LP(x)`, LP an LR4
    low-pass at `crossoverHz`. `control` is `c(t) = 1 - g(t)` on `x`'s timeline (one value per
    frame); with `c = 0` the second term is exactly 0, so `y = x`."""
    if control is None or track_id not in bus["duckTargetIds"]:
        return x
    return x - control[:, None] * lr4_lowpass(x, bus["duck"]["crossoverHz"])


def lr4_lowpass(x: np.ndarray, freq: float) -> np.ndarray:
    """Linkwitz-Riley 4th order: two cascaded Butterworth sections (the RBJ low-pass, Q 0.7071)."""
    return _lowpass(_lowpass(x, freq, _Q12[0]), freq, _Q12[0])


def _oversampled_tanh(x: np.ndarray, drive_db: float) -> np.ndarray:
    """`tanh(k·x)/k` between the 4x filters; delayed by D, `len(x)` long (`x` ends in D zeros)."""
    k = 10 ** (drive_db / 20)

    def channel(c: int) -> np.ndarray:
        up = upfirdn(2 * _H1, x[:, c], up=2)
        up = upfirdn(2 * _H2, up, up=2)
        down = upfirdn(_H2, np.tanh(k * up) / k, down=2)
        return upfirdn(_H1, down, down=2)[: len(x)]

    return np.stack(list(_CHANNELS.map(channel, range(x.shape[1]))), axis=1)


def _sat_slot(x: np.ndarray, module: dict[str, Any] | None) -> np.ndarray:
    """The sat slot: `x` delayed by D, with `sat` mixed in when it is on. The dry path is delayed
    inside the module, so dry and wet stay aligned."""
    padded = np.concatenate([x, np.zeros((LATENCY_D, x.shape[1]))])
    dry = np.concatenate([np.zeros((LATENCY_D, x.shape[1])), x])
    if not module or not module["enabled"]:
        return dry
    mix = module["mixPct"] / 100
    return (1 - mix) * dry + mix * _oversampled_tanh(padded, module["driveDb"])


def delayed(x: np.ndarray) -> np.ndarray:
    """A non-member's route: D samples of delay, before the master sum."""
    return np.concatenate([np.zeros((LATENCY_D, x.shape[1]), dtype=x.dtype), x])


def member(
    x: np.ndarray, bus: dict[str, Any], track_id: str, control: np.ndarray | None = None
) -> np.ndarray:
    """A member's strip output through its inserts and sat slot: `len(x) + D` frames, float32.
    `control` is the duck's `c(t)` on the same timeline, for a duck target."""
    if bus["enabled"]:
        insert = bus["inserts"].get(track_id, {})
        x = _static_gain(_tone(_bandwidth(x, insert.get("bandwidth")), insert.get("tone")), insert)
        x = _duck(x, bus, track_id, control)
        return _sat_slot(x, insert.get("sat")).astype("float32")
    return delayed(x.astype("float32"))


def glue(x: np.ndarray, module: dict[str, Any]) -> np.ndarray:
    """The glue compressor on the bus sum: the `dsp-kernels` kernel, then `mixPct` of it over the
    sum itself (parallel compression). No look-ahead, so no latency. `x` is float32 `(n, 2)`."""
    mix = module["mixPct"] / 100
    left, right = dsp_kernels.Glue(
        float(SR),
        module["thresholdDb"],
        module["ratio"],
        module["kneeDb"],
        module["attackMs"],
        module["releaseMs"],
        module["makeupDb"],
    ).process(*(np.ascontiguousarray(x[:, c], dtype="<f4").tobytes() for c in (0, 1)))
    wet = np.stack([np.frombuffer(left, "<f4"), np.frombuffer(right, "<f4")], axis=1)
    if mix == 1:
        return wet
    return ((1 - mix) * x.astype("float64") + mix * wet.astype("float64")).astype("float32")


def master_sum(bus_sum: np.ndarray, bus: dict[str, Any]) -> np.ndarray:
    """The bus sum after its room return and its glue."""
    on = bus["enabled"] and bus["glue"]["enabled"] and bus["glue"]["mixPct"] > 0
    return glue(bus_sum, bus["glue"]) if on else bus_sum


@cache
def _ir(ir_id: str) -> np.ndarray:
    """A room IR as `(frames, 2)` float64: the generated, pre-normalized file the app ships, read
    as it is (`scripts/gen_ir.py`). The browser's `ConvolverNode` (normalize = false) gets the same
    samples."""
    data, sr = sf.read(_PACKAGE / "ir" / f"{ir_id}.wav", dtype="float64")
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


def _ramp(n: int) -> np.ndarray:
    """Raised cosine, 0..1, as a column so it scales every channel."""
    return ((1 - np.cos(np.pi * (np.arange(n) + 0.5) / n)) / 2)[:, None]


def _treat(audio: np.ndarray, start: int, end: int) -> tuple[np.ndarray, str]:
    y = audio[start:end].astype(np.float64)
    if start >= CROSSFADE_N:  # equal-power crossfade of the tail into what precedes the region
        angle = np.pi / 2 * _ramp(CROSSFADE_N)
        before = audio[start - CROSSFADE_N : start]
        y[-CROSSFADE_N:] = y[-CROSSFADE_N:] * np.cos(angle) + before * np.sin(angle)
        return y, "crossfade"
    ramp = _ramp(FADE_N)
    y[-FADE_N:] *= 1 - ramp
    y[:FADE_N] *= ramp
    return y, "fade"


def read_track(path: Path) -> np.ndarray:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    return resample(data, sr, SR)


def _gain(db: float | None) -> float:
    return 0.0 if db is None else 10 ** (db / 20)


def _biquad(x: np.ndarray, kind: str, freq: float) -> np.ndarray:
    """RBJ Audio-EQ-Cookbook low-pass / high-pass, as `BiquadFilterNode` computes it."""
    if kind == "lowpass" and freq >= SR / 2:
        return x
    w0 = 2 * math.pi * freq / SR
    cos, alpha = math.cos(w0), math.sin(w0) / (2 * _Q)
    edge = 1 - cos if kind == "lowpass" else 1 + cos
    b = [edge / 2, edge if kind == "lowpass" else -edge, edge / 2]
    return lfilter(b, [1 + alpha, -2 * cos, 1 - alpha], x, axis=0)


def _pan(x: np.ndarray, pan: float) -> np.ndarray:
    """`StereoPannerNode`'s equal-power law, for a mono or a stereo input."""
    if x.shape[1] == 1:
        angle = (pan + 1) / 2 * math.pi / 2
        return x * [math.cos(angle), math.sin(angle)]
    angle = (pan + 1 if pan <= 0 else pan) * math.pi / 2
    left, right = x[:, 0], x[:, 1]
    if pan <= 0:
        return np.stack([left + right * math.cos(angle), right * math.sin(angle)], axis=1)
    return np.stack([left * math.cos(angle), right + left * math.sin(angle)], axis=1)


def _timeline(audio: np.ndarray, offset: int, frames: int, loop: bool) -> np.ndarray:
    """`audio` placed `offset` frames into a silent track of `frames`; a loop repeats to the end."""
    out = np.zeros((frames, audio.shape[1]))
    room = max(frames - offset, 0)
    if loop:
        audio = audio[np.arange(room) % len(audio)]
    out[frames - room : frames - room + min(room, len(audio))] = audio[:room]
    return out


def _strip(x: np.ndarray, track: dict[str, Any]) -> np.ndarray:
    hpf, lpf = track["hpf"], track["lpf"]
    x = x * _gain(track["trimDb"])
    x = _biquad(x, "highpass", hpf["freqHz"] if hpf["enabled"] else _HPF_OFF_HZ)
    x = _biquad(x, "lowpass", lpf["freqHz"] if lpf["enabled"] else _LPF_OFF_HZ)
    return _pan(x, track["pan"]) * _gain(track["faderDb"])


def _audible(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The §4.4.3 truth table: with any solo, only soloed tracks; otherwise the unmuted ones."""
    soloed = [t for t in tracks if t["solo"]]
    return soloed or [t for t in tracks if not t["mute"]]


def _is_loop(track: dict[str, Any]) -> bool:
    return track["kind"] == "aux" and track["loop"]["enabled"]


def _cached(call: Any, project: Path, doc: dict[str, Any], track: dict[str, Any], to: str) -> Any:
    out = project / "cache" / to
    return call({"doc": doc, "trackId": track["id"], "projectDir": project, "outDir": out})


def duck_curve(loop: np.ndarray, duck: dict[str, Any]) -> np.ndarray:
    mono = np.tile(loop.astype("float64").mean(axis=1), 2)
    key = lr4_lowpass(mono, 120.0).astype("float32")
    follower = dsp_kernels.Follower(float(SR), 2.0, float(duck["releaseMs"]))
    env = np.frombuffer(follower.process(key.tobytes()), dtype="<f4")[len(loop) :]
    env = env.astype("float64")
    p99 = np.percentile(env, 99)
    e = np.clip(env / p99, 0.0, 1.0) if p99 > 0 else np.zeros_like(env)
    c = 1.0 - 10.0 ** (-duck["depthDb"] * e / 20.0)
    return np.roll(c, -round(duck["lookaheadMs"] * SR / 1000)).astype("float32")


def _duck_control(project: Path, doc: dict[str, Any], frames: int) -> np.ndarray | None:
    bus = doc["hybridBus"]
    if not (bus and bus["enabled"] and bus["duck"]["enabled"] and bus["duckTargetIds"]):
        return None
    key = next((t for t in _audible(doc["tracks"]) if t["id"] == bus["keyTrackId"]), None)
    if key is None or not _is_loop(key):
        return None
    control = read_track(Path(_cached(build_control, project, doc, key, "control")["controlFile"]))
    return _timeline(control, round(key["offsetSec"] * SR), frames, True)[:, 0]


def render(
    project: Path, doc: dict[str, Any], frames: int, start: int = 0, end: int | None = None
) -> np.ndarray:
    """The mix of `doc`, a song of `frames`, from `start` to `end`: float32 `(frames, 2)`."""
    end = frames if end is None else end
    bus = doc["hybridBus"]
    latency = LATENCY_D if bus else 0
    mix = np.zeros((end + latency, 2), dtype="float32")
    bus_sum = np.zeros_like(mix)
    control = _duck_control(project, doc, end)
    room_in = np.zeros_like(mix)
    for track in _audible(doc["tracks"]):
        loop = _is_loop(track)
        if loop:
            path = Path(_cached(build_layer_loop, project, doc, track, "loops")["loopFile"])
        else:
            prepped = track.get("preppedFile") if track["variant"] == "prepped" else None
            path = project / (prepped or track["file"])
        placed = _timeline(read_track(path), round(track["offsetSec"] * SR), end, loop)
        strip = _strip(placed, track)
        if bus and track["id"] in bus["members"]:
            member_out = member(strip, bus, track["id"], control)
            bus_sum += member_out
            room_in += room_send(member_out, bus, track["id"])
        elif bus:
            mix += delayed(strip.astype("float32"))
        else:
            mix += strip.astype("float32")
    if bus:
        bus_sum += room_return(room_in, bus)
        mix = (mix + master_sum(bus_sum, bus))[latency:]
    return mix[start:]
