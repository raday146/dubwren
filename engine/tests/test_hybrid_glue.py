"""The glue compressor in `render.mix` (SPEC §4.8.13, H1, H4, H5): the static soft-knee curve,
the attack and release time constants, exact bypass, no latency, and WASM against PyO3. Each
against hand-worked or closed-form values, never against the code under test; synthetic audio only.

The WASM comparison needs `just build-wasm` (as `test_dsp_kernels.py` does)."""

import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from mix_project import SR, bypassed, document, noise, render, track, write
from test_dsp_kernels import Wasm, f32
from test_hybrid_bus import bus

from dubwren_engine import hybrid_bus

DB_120 = 1e-6
PERIOD = 40  # a 1.1 kHz square wave: 20 samples a half, so |x| is constant: a "steady tone" for
# a detector that reads the sample peak (a sine's |x| swings, so its reduction would be a mean)


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return tmp_path


def glue(**over: Any) -> dict[str, Any]:
    return {
        "enabled": True, "thresholdDb": -20, "ratio": 2, "kneeDb": 6, "attackMs": 20,
        "releaseMs": 200, "makeupDb": 0, "mixPct": 100, **over,
    }  # fmt: skip


def square(db: float, seconds: float) -> np.ndarray:
    """Stereo square wave at `db` dBFS, starting positive."""
    frames = round(seconds * SR)
    wave = np.where((np.arange(frames) // (PERIOD // 2)) % 2 == 0, 1.0, -1.0)
    return np.stack([wave, wave], axis=1).astype("float32") * 10 ** (db / 20)


def run(project: Path, source: np.ndarray, hybrid_glue: dict[str, Any] | None) -> np.ndarray:
    """What `render.mix` makes of one bus member playing `source`, under this glue."""
    write(project, "stems/a.wav", source)
    hybrid = None if hybrid_glue is None else bus(["a"], glue=hybrid_glue)
    doc = {**document([track("a", "stems/a.wav")], len(source) / SR), "hybridBus": hybrid}
    return render(project, doc)


def reduction_db(out: np.ndarray, source: np.ndarray, start: int, frames: int) -> float:
    """Gain reduction over `frames` from `start`: mean output/input over the strip's own samples."""
    sent = bypassed(source)[start : start + frames, 0]
    got = out[start : start + frames, 0].astype("float64")
    keep = np.abs(sent) > 0.5 * np.abs(sent).max()
    return -20 * math.log10(np.mean(got[keep] / sent[keep]))


# --- The static gain curve ---------------------------------------------------------------------

# (threshold, ratio, knee) and, for each input level, the reduction in dB, worked by hand from
# y = x (below the knee), x + (1/R - 1)(x - T + W/2)² / 2W (in it), T + (x - T)/R (above it).
CURVES = {
    "threshold -20, ratio 2, knee 6": (
        (-20, 2, 6),
        [(-40, 0.0), (-23, 0.0), (-20, 0.375), (-17, 1.5), (-10, 5.0), (0, 10.0)],
    ),
    "hard knee, ratio 4": ((-30, 4, 0), [(-40, 0.0), (-30, 0.0), (-20, 7.5), (0, 22.5)]),
    "wide knee, ratio 3": ((-12, 3, 12), [(-18, 0.0), (-12, 1.0), (-6, 4.0), (0, 8.0)]),
}  # fmt: skip


@pytest.mark.parametrize("curve", CURVES)
def test_a_steady_tones_gain_reduction_follows_the_soft_knee_curve(
    project: Path, curve: str
) -> None:
    (threshold, ratio, knee), points = CURVES[curve]
    for level_db, expected in points:
        source = square(level_db, 2.0)

        out = run(project, source, glue(thresholdDb=threshold, ratio=ratio, kneeDb=knee))

        measured = reduction_db(out, source, 3 * SR // 2, SR // 2)
        assert measured == pytest.approx(expected, abs=0.1), f"{level_db} dB"


def test_makeup_is_added_after_the_reduction(project: Path) -> None:
    source = square(-40, 1.0)  # under the knee: no reduction, only the makeup
    out = run(project, source, glue(makeupDb=3))
    assert reduction_db(out, source, SR // 2, SR // 4) == pytest.approx(-3, abs=0.01)


# --- Attack and release time constants (a step input) --------------------------------------------


def stepped(db_before: float, db_after: float, at: float, seconds: float) -> np.ndarray:
    return np.concatenate([square(db_before, at), square(db_after, seconds - at)])


def reduction_at(out: np.ndarray, source: np.ndarray, frame: int) -> float:
    """The reduction over the one period centred on `frame`."""
    return reduction_db(out, source, frame - PERIOD // 2, PERIOD)


@pytest.mark.parametrize("tau", [1, 2])
def test_the_reduction_rises_with_the_attack_time_constant_after_a_step_up(
    project: Path, tau: int
) -> None:
    source = stepped(-40, 0, 1.0, 2.0)  # from nothing to 10 dB of reduction (target)
    out = run(project, source, glue(attackMs=20))

    t = SR + round(tau * 0.020 * SR)
    expected = 10 * (1 - math.exp(-tau))  # 6.32 dB after one time constant, 8.65 after two
    assert reduction_at(out, source, t) == pytest.approx(expected, abs=0.1)


@pytest.mark.parametrize("tau", [1, 2])
def test_the_reduction_falls_with_the_release_time_constant_after_a_step_down(
    project: Path, tau: int
) -> None:
    source = stepped(0, -40, 1.5, 3.0)  # 10 dB of reduction (settled) back to none
    out = run(project, source, glue(releaseMs=200))

    t = round(1.5 * SR) + round(tau * 0.200 * SR)
    expected = 10 * math.exp(-tau)  # 3.68 dB after one time constant, 1.35 after two
    assert reduction_at(out, source, t) == pytest.approx(expected, abs=0.1)


# --- Bypass is exact (H5), mixPct, and no latency (H4) -------------------------------------------


def m2_mix(project: Path, source: np.ndarray) -> np.ndarray:
    return run(project, source, None)


LOUD = noise(5, SR) * 1.8  # well over the threshold of -40: the compressor would act hard
ACTING = {"thresholdDb": -40, "ratio": 4, "kneeDb": 0, "attackMs": 5, "makeupDb": 6}


def test_the_compressor_does_something_when_it_is_on(project: Path) -> None:
    out = run(project, LOUD, glue(**ACTING))
    assert np.abs(out - m2_mix(project, LOUD)).max() > 0.1


@pytest.mark.parametrize(
    "off",
    [
        glue(enabled=False, **ACTING),
        glue(mixPct=0, **ACTING),
    ],
    ids=["disabled", "mixPct 0"],
)
def test_glue_off_or_at_zero_percent_is_the_m2_mix_after_the_trim(
    project: Path, off: dict[str, Any]
) -> None:
    assert np.abs(run(project, LOUD, off) - m2_mix(project, LOUD)).max() <= DB_120


def test_a_disabled_bus_leaves_glue_out_too(project: Path) -> None:
    write(project, "stems/a.wav", LOUD)
    hybrid = bus(["a"], glue=glue(**ACTING), enabled=False)
    doc = {**document([track("a", "stems/a.wav")]), "hybridBus": hybrid}
    assert np.abs(render(project, doc) - m2_mix(project, LOUD)).max() <= DB_120


def test_mix_pct_blends_the_dry_and_the_compressed_bus_sum(project: Path) -> None:
    dry = run(project, LOUD, glue(mixPct=0, **ACTING)).astype("float64")
    wet = run(project, LOUD, glue(mixPct=100, **ACTING)).astype("float64")

    half = run(project, LOUD, glue(mixPct=25, **ACTING))

    np.testing.assert_allclose(half, 0.75 * dry + 0.25 * wet, atol=1e-6, rtol=0)


@pytest.mark.parametrize("hybrid_glue", [glue(), glue(**ACTING)], ids=["defaults", "acting"])
def test_glue_adds_no_latency(project: Path, hybrid_glue: dict[str, Any]) -> None:
    at = 12_345
    impulse = np.zeros((SR, 2), dtype="float32")
    impulse[at] = 0.5

    out = run(project, impulse, hybrid_glue)

    assert out.shape == (SR, 2)  # D trimmed, and nothing else added
    assert int(np.argmax(np.abs(out[:, 0]))) == at
    assert hybrid_bus.LATENCY_D == 54  # unchanged (ADR-0020)


# --- WASM and PyO3 give the same bits on the bus's own signal ------------------------------------


def test_wasm_and_pyo3_are_bit_equal_on_the_bus_sum_under_the_buss_glue(project: Path) -> None:
    members = {"a": noise(1) * 1.6, "b": noise(2) * 0.3}
    hybrid = bus(
        ["a", "b"],
        {"a": {"autoGainDb": 3, "sat": {"enabled": True, "driveDb": 3, "mixPct": 40}}},
        glue=glue(thresholdDb=-18, ratio=3, kneeDb=8, attackMs=12, releaseMs=140, makeupDb=1.5),
    )
    total = sum(
        hybrid_bus.member(bypassed(x), hybrid, name).astype("float64")
        for name, x in members.items()
    ).astype("float32")  # the bus sum, as `render.mix` hands it to the glue
    params = hybrid["glue"]

    wasm = Wasm()
    h = wasm.call(
        "glue_new", float(SR), *(float(params[k]) for k in (
            "thresholdDb", "ratio", "kneeDb", "attackMs", "releaseMs", "makeupDb")), 128,
    )  # fmt: skip
    wasm_l, wasm_r = wasm.quanta(
        "glue_process", h, wasm.call("glue_planes", h), 0, [total[:, 0], total[:, 1]]
    )

    ours = hybrid_bus.glue(total, {**params, "mixPct": 100})
    assert f32(ours[:, 0]) == wasm_l
    assert f32(ours[:, 1]) == wasm_r
    assert np.abs(ours - total).max() > 0.05  # the compressor did something
