"""Auto-Match analysis, steps 2-5 of SPEC §4.8.13: swing, bandwidth, tone and loudness.

Pure functions over `(frames, channels)` float audio at 44.1 kHz: values and warnings out, nothing
written. The orchestration (`hybrid.autoMatch`) decides what to analyze, applies `touched`, and
writes the document. Everything here is deterministic.
"""

from typing import TypedDict

import numpy as np
from scipy.signal import find_peaks, welch

from dubwren_engine.bpm import _onset_envelope
from dubwren_engine.hybrid_bus import _bandwidth, _tone
from dubwren_engine.loudness import integrated_lufs

SR = 44_100


class SwingResult(TypedDict):
    """Step 2's answer; the keys are the JSON the caller maps to the document."""

    grid: str | None
    guidePct: float | None
    loopPct: float | None
    warnings: list[str]


# Step 2 (swing)
_ONSET_FFT, _ONSET_HOP = 512, 64  # 1.45 ms between frames, a 11.6 ms window
_ONSET_LOCAL_FRAMES = round(0.5 * SR / _ONSET_HOP)  # the 0.5 s local mean the envelope subtracts
_ONSET_FLOOR = 0.2  # a peak must reach this fraction of the highest one
_ONSET_GAP_SEC = 0.04  # two onsets closer than this are one
_OFF_BEAT = (0.4, 0.85)  # a pair-phase in this range is an "off-beat" onset; the on-beat is ~0
_MIN_ONSETS = 16
_SWING_MISMATCH_PCT = 4.0
_GRIDS = (("16th", 0.5), ("8th", 1.0))  # name, the beat pair's length in beats; ties go first

# Step 3 (bandwidth)
_WELCH_NFFT = 8192
_REFERENCE_HZ = (2_000, 8_000)  # the median of this band is the level a cliff falls away from
_CLIFF_DB = 24.0
_CLIFF_RANGE_HZ = (10_000, 19_500)

# Step 4 (tone)
_TONE_CORNERS_HZ = (150.0, 5_000.0)
_TONE_LIMIT_DB = 3.0

# Step 5 (loudness)
_GAIN_LIMIT_DB = 12.0


def bandwidth(source: np.ndarray) -> float | None:
    """Step 3: the frequency of a "cliff" in the long-term spectrum of the conformed source, or
    `None`. A cliff is the lowest frequency from which the spectrum stays at least 24 dB below its
    2-8 kHz median up to Nyquist; one outside 10-19.5 kHz does not count."""
    freqs, power = welch(source, SR, nperseg=_WELCH_NFFT, detrend=False, axis=0)
    power = power.astype("float64").mean(axis=1)
    reference = np.median(power[(freqs >= _REFERENCE_HZ[0]) & (freqs <= _REFERENCE_HZ[1])])
    if reference <= 0:
        return None  # silence
    below = power < reference * 10 ** (-_CLIFF_DB / 10)
    above = np.flatnonzero(~below)
    first = int(above[-1]) + 1 if len(above) else 0
    if first >= len(freqs):
        return None  # Nyquist itself is not below: no cliff
    cliff = float(freqs[first])
    return round(cliff, 1) if _CLIFF_RANGE_HZ[0] <= cliff <= _CLIFF_RANGE_HZ[1] else None


def _lr4_power(freqs: np.ndarray, kind: str, corner: float) -> np.ndarray:
    """|H(f)|^2 of the digital Linkwitz-Riley 4th-order low- or high-pass at `corner`: the square
    of the 2nd-order Butterworth's (bilinear, so the frequency is pre-warped as `butter` does)."""
    r4 = (np.tan(np.pi * freqs / SR) / np.tan(np.pi * corner / SR)) ** 4
    return (1 / (1 + r4) ** 2) if kind == "lowpass" else (r4 / (1 + r4)) ** 2


def _band_db(x: np.ndarray) -> list[float] | None:
    """Energy in dB of the (low, mid, high) LR4 bands (<150 Hz, 150 Hz-5 kHz, >5 kHz), or `None`
    if there is no mid band. Read off the Welch spectrum through the bands' own responses, which
    is what filtering and taking the mean square comes to, at a fraction of the time."""
    low_corner, high_corner = _TONE_CORNERS_HZ
    freqs, power = welch(x, SR, nperseg=_WELCH_NFFT, detrend=False, scaling="spectrum", axis=0)
    power = power.astype("float64").mean(axis=1)
    above_low = _lr4_power(freqs, "highpass", low_corner)
    energy = [
        float(np.sum(power * response))
        for response in (
            _lr4_power(freqs, "lowpass", low_corner),
            above_low * _lr4_power(freqs, "lowpass", high_corner),
            above_low * _lr4_power(freqs, "highpass", high_corner),
        )
    ]
    if min(energy) <= 0:
        return None
    return [float(10 * np.log10(e)) for e in energy]


def tone(guide: np.ndarray, loop: np.ndarray) -> tuple[float, float]:
    """Step 4: `(lowGainDb, highGainDb)`, the shelf gains that bring the loop's low/mid and
    high/mid energy ratios to the guide's, each clamped to +-3 dB. Both arrays cover the overlap
    region. A band with no energy in either signal leaves its gain at 0."""
    g, other = _band_db(guide), _band_db(loop)
    if g is None or other is None:
        return 0.0, 0.0
    gains = [
        round(
            float(np.clip((g[i] - g[1]) - (other[i] - other[1]), -_TONE_LIMIT_DB, _TONE_LIMIT_DB)),
            1,
        )
        + 0.0
        for i in (0, 2)
    ]
    return gains[0], gains[1]


def auto_gain_db(
    guide: np.ndarray,
    loop: np.ndarray,
    bandwidth_hz: float | None,
    low_gain_db: float,
    high_gain_db: float,
    guide_lufs: float | None = None,
) -> float | None:
    """Step 5: `autoGainDb`, clamped to +-12 dB, from the BS.1770 integrated loudness of the guide
    against the key track after steps 3-4 (the bus's own `bandwidth` and `tone` modules, applied
    to `loop`). Both arrays cover the region where both are present. `guide_lufs` is the guide's
    loudness when the caller has measured it already. `None` when either has no measurable
    loudness."""
    treated = _bandwidth(loop, {"enabled": True, "freqHz": bandwidth_hz, "slope": 24})
    treated = _tone(
        treated, {"enabled": True, "lowGainDb": low_gain_db, "highGainDb": high_gain_db}
    )
    loud_guide = integrated_lufs(guide, SR) if guide_lufs is None else guide_lufs
    loud_loop = integrated_lufs(treated, SR)
    if loud_guide is None or loud_loop is None:
        return None
    return round(float(np.clip(loud_guide - loud_loop, -_GAIN_LIMIT_DB, _GAIN_LIMIT_DB)), 1) + 0.0


def _onsets(x: np.ndarray, start_sec: float) -> np.ndarray:
    """Onset times in seconds: peaks of the spectral-flux envelope, `start_sec` being the time of
    the first sample."""
    envelope = _onset_envelope(x.mean(axis=1), _ONSET_FFT, _ONSET_HOP, _ONSET_LOCAL_FRAMES)
    if not np.any(envelope > 0):
        return np.zeros(0)
    peaks, _ = find_peaks(
        envelope,
        height=_ONSET_FLOOR * envelope.max(),
        distance=max(1, round(_ONSET_GAP_SEC * SR / _ONSET_HOP)),
    )
    return start_sec + peaks * _ONSET_HOP / SR


def _off_beat_phases(onsets: np.ndarray, pair_sec: float, first_beat_sec: float) -> np.ndarray:
    """Where the off-beat onsets fall within their beat pair, as a fraction of it."""
    phase = ((onsets - first_beat_sec) / pair_sec) % 1.0
    return phase[(phase >= _OFF_BEAT[0]) & (phase < _OFF_BEAT[1])]


def swing(
    guide: np.ndarray, loop: np.ndarray, bpm: float, first_beat_sec: float, start_sec: float = 0.0
) -> SwingResult:
    """Step 2: the swing of the guide and of the loop, `{grid, guidePct, loopPct, warnings}`.

    Both arrays cover the overlap region, whose first sample is at `start_sec` on the timeline.
    Swing is the median position of the off-beat onsets within their beat pair (8th grid: a beat;
    16th grid: half a beat): 50 is straight, 66.7 a triplet. The grid with more qualifying onsets
    (guide and loop together) is used for both. A side with fewer than 16 gets no value and a
    `not-enough-onsets` warning; a gap over 4 points gives `swing-mismatch`."""
    beat = 60 / bpm
    onsets = [_onsets(guide, start_sec), _onsets(loop, start_sec)]
    best = max(
        _GRIDS,
        key=lambda grid: sum(
            len(_off_beat_phases(o, grid[1] * beat, first_beat_sec)) for o in onsets
        ),
    )
    phases = [_off_beat_phases(o, best[1] * beat, first_beat_sec) for o in onsets]
    found = [round(100 * float(np.median(p)), 1) if len(p) >= _MIN_ONSETS else None for p in phases]
    warnings = []
    if None in found:
        warnings.append("not-enough-onsets")
    elif abs(found[0] - found[1]) > _SWING_MISMATCH_PCT:
        warnings.append("swing-mismatch")
    return {
        "grid": best[0] if any(v is not None for v in found) else None,
        "guidePct": found[0],
        "loopPct": found[1],
        "warnings": warnings,
    }


def overlap(
    guide: np.ndarray, loop: np.ndarray, loop_offset_sec: float
) -> tuple[np.ndarray, np.ndarray, int]:
    """The region where both are present, from the loop's start to the guide's end: the guide's
    part of it, one period of `loop` tiled across it, and its first sample on the timeline."""
    start = round(loop_offset_sec * SR)
    region = guide[start:]
    placed = np.tile(loop, (-(-len(region) // max(len(loop), 1)), 1))[: len(region)]
    return region, placed, start
