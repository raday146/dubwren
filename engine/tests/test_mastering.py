"""The colour modules of the mastering chain (SPEC §4.7.1 steps 1-5, §4.7.2), each against a numpy
reference written from the SPEC."""

import copy
import math
from collections.abc import Callable
from typing import Any

import numpy as np
import pytest
from scipy.signal import butter, freqz, lfilter, resample_poly, sosfiltfilt, sosfreqz

from dubwren_engine import mastering
from dubwren_engine.master_presets import MASTER_PRESETS

SR = 44_100


def settings(preset: str = "vintage", **over: dict[str, Any]) -> dict[str, Any]:
    """A sound with some values changed: `settings("warm", stereo={"asymDb": 0})`."""
    out = copy.deepcopy(MASTER_PRESETS[preset][0]["settings"])
    for module, values in over.items():
        if isinstance(values, dict):
            out[module].update(values)
        else:
            out[module] = values
    return out


OFF = settings(
    saturation={"enabled": False},
    wowFlutter={"enabled": False},
    stereo={"enabled": False},
    gainDrift={"enabled": False},
)


def only(**over: dict[str, Any]) -> dict[str, Any]:
    """Every module off but the ones named."""
    out = copy.deepcopy(OFF)
    for module, values in over.items():
        out[module].update({"enabled": True, **values})
    return out


def music(sec: float = 4.0) -> np.ndarray:
    """Something with a low end, a stereo image and transients, at a normal level."""
    n = round(sec * SR)
    t = np.arange(n) / SR
    rng = np.random.default_rng(5)
    beat = np.exp(-(t % 0.5) * 12) * np.sin(2 * np.pi * 55 * t)
    chord = sum(np.sin(2 * np.pi * f * t) for f in (220, 277, 330)) / 6
    # Up to 16 kHz: above it the oversampling filters differ from any reference's.
    air = sosfiltfilt(butter(8, 16_000, fs=SR, output="sos"), rng.normal(0, 0.01, n))
    side = 0.08 * np.sin(2 * np.pi * 660 * t) + air
    mid = 0.4 * beat + 0.3 * chord
    return np.stack([mid + side, mid - side], axis=1).astype("float32")


def run(x: np.ndarray, chain: dict[str, Any], block: int = 1 << 30) -> np.ndarray:
    blocks = (x[i : i + block] for i in range(0, len(x), block))
    return np.concatenate(list(mastering.Colour(chain).run(blocks)))


def tone(freq: float, sec: float = 4.0, level: float = 0.25) -> np.ndarray:
    x = level * np.sin(2 * np.pi * freq * np.arange(round(sec * SR)) / SR)
    return np.stack([x, x], axis=1).astype("float32")


def close(actual: np.ndarray, expected: np.ndarray, tol: float = 1e-6) -> None:
    assert actual.shape == expected.shape
    np.testing.assert_allclose(actual, expected, atol=tol, rtol=0)


# --- The chain --------------------------------------------------------------------------------


def test_every_module_off_is_an_exact_bypass() -> None:
    x = music()
    assert np.array_equal(run(x, OFF), x)
    assert mastering.Colour(OFF).latency == 0


@pytest.mark.parametrize(
    "neutral",
    [
        only(saturation={"mixPct": 0}),
        only(wowFlutter={"wowCents": 0, "flutterCents": 0}),
        only(stereo={"asymDb": 0, "asymDelaySamples": 0, "widthPct": 100}),
        only(gainDrift={"depthDb": 0}),
    ],
)
def test_a_module_at_zero_changes_nothing_and_does_not_move_the_song(neutral: Any) -> None:
    x = music()
    close(run(x, neutral), x, 1e-7)


@pytest.mark.parametrize("preset", ["safe", "warm", "vintage"])
@pytest.mark.parametrize("block", [1, 777, 44_100])
def test_the_block_size_does_not_change_the_output(preset: str, block: int) -> None:
    console = {"consoleTolerance": {"enabled": True, "amountPct": 100, "seed": 3}}
    chain = settings(preset, stereo=console)
    x = music(0.05 if block == 1 else 3)
    assert np.array_equal(run(x, chain, block), run(x, chain))


@pytest.mark.parametrize("preset", ["safe", "warm", "vintage"])
def test_the_same_settings_give_the_same_bits(preset: str) -> None:
    x = music()
    assert np.array_equal(run(x, settings(preset)), run(x, settings(preset)))


@pytest.mark.parametrize("preset", ["safe", "warm", "vintage"])
def test_the_sounds_keep_mono_compatibility(preset: str) -> None:
    y = run(music(8), settings(preset))
    assert np.corrcoef(y.T)[0, 1] > 0.3


def test_the_input_trim_is_a_gain() -> None:
    x = music()
    close(run(x, {**OFF, "inputTrimDb": -6}), x * 10 ** (-6 / 20))


# --- Saturation -------------------------------------------------------------------------------


def reference_saturation(x: np.ndarray, shape: Callable[[np.ndarray], np.ndarray]) -> np.ndarray:
    """The curve at 4x, with scipy's own (long) resampling filters, and then the DC blocker."""
    window = ("kaiser", 12.0)
    up = resample_poly(x.astype("float64"), 4, 1, axis=0, window=window)
    wet = resample_poly(shape(up), 1, 4, axis=0, window=window)
    return lfilter(*butter(1, 5, "highpass", fs=SR), wet, axis=0)


@pytest.mark.parametrize("drive", [1.5, 5, 9])
def test_tape_is_the_tanh_curve_mixed_with_the_dry_signal(drive: float) -> None:
    x = music()
    k = 10 ** (drive / 20)
    wet = reference_saturation(x, lambda v: np.tanh(k * v) / np.tanh(k))

    y = run(x, only(saturation={"type": "tape", "driveDb": drive, "mixPct": 40, "toneDb": 0}))

    close(y[2000:-2000], (0.6 * x + 0.4 * wet)[2000:-2000], 2e-4)


def test_tube_is_the_biased_curve_and_adds_even_harmonics() -> None:
    x = music()
    k, b = 10 ** (3 / 20), mastering.TUBE_BIAS

    def shape(v: np.ndarray) -> np.ndarray:
        return (np.tanh(k * (v + b)) - np.tanh(k * b)) / (np.tanh(k * (1 + b)) - np.tanh(k * b))

    y = run(x, only(saturation={"type": "tube", "driveDb": 3, "mixPct": 100}))
    close(y[2000:-2000], reference_saturation(x, shape)[2000:-2000], 2e-4)

    def harmonic(kind: str, n: int) -> float:
        out = run(tone(1000), only(saturation={"type": kind, "driveDb": 3, "mixPct": 100}))
        spectrum = np.abs(np.fft.rfft(out[SR : 2 * SR, 0] * np.hanning(SR)))
        return 20 * math.log10(spectrum[1000 * n] / spectrum[1000])

    assert harmonic("tube", 2) > -45
    assert harmonic("tape", 2) < -100
    assert harmonic("tape", 3) > -60


def level_db(y: np.ndarray) -> float:
    """The average of the samples (their DC offset) of the worse channel, in dBFS."""
    return 20 * math.log10(np.abs(y.astype("float64").mean(axis=0)).max() + 1e-12)


@pytest.mark.parametrize("preset", ["safe", "warm", "vintage"])
def test_a_sound_adds_no_dc_offset(preset: str) -> None:
    x = music(30).astype("float64")
    x = (x - x.mean(axis=0)).astype("float32")  # what is left was added by the sound
    assert level_db(run(x, settings(preset))) < -80


def test_the_dc_blocker_leaves_the_bass_alone() -> None:
    # A wet signal only, at a level where the curve is a gain.
    chain = only(saturation={"type": "tube", "driveDb": 0, "mixPct": 100, "autoGain": False})
    levels = [np.std(run(tone(f, 4, 0.001), chain)[SR:-SR]) for f in (20, 40, 1000)]
    assert 20 * math.log10(levels[0] / levels[2]) == pytest.approx(0, abs=0.3)
    assert 20 * math.log10(levels[1] / levels[2]) == pytest.approx(0, abs=0.1)


def test_the_tape_tone_is_a_high_shelf_and_the_tube_has_none() -> None:
    quiet = {"driveDb": 0, "mixPct": 100, "toneDb": -3}
    # At this level tanh is a gain, so what is left is the shelf.
    levels = {}
    for kind in ("tape", "tube"):
        for freq in (100, 20_000):
            out = run(tone(freq, 1, 0.001), only(saturation={**quiet, "type": kind}))
            levels[kind, freq] = 20 * math.log10(np.std(out[5000:-5000]))
    assert levels["tape", 20_000] - levels["tape", 100] == pytest.approx(-3, abs=0.4)
    assert levels["tube", 20_000] - levels["tube", 100] == pytest.approx(0, abs=0.2)


def test_auto_gain_brings_the_level_back_to_the_inputs() -> None:
    x = music()
    for chain, expected in [
        (only(saturation={"driveDb": 9, "mixPct": 100}), True),
        (only(saturation={"driveDb": 9, "mixPct": 100, "autoGain": False}), False),
        (OFF, False),
    ]:
        colour = mastering.Colour(chain)
        y = np.concatenate(list(colour.run([x])))
        change = 20 * math.log10(np.std(y) / np.std(x))
        if expected:
            assert abs(change) > 0.5
            assert colour.auto_gain_db() == pytest.approx(-change, abs=0.01)
        else:
            assert colour.auto_gain_db() == 0


def test_auto_gain_of_silence_is_no_gain() -> None:
    colour = mastering.Colour(settings("warm"))
    y = np.concatenate(list(colour.run([np.zeros((SR, 2), dtype="float32")])))
    assert not y.any() and colour.auto_gain_db() == 0


# --- Wow and flutter ---------------------------------------------------------------------------


def cents(y: np.ndarray, freq: float) -> np.ndarray:
    """The pitch of a tone over time, in cents off `freq`."""
    analytic = y * np.exp(-2j * np.pi * freq * np.arange(len(y)) / SR)
    size = 512
    smooth = np.convolve(analytic, np.hanning(size) / (size / 2), "valid")
    drift = np.diff(np.unwrap(np.angle(smooth))) * SR / (2 * np.pi)
    return 1200 * np.log2(1 + drift / freq)


@pytest.mark.parametrize(
    ("over", "peak"),
    [
        ({"wowCents": 5, "wowHz": 0.5, "flutterCents": 0}, 5),
        ({"wowCents": 8, "wowHz": 1.0, "flutterCents": 0}, 8),
        ({"wowCents": 0, "flutterCents": 3, "flutterHz": 6}, 3),
        ({"wowCents": 2, "flutterCents": 0.5, "wowHz": 0.5, "flutterHz": 6}, 2.5),
    ],
)
def test_wow_and_flutter_reach_their_cents(over: dict[str, float], peak: float) -> None:
    y = run(tone(3000, 8), only(wowFlutter={"drift": 0, **over}))
    found = cents(y[:, 0].astype("float64"), 3000)[2000:-2000]
    assert found.max() == pytest.approx(peak, rel=0.04)
    assert found.min() == pytest.approx(-peak, rel=0.04)
    assert np.array_equal(y[:, 0], y[:, 1]), "both channels get the same modulation"


@pytest.mark.parametrize("hz", [997, 5000, 10000])
def test_the_modulated_delay_is_the_formula_of_the_spec(hz: int) -> None:
    # A tone read at `t - late(t)` is that tone at that time: no roughness from the reading.
    wow, flutter = 5.0, 1.5
    chain = only(
        wowFlutter={
            "wowCents": wow,
            "wowHz": 0.4,
            "flutterCents": flutter,
            "flutterHz": 7,
            "drift": 0,
        }
    )
    t = np.arange(4 * SR) / SR
    x = np.repeat(0.5 * np.sin(2 * np.pi * hz * t)[:, None], 2, 1).astype("float32")

    y = run(x, chain)

    # The kernel's phase starts its latency before the song does.
    phase = t + mastering.Colour(chain).latency / SR
    late = sum(
        (2 ** (c / 1200) - 1) / (2 * np.pi * f) * np.sin(2 * np.pi * f * phase)
        for c, f in ((wow, 0.4), (flutter, 7.0))
    )
    expected = 0.5 * np.sin(2 * np.pi * hz * (t - late))
    inside = slice(1000, -1000)
    error = y[inside, 0] - expected[inside]
    assert 10 * np.log10(np.mean(error**2) / np.mean(expected[inside] ** 2)) < -65


def test_wow_leaves_the_song_where_it_is_on_the_timeline() -> None:
    clicks = np.zeros((20 * SR, 2), dtype="float32")
    at = np.arange(1, 40) * SR // 2
    clicks[at] = 1
    y = run(clicks, settings("vintage"))
    found = np.array([a - 300 + np.argmax(np.abs(y[a - 300 : a + 300, 0])) for a in at])
    moved = (found - at) / SR * 1000
    # 5 cents at 0.4 Hz swings the song by 1.15 ms; it does not shift it.
    assert np.abs(moved).max() < 1.4
    assert abs(moved.mean()) < 0.3


def test_drift_makes_the_rate_wander() -> None:
    steady = only(wowFlutter={"wowCents": 5, "wowHz": 0.5, "flutterCents": 0, "drift": 0})
    wandering = only(wowFlutter={"wowCents": 5, "wowHz": 0.5, "flutterCents": 0, "drift": 1})
    x = tone(3000, 20)

    def crossings(chain: dict[str, Any]) -> np.ndarray:
        pitch = cents(run(x, chain)[:, 0].astype("float64"), 3000)[2000:-2000]
        zero = np.flatnonzero((pitch[2000:-2001] < 0) & (pitch[2001:-2000] >= 0)) + 2000
        rising = zero[pitch[zero + 2000] > pitch[zero - 2000]]  # not a jitter on the way down
        return np.diff(rising[np.diff(rising, prepend=-SR) > SR // 4]) / SR

    assert crossings(steady) == pytest.approx(2.0, abs=0.02)
    periods = crossings(wandering)
    assert periods.std() > 0.02
    assert (periods > 2.0 / 1.21).all() and (periods < 2.0 / 0.79).all()


# --- Stereo character --------------------------------------------------------------------------


def test_the_channels_differ_by_the_gain_and_the_delay() -> None:
    x = music()
    y = run(x, only(stereo={"asymDb": 0.3, "asymDelaySamples": 2, "widthPct": 100}))
    half = 10 ** (0.15 / 20)
    close(y[:, 0], x[:, 0] * half)
    close(y[2:, 1], x[:-2, 1] / half)
    assert not y[:2, 1].any()


@pytest.mark.parametrize("width", [80, 105, 120])
def test_the_width_scales_the_side_and_not_the_mid(width: float) -> None:
    x = music().astype("float64")
    y = run(
        x.astype("float32"), only(stereo={"asymDb": 0, "asymDelaySamples": 0, "widthPct": width})
    )
    close(y[:, 0] + y[:, 1], x[:, 0] + x[:, 1], 1e-6)
    close(y[:, 0] - y[:, 1], (x[:, 0] - x[:, 1]) * width / 100, 1e-6)


def console(amount: float, seed: int = 7) -> dict[str, Any]:
    tolerance = {"enabled": True, "amountPct": amount, "seed": seed}
    flat = {"asymDb": 0, "asymDelaySamples": 0, "widthPct": 100}
    return only(stereo={**flat, "consoleTolerance": tolerance})


def response(chain: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Frequencies, and the left and right channel's responses, measured with an impulse."""
    x = np.zeros((1 << 16, 2), dtype="float32")
    x[0] = 1
    y = run(x, chain).astype("float64")
    return np.fft.rfftfreq(len(x), 1 / SR), np.fft.rfft(y[:, 0]), np.fft.rfft(y[:, 1])


@pytest.mark.parametrize("preset", ["safe", "warm", "vintage"])
def test_the_stereo_character_of_a_sound_keeps_the_mono_sum(preset: str) -> None:
    """Within 0.5 dB of bypass: a delay between the channels would dull the treble in mono."""
    freqs, left, right = response(only(stereo=settings(preset)["stereo"]))
    band = (freqs >= 20) & (freqs <= 16_000)
    mono = 20 * np.log10(np.abs(left + right)[band] / 2)
    assert np.abs(mono).max() < 0.5


@pytest.mark.parametrize("seed", range(20))
def test_console_tolerance_keeps_the_mono_sum_within_a_tenth_of_a_db(seed: int) -> None:
    freqs, left, right = response(console(100, seed))
    band = (freqs >= 20) & (freqs <= 16_000)
    mono = 20 * np.log10(np.abs(left + right)[band] / 2)
    assert np.abs(mono).max() < 0.1


def test_console_tolerance_is_the_filters_of_the_spec() -> None:
    freqs, left, right = response(console(100))
    tolerance = mastering.console_tolerance(7, 100)
    assert len(tolerance.bells_db) == 3 and all(abs(d) <= 0.25 for d in tolerance.bells_db)
    assert abs(tolerance.corner_shift) == pytest.approx(0.08)
    for found, sign in ((left, 1), (right, -1)):
        expected = np.ones(len(freqs), dtype=complex)
        for hz, d in zip((100, 1000, 8000), tolerance.bells_db, strict=True):
            a, w = 10 ** (sign * d / 40), 2 * np.pi * hz / SR
            alpha = np.sin(w) / 1.4
            top = [1 + alpha * a, -2 * np.cos(w), 1 - alpha * a]
            bottom = [1 + alpha / a, -2 * np.cos(w), 1 - alpha / a]
            expected *= freqz(top, bottom, freqs, fs=SR)[1]
        corner = np.pi * 18_000 * (1 + sign * tolerance.corner_shift / 2) / SR
        c = (corner - 1) / (corner + 1)
        expected *= sosfreqz([[c, 1, 0, 1, c, 0]], freqs, fs=SR)[1]
        assert np.abs(found - expected).max() < 1e-5
    phase = np.degrees(np.angle(left / right))
    assert abs(np.interp(1000, freqs, phase)) < 1.5
    assert 2 < abs(np.interp(10_000, freqs, phase)) < 7


def test_a_console_is_its_seed_and_no_amount_is_no_console() -> None:
    x = music()
    assert np.array_equal(run(x, console(30, 1)), run(x, console(30, 1)))
    assert not np.array_equal(run(x, console(30, 1)), run(x, console(30, 2)))
    close(run(x, console(0))[:, 0], run(x, console(0, 9))[:, 0], 0)


def test_the_random_numbers_are_mulberry32() -> None:
    """The preview draws the same ones in JavaScript, where the generator is five lines."""
    draw = mastering.mulberry32(1)
    assert [round(next(draw), 9) for _ in range(3)] == [0.627073941, 0.002735721, 0.527447040]


# --- Gain drift --------------------------------------------------------------------------------


def reference_noise(frames: int, cutoff: float, seed: int) -> np.ndarray:
    """SplitMix64 through a one-pole low-pass, three standard deviations scaled to 1."""
    with np.errstate(over="ignore"):
        z = np.uint64(seed) + np.arange(1, frames + 1, dtype="uint64") * np.uint64(
            0x9E3779B97F4A7C15
        )
        z = (z ^ (z >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
        z = (z ^ (z >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
        z ^= z >> np.uint64(31)
    white = 2 * ((z >> np.uint64(11)).astype("float64") / 2**53) - 1
    pole = math.exp(-2 * math.pi * cutoff / SR)
    slow = lfilter([1 - pole], [1, -pole], white)
    return np.clip(slow / (3 * math.sqrt((1 - pole) / (1 + pole) / 3)), -1, 1)


def test_gain_drift_is_slow_noise_within_its_depth() -> None:
    ones = np.full((60 * SR, 2), 0.5, dtype="float32")
    y = run(ones, only(gainDrift={"depthDb": 0.3, "periodSec": 6}))

    noise = reference_noise(len(ones), 1 / 6, mastering.GAIN_DRIFT_SEED)
    close(y[:, 0], 0.5 * 10 ** (0.3 * noise / 20))
    assert np.array_equal(y[:, 0], y[:, 1])
    moved = 20 * np.log10(y[:, 0] / 0.5)
    assert 0.1 < np.abs(moved).max() <= 0.3 + 1e-5
    # In a hundredth of a second it hardly moves.
    assert np.abs(moved[SR // 100 :] - moved[: -SR // 100]).max() < 0.1
