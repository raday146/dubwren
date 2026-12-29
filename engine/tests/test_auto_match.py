"""Auto-Match analysis, steps 2-5 of SPEC §4.8.13 (swing, bandwidth, tone, loudness), on synthetic
audio with known answers. Pure functions: audio in, values and warnings out."""

from concurrent.futures import ThreadPoolExecutor
from typing import Any

import numpy as np
import pytest
from scipy.signal import butter, sosfilt

from dubwren_engine import auto_match, hybrid_auto_match

SR = 44_100


def noise(seconds: float, seed: int = 0, channels: int = 2) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return (0.1 * rng.standard_normal((int(seconds * SR), channels))).astype("float32")


def brickwall(x: np.ndarray, cutoff_hz: float) -> np.ndarray:
    """Zeroes everything above `cutoff_hz` (FFT brick wall)."""
    spec = np.fft.rfft(x, axis=0)
    spec[np.fft.rfftfreq(len(x), 1 / SR) > cutoff_hz] = 0
    return np.fft.irfft(spec, n=len(x), axis=0).astype("float32")


# --- step 3: bandwidth ------------------------------------------------------------------------


@pytest.mark.parametrize("cliff_hz", [12_000, 16_000, 19_000])
def test_a_brick_wall_is_found_within_250_hz(cliff_hz: int) -> None:
    found = auto_match.bandwidth(brickwall(noise(8), cliff_hz))
    assert found is not None and abs(found - cliff_hz) <= 250


def test_a_full_band_source_has_no_cliff() -> None:
    assert auto_match.bandwidth(noise(8)) is None


@pytest.mark.parametrize("cliff_hz", [8_000, 20_500])
def test_a_cliff_outside_10_to_19_5_khz_is_ignored(cliff_hz: int) -> None:
    assert auto_match.bandwidth(brickwall(noise(8), cliff_hz)) is None


def test_silence_has_no_cliff() -> None:
    assert auto_match.bandwidth(np.zeros((SR * 4, 2), dtype="float32")) is None


# --- step 4: tone -----------------------------------------------------------------------------


def banded(
    low_db: float, mid_db: float, high_db: float, seed: int, seconds: float = 10
) -> np.ndarray:
    """Three independent noise bands, well inside the LR4 bands (<150 Hz, 150 Hz-5 kHz, >5 kHz),
    at the given levels."""
    rng = np.random.default_rng(seed)
    out = np.zeros((int(seconds * SR), 2))
    for (lo, hi), db in zip(
        ((30, 100), (500, 2000), (8000, 12000)), (low_db, mid_db, high_db), strict=True
    ):
        sos = butter(4, [lo, hi], btype="bandpass", fs=SR, output="sos")
        band = sosfilt(sos, rng.standard_normal(out.shape), axis=0)
        out += band / band.std() * 0.05 * 10 ** (db / 20)
    return out.astype("float32")


def test_tone_gains_close_the_band_to_mid_gap_between_loop_and_guide() -> None:
    guide = banded(2.0, 0.0, -1.0, seed=1)
    loop = banded(0.0, 0.0, 0.0, seed=2)
    low, high = auto_match.tone(guide, loop)
    assert low == pytest.approx(2.0, abs=0.2) and high == pytest.approx(-1.0, abs=0.2)


def test_tone_gains_are_clamped_to_3_db() -> None:
    guide = banded(9.0, 0.0, -9.0, seed=1)
    loop = banded(0.0, 0.0, 0.0, seed=2)
    assert auto_match.tone(guide, loop) == (3.0, -3.0)


def test_the_gap_is_between_ratios_so_overall_level_does_not_matter() -> None:
    guide = banded(1.0, 0.0, 0.0, seed=1)
    loud_loop = banded(10.0, 10.0, 10.0, seed=2)
    low, high = auto_match.tone(guide, loud_loop)
    assert low == pytest.approx(1.0, abs=0.2) and high == pytest.approx(0.0, abs=0.2)


def test_tone_is_neutral_when_a_signal_has_no_mid_band() -> None:
    assert auto_match.tone(banded(0, 0, 0, seed=1), np.zeros((SR, 2), dtype="float32")) == (
        0.0,
        0.0,
    )


# --- step 5: loudness -------------------------------------------------------------------------

from dubwren_engine import hybrid_bus  # noqa: E402
from dubwren_engine.loudness import integrated_lufs  # noqa: E402


def through_bus(
    loop: np.ndarray, freq_hz: float | None, low: float, high: float, gain: float
) -> np.ndarray:
    """The key track as the Hybrid Bus renders it (engine twin), with the D delay trimmed."""
    bus = {
        "enabled": True,
        "inserts": {
            "loop": {
                "bandwidth": {"enabled": True, "freqHz": freq_hz, "slope": 24},
                "tone": {"enabled": True, "lowGainDb": low, "highGainDb": high},
                "autoGainDb": gain,
            }
        },
    }
    return hybrid_bus.member(loop, bus, "loop")[hybrid_bus.LATENCY_D :]


LOUDNESS_FIXTURES = {
    "quiet loop": (banded(0, 0, 0, seed=1), 0.25 * banded(0, 0, 0, seed=2)),
    "loud tilted loop": (banded(0, 0, 0, seed=3), 3.0 * banded(-6, 0, 2, seed=4)),
    "walled loop": (banded(1, 0, -3, seed=5), brickwall(0.5 * banded(0, 0, 3, seed=6), 10_000)),
}


@pytest.mark.parametrize("name", LOUDNESS_FIXTURES)
def test_after_the_match_the_key_track_is_as_loud_as_the_guide(name: str) -> None:
    guide, loop = LOUDNESS_FIXTURES[name]
    freq = auto_match.bandwidth(loop) if name == "walled loop" else None
    low, high = auto_match.tone(guide, loop)
    gain = auto_match.auto_gain_db(guide, loop, freq, low, high)
    assert gain is not None
    matched = integrated_lufs(through_bus(loop, freq, low, high, gain), SR)
    assert matched == pytest.approx(integrated_lufs(guide, SR), abs=0.5)


def test_the_gain_is_clamped_to_12_db() -> None:
    guide, loop = banded(0, 0, 0, seed=1), 0.01 * banded(0, 0, 0, seed=2)
    assert auto_match.auto_gain_db(guide, loop, None, 0.0, 0.0) == 12.0


def test_no_gain_is_reported_for_a_signal_with_no_measurable_loudness() -> None:
    assert (
        auto_match.auto_gain_db(
            banded(0, 0, 0, seed=1), np.zeros((SR * 2, 2), dtype="float32"), None, 0.0, 0.0
        )
        is None
    )


# --- step 2: swing ----------------------------------------------------------------------------

BPM = 90.0
BEAT = 60 / BPM


def groove(
    bars: int,
    swing_pct: float,
    grid: str = "8th",
    first_beat: float = 0.0,
    seed: int = 0,
    total_sec: float | None = None,
) -> np.ndarray:
    """A kick on every beat and hats on the off-beats of `grid`, the off-beats `swing_pct` of the
    way through their beat (8th) or half-beat (16th) pair. `first_beat` is where beat 0 falls."""
    rng = np.random.default_rng(seed)
    t = np.arange(int(0.1 * SR)) / SR
    kick = np.sin(2 * np.pi * 55 * t) * np.exp(-t * 1000 / 70)
    hat = rng.standard_normal(len(t)) * np.exp(-t * 1000 / 8) * 0.5
    beats = np.arange(bars * 4)
    positions = [(beats, kick)]  # beats at which each sound plays
    if grid == "8th":
        positions.append((beats + swing_pct / 100, hat))
    else:
        positions += [
            (beats + 0.5, hat),
            (beats + 0.5 * swing_pct / 100, hat),
            (beats + 0.5 + 0.5 * swing_pct / 100, hat),
        ]
    total = total_sec if total_sec is not None else first_beat + bars * 4 * BEAT + 0.5
    out = np.zeros(int(total * SR) + SR)
    for at, sound in positions:
        for b in at:
            i = int(round((first_beat + b * BEAT) * SR))
            out[i : i + len(sound)] += sound[: len(out) - i]
    out = out[: int(total * SR)].astype("float32")
    return np.stack([out, out], axis=1)


def match_swing(guide: np.ndarray, loop: np.ndarray, first_beat: float = 0.0) -> dict:
    return auto_match.swing(guide, loop, BPM, first_beat)


def test_straight_against_straight_is_straight_and_unremarkable() -> None:
    found = match_swing(groove(8, 50), groove(8, 50, seed=1))
    assert found["grid"] == "8th" and found["warnings"] == []
    assert found["guidePct"] == pytest.approx(50, abs=2) and found["loopPct"] == pytest.approx(
        50, abs=2
    )


def test_straight_against_60_percent_swing_warns() -> None:
    found = match_swing(groove(8, 50), groove(8, 60, seed=1))
    assert found["warnings"] == ["swing-mismatch"]
    assert found["guidePct"] == pytest.approx(50, abs=2) and found["loopPct"] == pytest.approx(
        60, abs=2
    )


def test_a_gap_of_4_points_or_less_is_not_a_mismatch() -> None:
    assert match_swing(groove(8, 50), groove(8, 53, seed=1))["warnings"] == []


def test_triplet_swing_reads_as_66_7() -> None:
    assert match_swing(groove(8, 66.7), groove(8, 66.7, seed=1))["guidePct"] == pytest.approx(
        66.7, abs=2
    )


def test_the_16th_grid_wins_when_the_swing_is_in_the_16ths() -> None:
    found = match_swing(groove(8, 58, "16th"), groove(8, 50, "16th", seed=1))
    assert found["grid"] == "16th"
    assert found["guidePct"] == pytest.approx(58, abs=2) and found["loopPct"] == pytest.approx(
        50, abs=2
    )
    assert found["warnings"] == ["swing-mismatch"]


def test_beat_positions_follow_the_first_beat_marker() -> None:
    first = 0.3
    found = match_swing(
        groove(8, 60, first_beat=first), groove(8, 60, first_beat=first, seed=1), first
    )
    assert found["guidePct"] == pytest.approx(60, abs=2) and found["warnings"] == []


def test_fewer_than_16_off_beat_onsets_is_not_enough_data() -> None:
    found = match_swing(groove(2, 50), groove(8, 50, seed=1))  # 8 off-beats in the guide
    assert found["warnings"] == ["not-enough-onsets"]
    assert found["guidePct"] is None and found["loopPct"] == pytest.approx(50, abs=2)


def test_no_onsets_at_all_is_not_enough_data() -> None:
    found = match_swing(
        np.zeros((SR * 10, 2), dtype="float32"), np.zeros((SR * 10, 2), dtype="float32")
    )
    assert found == {
        "grid": None,
        "guidePct": None,
        "loopPct": None,
        "warnings": ["not-enough-onsets"],
    }


# --- steps 2-5 together -----------------------------------------------------------------------

BAR = 4 * BEAT


def one_bar(swing_pct: float, seed: int) -> np.ndarray:
    return groove(1, swing_pct, seed=seed)[: round(BAR * SR)]


INSERT = "/hybridBus/inserts/loop"


def analyze(
    source: np.ndarray, guide: np.ndarray, loop: np.ndarray, offset_sec: float
) -> dict[str, Any]:
    """Steps 2-5 as `hybrid.autoMatch` runs them (`hybrid_auto_match._analysis`, the bandwidth
    measured on `source` as its caller does): the swing, the warnings and the values it writes."""
    ctx = {
        "doc": {"bpm": {"value": BPM, "firstBeatSec": 0.0}, "hybridBus": {"inserts": {}}},
        "key": {"id": "loop"},
    }
    patch = hybrid_auto_match._Patch(set())
    audio = {"guide": guide, "loop": loop}
    with ThreadPoolExecutor(max_workers=2) as pool:
        swing, warnings, _ = hybrid_auto_match._analysis(
            ctx, audio, offset_sec, auto_match.bandwidth(source), patch, pool
        )
    values = patch.values
    return {
        "swing": swing,
        "warnings": warnings,
        "bandwidthHz": values[f"{INSERT}/bandwidth/freqHz"],
        "lowGainDb": values[f"{INSERT}/tone/lowGainDb"],
        "highGainDb": values[f"{INSERT}/tone/highGainDb"],
        "autoGainDb": values[f"{INSERT}/autoGainDb"],
    }


def run(
    offset_sec: float = 2 * BAR, loop_swing: float = 60, source: np.ndarray | None = None
) -> dict[str, Any]:
    guide = 0.5 * groove(8, 60)
    loop = 0.2 * one_bar(loop_swing, seed=1)
    return analyze(guide if source is None else source, guide, loop, offset_sec)


def test_the_loop_is_analyzed_where_it_plays_from_its_offset() -> None:
    found = run()
    assert found["swing"]["loopPct"] == pytest.approx(60, abs=2)
    assert found["warnings"] == []


def test_the_steps_run_in_order_and_the_key_track_ends_up_as_loud_as_the_guide() -> None:
    guide = 0.5 * groove(8, 60)
    loop = 0.2 * one_bar(60, seed=1)
    found = analyze(brickwall(noise(8), 16_000), guide, loop, 0.0)
    assert found["bandwidthHz"] == pytest.approx(16_000, abs=250)
    placed = np.tile(loop, (len(guide) // len(loop) + 1, 1))[: len(guide)]
    matched = through_bus(
        placed, found["bandwidthHz"], found["lowGainDb"], found["highGainDb"], found["autoGainDb"]
    )
    assert integrated_lufs(matched, SR) == pytest.approx(integrated_lufs(guide, SR), abs=0.5)


def test_same_inputs_give_bit_identical_outputs() -> None:
    assert run() == run()


def test_a_loop_that_starts_after_the_guide_ends_has_no_overlap() -> None:
    found = run(offset_sec=60)
    assert "no-overlap" in found["warnings"]
    assert (found["lowGainDb"], found["highGainDb"], found["autoGainDb"]) == (0.0, 0.0, 0.0)


def test_silent_audio_leaves_the_gain_at_zero_with_a_warning() -> None:
    silent = np.zeros((SR * 10, 2), dtype="float32")
    found = analyze(silent, silent, silent[:SR], 0.0)
    assert found["autoGainDb"] == 0.0 and "loudness-unavailable" in found["warnings"]
    assert found["bandwidthHz"] is None
