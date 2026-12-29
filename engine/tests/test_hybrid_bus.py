"""The Hybrid Bus core in `render.mix` (SPEC §4.8.13, ADR-0020): member routing, `bandwidth`,
`tone`, `autoGain` + `balance`, `sat`, and the latency D. Each module against an independent numpy
reference; synthetic audio only."""

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from mix_project import SR, biquad, bypassed, document, noise, render, track, write
from scipy import signal

import dubwren_engine

ROOT = Path(__file__).parents[2]
FIR_FILE = ROOT / "contracts/dsp/os4x_fir.json"
FIR = json.loads(FIR_FILE.read_text())
H1, H2 = (np.array(s["taps"]) for s in FIR["stages"])
D = FIR["delayBaseSamples"]
DB_120 = 1e-6


def bus(members: list[str], inserts: dict[str, Any] | None = None, **over: Any) -> dict[str, Any]:
    """A bus as §4.8.13 types it, with every module at rest."""
    return {
        "enabled": True,
        "members": members,
        "keyTrackId": None,
        "duckTargetIds": [],
        "inserts": inserts or {},
        "duck": {"enabled": False, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                 "lookaheadMs": 5},
        "room": {"enabled": False, "irId": "small-room-a", "sends": {}, "returnDb": 0},
        "glue": {"enabled": False, "thresholdDb": -18, "ratio": 2, "kneeDb": 6, "attackMs": 20,
                 "releaseMs": 200, "makeupDb": 0, "mixPct": 100},
        "touched": [],
        "autoMatch": None,
        **over,
    }  # fmt: skip


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "stems/a.wav", noise(1))
    write(tmp_path, "stems/b.wav", noise(2))
    return tmp_path


def tracks() -> list[dict[str, Any]]:
    return [track("a", "stems/a.wav"), track("b", "stems/b.wav")]


def mix(project: Path, hybrid: dict[str, Any] | None, **params: Any) -> np.ndarray:
    return render(project, {**document(tracks()), "hybridBus": hybrid}, **params)


def strip(seed: int) -> np.ndarray:
    """What a track at its defaults sends on: the 10 Hz high-pass is still in the chain (§4.4.2)."""
    return bypassed(noise(seed))


def close(actual: np.ndarray, expected: np.ndarray, tol: float) -> None:
    assert actual.shape == expected.shape
    np.testing.assert_allclose(actual, expected, atol=tol, rtol=0)


def impulse_at(frame: int, amp: float = 1.0) -> np.ndarray:
    x = np.zeros((SR, 2), dtype="float32")
    x[frame] = amp
    return x


# --- The 4x oversampling FIR (contracts/dsp/os4x_fir.json) ------------------------------------


def test_the_fir_stages_are_symmetric_half_bands_and_d_is_an_integer_that_follows_from_them() -> (
    None
):
    for taps in (H1, H2):
        centre = len(taps) // 2
        assert len(taps) % 2 == 1 and np.array_equal(taps, taps[::-1])  # linear phase
        assert taps[centre] == 0.5 and not taps[centre + 2 :: 2].any()  # a half-band
        assert math.isclose(taps.sum(), 1.0, abs_tol=1e-12)
    g1, g2 = len(H1) // 2, len(H2) // 2
    # Up: g1 at 2x is 2*g1 at 4x, then g2; down: the same. In base-rate samples: 2 * (2*g1+g2) / 4.
    assert (2 * g1 + g2) % 2 == 0
    assert D == (2 * g1 + g2) // 2 == 54


def test_the_engine_ships_the_same_fir_file_as_the_contract() -> None:
    packaged = Path(dubwren_engine.__file__).parent / "os4x_fir.json"
    assert packaged.read_bytes() == FIR_FILE.read_bytes()


# --- Routing, bypass (H5) and latency (H4) ------------------------------------------------------

BYPASSED_BUSES = {
    "no bus": None,
    "bus disabled": bus(
        ["a"],
        {"a": {"autoGainDb": 6, "sat": {"enabled": True, "driveDb": 6, "mixPct": 60}}},
        enabled=False,
    ),
    "every module bypassed": bus(
        ["a"],
        {
            "a": {
                "bandwidth": {"enabled": False, "freqHz": 8000, "slope": 24},
                "tone": {"enabled": False, "lowGainDb": 3, "highGainDb": -3},
                "autoGainDb": 0,
                "balanceDb": 0,
                "sat": {"enabled": False, "driveDb": 6, "mixPct": 60},
            }
        },
    ),
    "no inserts at all": bus(["a", "b"]),
    "slots still to be filled are pass-throughs": bus(
        ["a"],
        duck={"enabled": True, "depthDb": 4, "crossoverHz": 150, "releaseMs": 120,
              "lookaheadMs": 5},
        glue={"enabled": False, "thresholdDb": -40, "ratio": 4, "kneeDb": 0, "attackMs": 5,
              "releaseMs": 50, "makeupDb": 6, "mixPct": 100},
        duckTargetIds=["a"],
    ),
}  # fmt: skip


@pytest.mark.parametrize("hybrid", BYPASSED_BUSES.values(), ids=list(BYPASSED_BUSES))
def test_a_bypassed_bus_gives_the_m2_mix_after_the_trim(
    project: Path, hybrid: dict[str, Any] | None
) -> None:
    out = mix(project, hybrid)

    assert out.shape == (SR, 2)  # the song's length, D trimmed
    assert np.abs(out - mix(project, None)).max() <= DB_120


@pytest.mark.parametrize("sat", [None, {"enabled": True, "driveDb": 1.5, "mixPct": 20}])
@pytest.mark.parametrize("is_member", [True, False])
def test_an_impulse_lands_on_the_same_sample_on_a_member_and_a_non_member(
    project: Path, sat: dict[str, Any] | None, is_member: bool
) -> None:
    frame = 12_345
    write(project, "stems/imp.wav", impulse_at(frame, 1e-3))  # small, so that sat stays linear
    hybrid = bus(["imp"] if is_member else [], {"imp": {"sat": sat}} if sat else {})
    doc = {**document([track("imp", "stems/imp.wav")]), "hybridBus": hybrid}

    out = render(project, doc)

    assert out.shape == (SR, 2)
    assert np.argmax(np.abs(out[:, 0])) == frame


def test_a_project_without_a_bus_has_no_latency(project: Path) -> None:
    write(project, "stems/imp.wav", impulse_at(100))
    out = render(project, document([track("imp", "stems/imp.wav")]))
    assert np.argmax(np.abs(out[:, 0])) == 100 and out.shape == (SR, 2)


def test_the_trim_keeps_a_range_and_the_song_length(project: Path) -> None:
    hybrid = bus(["a"], {"a": {"sat": {"enabled": True, "driveDb": 0, "mixPct": 0}}})

    part = mix(project, hybrid, range={"startSec": 0.25, "endSec": 0.75})

    assert np.abs(part - mix(project, None)[SR // 4 : 3 * SR // 4]).max() <= DB_120


def test_non_members_keep_the_m2_route(project: Path) -> None:
    hybrid = bus(["a"], {"a": {"autoGainDb": 6}})

    out = mix(project, hybrid)

    close(out, (strip(1) * 10 ** (6 / 20) + strip(2)).astype("float32"), 1e-5)


# --- bandwidth: RBJ low-pass biquads, Butterworth ---------------------------------------------


def bandwidth(freq: float | None, slope: int, enabled: bool = True) -> dict[str, Any]:
    return {"bandwidth": {"enabled": enabled, "freqHz": freq, "slope": slope}}


@pytest.mark.parametrize(("slope", "order"), [(12, 2), (24, 4)])
@pytest.mark.parametrize("freq", [8000, 16000])
def test_bandwidth_is_a_butterworth_low_pass(
    project: Path, slope: int, order: int, freq: int
) -> None:
    out = mix(project, bus(["a"], {"a": bandwidth(freq, slope)}))

    sos = signal.butter(order, freq, "lowpass", fs=SR, output="sos")
    expected = signal.sosfilt(sos, strip(1), axis=0) + strip(2)
    close(out, expected.astype("float32"), 1e-3)  # Q = 0.5412 / 1.3066 as the nodes have them


def test_bandwidth_is_exact_against_the_rbj_formulas_in_the_12_db_case(project: Path) -> None:
    out = mix(project, bus(["a"], {"a": bandwidth(10_000, 12)}))

    expected = biquad(strip(1), "lowpass", 10_000) + strip(2)
    close(out, expected.astype("float32"), 2e-5)


@pytest.mark.parametrize("insert", [bandwidth(None, 24), bandwidth(8000, 24, enabled=False)])
def test_bandwidth_off_or_without_a_frequency_passes_the_signal(
    project: Path, insert: dict[str, Any]
) -> None:
    out = mix(project, bus(["a"], {"a": insert}))

    assert np.abs(out - mix(project, None)).max() <= DB_120


# --- tone: Web Audio shelf formulas ------------------------------------------------------------


def shelf_reference(x: np.ndarray, kind: str, freq: float, gain_db: float) -> np.ndarray:
    """The Web Audio shelf as the bilinear transform (with the cookbook's pre-warp) of its analog
    prototype A(s² + (√A/Q)s + A) / (A s² + (√A/Q)s + 1), S = 1 (Q = 1/√2), not as the spec's
    digital coefficients are written."""
    a = 10 ** (gain_db / 40)
    root_q = math.sqrt(a) * math.sqrt(2)
    if kind == "low":
        b_s, a_s = [a, root_q * a, a * a], [a, root_q, 1]
    else:
        b_s, a_s = [a * a, root_q * a, a], [1, root_q, a]
    wa = 2 * SR * math.tan(math.pi * freq / SR)  # s -> s / wa
    b_s = [c / wa ** (2 - i) for i, c in enumerate(b_s)]
    a_s = [c / wa ** (2 - i) for i, c in enumerate(a_s)]
    b, a_z = signal.bilinear(b_s, a_s, fs=SR)
    return signal.lfilter(b, a_z, x, axis=0)


def tone(low: float, high: float) -> dict[str, Any]:
    return {"tone": {"enabled": True, "lowGainDb": low, "highGainDb": high}}


@pytest.mark.parametrize(("low", "high"), [(3, 0), (-3, 0), (0, 3), (0, -3), (2.5, -1.5)])
def test_tone_is_a_low_shelf_at_150_hz_and_a_high_shelf_at_5_khz(
    project: Path, low: float, high: float
) -> None:
    out = mix(project, bus(["a"], {"a": tone(low, high)}))

    shaped = shelf_reference(shelf_reference(strip(1), "low", 150, low), "high", 5000, high)
    close(out, (shaped + strip(2)).astype("float32"), 1e-4)


def test_tone_shelves_reach_their_gain_at_the_ends_and_half_of_it_at_the_corner(
    project: Path,
) -> None:
    """Independent of any coefficient: a sine at DC-ish, at the corner and near Nyquist."""

    def gain_db(freq: float, low: float, high: float) -> float:
        t = np.arange(SR) / SR
        sine = np.stack([np.sin(2 * np.pi * freq * t)] * 2, axis=1).astype("float32") * 0.1
        write(project, "stems/sine.wav", sine)
        doc = {
            **document([track("s", "stems/sine.wav")]),
            "hybridBus": bus(["s"], {"s": tone(low, high)}),
        }
        out = render(project, doc)[SR // 2 :, 0]
        return 20 * math.log10(np.abs(out).max() / 0.1)

    assert gain_db(40, 3, 0) == pytest.approx(3, abs=0.8)
    assert gain_db(150, 3, 0) == pytest.approx(1.5, abs=0.1)
    assert gain_db(1000, 3, -3) == pytest.approx(0, abs=0.3)
    assert gain_db(5000, 0, -3) == pytest.approx(-1.5, abs=0.1)
    assert gain_db(20_000, 0, -3) == pytest.approx(-3, abs=0.4)


# --- autoGain + balance: static gain ------------------------------------------------------------


@pytest.mark.parametrize(
    ("insert", "db"),
    [
        ({"autoGainDb": -12}, -12),
        ({"balanceDb": 6}, 6),
        ({"autoGainDb": 3.5, "balanceDb": -2}, 1.5),
    ],
)
def test_auto_gain_and_balance_are_one_static_gain(
    project: Path, insert: dict[str, float], db: float
) -> None:
    out = mix(project, bus(["a"], {"a": insert}))

    close(out, (strip(1) * 10 ** (db / 20) + strip(2)).astype("float32"), 1e-5)


def test_the_inserts_run_in_the_order_of_the_signal_flow(project: Path) -> None:
    """bandwidth, tone, gain, sat; a static gain before the tanh changes the sat's output."""
    insert = {
        **bandwidth(12_000, 24),
        **tone(2, -2),
        "autoGainDb": 6,
        "sat": {"enabled": True, "driveDb": 6, "mixPct": 60},
    }

    out = mix(project, bus(["a"], {"a": insert}))

    sos = signal.butter(4, 12_000, "lowpass", fs=SR, output="sos")
    x = signal.sosfilt(sos, strip(1), axis=0)
    x = shelf_reference(shelf_reference(x, "low", 150, 2), "high", 5000, -2) * 10 ** (6 / 20)
    close(out, (sat_reference(x, 6, 60) + strip(2)).astype("float32"), 5e-3)


# --- sat: tanh, 4x oversampled with the linear-phase FIR, dry delayed by D ----------------------


def sat_reference(x: np.ndarray, drive_db: float, mix_pct: float) -> np.ndarray:
    """`x` after sat, in the timeline of `x` (the D delay and its trim cancel). Zero-stuffing and
    plain convolution, not the polyphase code under test."""
    n = len(x)
    up1 = np.zeros((2 * n, 2))
    up1[::2] = x
    up1 = np.stack([np.convolve(up1[:, c], 2 * H1) for c in range(2)], axis=1)
    up2 = np.zeros((2 * len(up1), 2))
    up2[::2] = up1
    up2 = np.stack([np.convolve(up2[:, c], 2 * H2) for c in range(2)], axis=1)
    k = 10 ** (drive_db / 20)
    wet = np.tanh(k * up2) / k
    down = np.stack([np.convolve(wet[:, c], H2)[::2] for c in range(2)], axis=1)
    down = np.stack([np.convolve(down[:, c], H1)[::2] for c in range(2)], axis=1)
    wet = down[D : D + n]
    mix_ = mix_pct / 100
    return (1 - mix_) * x + mix_ * wet


@pytest.mark.parametrize(("drive", "mix_pct"), [(6, 60), (1.5, 20), (0, 60), (3, 0)])
def test_sat_is_tanh_between_the_oversampling_filters(
    project: Path, drive: float, mix_pct: float
) -> None:
    sat = {"enabled": True, "driveDb": drive, "mixPct": mix_pct}

    out = mix(project, bus(["a"], {"a": {"sat": sat}}))

    expected = sat_reference(strip(1), drive, mix_pct) + strip(2)
    close(out, expected.astype("float32"), 2e-5)


def test_sat_on_a_sine_does_not_fold_its_harmonics_back(project: Path) -> None:
    t = np.arange(SR) / SR
    tone_ = np.sin(2 * np.pi * 9000 * t) * 0.5  # its 3rd harmonic, 27 kHz, would fold to 17.1 kHz
    write(project, "stems/sine.wav", np.stack([tone_, tone_], axis=1).astype("float32"))
    sat = {"enabled": True, "driveDb": 6, "mixPct": 60}
    doc = {
        **document([track("s", "stems/sine.wav")]),
        "hybridBus": bus(["s"], {"s": {"sat": sat}}),
    }

    out = render(project, doc)[:, 0].astype("float64")

    spectrum = np.abs(np.fft.rfft(out * np.hanning(SR)))
    spectrum /= spectrum.max()
    assert 20 * np.log10(spectrum[17_100]) < -60
    assert spectrum[9_000] == 1  # the tone is still the strongest thing there
