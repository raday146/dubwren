"""float64 numpy/scipy references for the prep ops (test-only; SPEC §4.8.6 golden tests).

Written from the RBJ cookbook and the delay law measured in spikes/s5/RESULTS.md, independently of
the compiler, so a compiler bug cannot cancel out. `residual_db` is the acceptance metric.
"""

from typing import Any

import numpy as np
from scipy import signal

SR = 44_100
Op = dict[str, Any]


def make_signal(
    seconds: float = 8.0, seed: int = 1, band_limit_hz: float | None = None
) -> np.ndarray:
    """Decorrelated stereo music-ish float32 (n, 2): coloured noise, tones, a kick-like thump.

    band_limit_hz brickwalls the signal (real music has nothing at Nyquist; a full-band noise
    floor alone costs any finite-transition resampler -40 dB, which says nothing about the op)."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros((n, 2))
    tones_hz = [(45, 0.3), (80, 0.2), (220, 0.15), (1000, 0.1), (3300, 0.05), (9000, 0.02)]
    for ch in range(2):
        pink = signal.lfilter(
            [0.049922035, -0.095993537, 0.050612699, -0.004408786],
            [1, -2.494956002, 2.017265875, -0.522189400],
            rng.standard_normal(n),
        )
        tones = sum(a * np.sin(2 * np.pi * (f + 7 * ch) * t + ch) for f, a in tones_hz)
        ph = t % 0.5
        thump = np.where(ph < 0.1, np.sin(2 * np.pi * 55 * ph) * np.exp(-30 * ph), 0)
        out[:, ch] = pink / pink.std() * 0.075 + tones + thump * (0.6 - 0.2 * ch)
    if band_limit_hz:
        spec = np.fft.rfft(out, axis=0)
        spec[np.fft.rfftfreq(n, 1 / SR) > band_limit_hz] = 0
        out = np.fft.irfft(spec, n, axis=0)
    out *= 0.5 / np.abs(out).max()
    return out.astype(np.float32)


def residual_db(out: np.ndarray, ref: np.ndarray) -> float:
    """20*log10(rms(out - ref) / rms(ref)) over the whole stereo file."""
    d = out.astype(np.float64) - ref.astype(np.float64)
    rms_d = max(float(np.sqrt(np.mean(d**2))), 1e-30)
    return float(20 * np.log10(rms_d / np.sqrt(np.mean(ref.astype(np.float64) ** 2))))


def _rbj(kind: str, f: float, q: float, gain_db: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    w0 = 2 * np.pi * f / SR
    c, s = np.cos(w0), np.sin(w0)
    al = s / (2 * q)
    amp = 10 ** (gain_db / 40)
    be = 2 * np.sqrt(amp) * al
    if kind == "highpass":
        b, a = [(1 + c) / 2, -(1 + c), (1 + c) / 2], [1 + al, -2 * c, 1 - al]
    elif kind == "lowpass":
        b, a = [(1 - c) / 2, 1 - c, (1 - c) / 2], [1 + al, -2 * c, 1 - al]
    elif kind == "peq":
        b, a = [1 + al * amp, -2 * c, 1 - al * amp], [1 + al / amp, -2 * c, 1 - al / amp]
    elif kind == "lowshelf":
        b = [
            amp * ((amp + 1) - (amp - 1) * c + be),
            2 * amp * ((amp - 1) - (amp + 1) * c),
            amp * ((amp + 1) - (amp - 1) * c - be),
        ]
        a = [
            (amp + 1) + (amp - 1) * c + be,
            -2 * ((amp - 1) + (amp + 1) * c),
            (amp + 1) + (amp - 1) * c - be,
        ]
    elif kind == "highshelf":
        b = [
            amp * ((amp + 1) + (amp - 1) * c + be),
            -2 * amp * ((amp - 1) + (amp + 1) * c),
            amp * ((amp + 1) + (amp - 1) * c - be),
        ]
        a = [
            (amp + 1) - (amp - 1) * c + be,
            2 * ((amp - 1) - (amp + 1) * c),
            (amp + 1) - (amp - 1) * c - be,
        ]
    else:
        raise ValueError(kind)
    return np.array(b) / a[0], np.array(a) / a[0]


def _biquad(
    x: np.ndarray,
    kind: str,
    f: float,
    q: float,
    gain_db: float = 0.0,
    channels: tuple[int, ...] = (0, 1),
) -> np.ndarray:
    y = x.astype(np.float64).copy()
    b, a = _rbj(kind, f, q, gain_db)
    for c in channels:
        y[:, c] = signal.lfilter(b, a, y[:, c])
    return y


def saturate_ref(y: np.ndarray, k: float, oversample: int = 4) -> np.ndarray:
    """tanh(k*x)/k with ideal (FFT) up/down resampling: the brickwall reference."""
    up = signal.resample(y, len(y) * oversample, axis=0)
    return signal.resample(np.tanh(k * up) / k, len(y), axis=0)


def wobble_ref(x: np.ndarray, cents: float, hz: float) -> np.ndarray:
    """Time-varying delay line (linear interpolation), vibrato's measured law, latency removed.

    The delay swings 221 -> 221 - 220*d samples at 44.1 kHz; d is chosen so the peak pitch
    deviation is `cents` (peak, not peak-to-peak): cents = 1200*log2(1 + 2*pi*hz*d*110/SR)."""
    d = float("%.6g" % ((2 ** (cents / 1200) - 1) / (2 * np.pi * hz * 110 / SR)))
    n0 = round(221 - 110 * d)
    lead = 223
    zeros = np.zeros((lead, x.shape[1]))
    xp = np.concatenate([zeros, x.astype(np.float64), np.zeros((n0 + 2, x.shape[1]))])
    m = np.arange(len(x)) + n0
    size = int(SR / hz)  # the LFO table length truncates
    delay = 221 - 110 * d * (1 - np.cos(2 * np.pi * (m % size) / size))
    pos = m - delay + lead
    i = np.floor(pos).astype(int)
    fr = (pos - i)[:, None]
    return (1 - fr) * xp[i] + fr * xp[i + 1]


def reference(x: np.ndarray, op: Op) -> np.ndarray:
    kind = op["op"]
    y = x.astype(np.float64)
    if kind == "tapeWobble":
        return wobble_ref(x, op["wowCents"], op["wowHz"])
    if kind in ("highpass", "lowpass"):
        for _ in range(2 if op["slope"] == 24 else 1):  # two identical Q 0.707 stages
            y = _biquad(y, kind, op["freqHz"], 0.707)
        return y
    if kind == "shelf":
        return _biquad(y, op["kind"] + "shelf", op["freqHz"], 0.5, op["gainDb"])
    if kind == "peq":
        ch = {"both": (0, 1), "left": (0,), "right": (1,)}[op["channels"]]
        return _biquad(y, "peq", op["freqHz"], op["q"], op["gainDb"], ch)
    if kind == "gain":
        return y * 10 ** (op["db"] / 20)
    if kind == "saturate":
        mix = op["mixPct"] / 100
        return (1 - mix) * y + mix * saturate_ref(y, 10 ** (op["driveDb"] / 20))
    if kind == "monoBass":
        mid, side = (y[:, 0] + y[:, 1]) / 2, (y[:, 0] - y[:, 1]) / 2
        b, a = _rbj("highpass", op["belowHz"], 0.707)
        side = signal.lfilter(b, a, side)
        return np.stack([mid + side, mid - side], axis=1)
    if kind == "width":
        avg = y.mean(axis=1, keepdims=True)
        return avg + (op["pct"] / 100) * (y - avg)
    raise ValueError(kind)
