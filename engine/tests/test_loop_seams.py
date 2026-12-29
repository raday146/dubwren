"""`layer.buildLoop` and the §4.4.4 seam gates, measured on `render.mix` output."""

import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, document, noise, render, track, write

N = {"crossfade": 662, "fade": 220}
# Region start in the file: enough samples before it for a crossfade, or too few.
START = {"crossfade": 1000, "fade": 0}
WINDOW = 88  # 2 ms


def layer(start: int, period: int, **over: Any) -> dict[str, Any]:
    loop = {"enabled": True, "startSec": start / SR, "endSec": (start + period) / SR}
    return track("bed", "layers/bed.wav", kind="aux", loop=loop, **over)


def build(project: Path, doc: dict[str, Any], track_id: str = "bed") -> dict[str, Any]:
    return call(
        "layer.buildLoop",
        doc=doc,
        trackId=track_id,
        projectDir=str(project),
        outDir=str(project / "cache/loops"),
    )


def built(project: Path, doc: dict[str, Any]) -> tuple[dict[str, Any], np.ndarray]:
    result = build(project, doc)["result"]
    data, sr = sf.read(result["loopFile"], dtype="float32", always_2d=True)
    assert sr == SR
    return result, data


def ramp(n: int) -> np.ndarray:
    return (1 - np.cos(np.pi * (np.arange(n) + 0.5) / n))[:, None] / 2


# --- The treated loop -----------------------------------------------------------------------


@pytest.mark.parametrize("start", [662, 5000])
def test_with_audio_before_the_region_the_tail_crossfades_into_it(
    tmp_path: Path, start: int
) -> None:
    x = noise(1, frames=20_000)
    write(tmp_path, "layers/bed.wav", x)

    result, y = built(tmp_path, document([layer(start, 8000)]))

    r, n = ramp(662), 662
    expected = x[start : start + 8000].astype("float64")
    expected[-n:] = expected[-n:] * np.cos(np.pi / 2 * r) + x[start - n : start] * np.sin(
        np.pi / 2 * r
    )
    assert (result["seamMode"], result["periodSamples"]) == ("crossfade", 8000)
    np.testing.assert_allclose(y, expected, atol=1e-6)


@pytest.mark.parametrize("start", [0, 661])
def test_without_it_both_ends_fade(tmp_path: Path, start: int) -> None:
    x = noise(1, frames=20_000)
    write(tmp_path, "layers/bed.wav", x)

    result, y = built(tmp_path, document([layer(start, 8000)]))

    r, n = ramp(220), 220
    expected = x[start : start + 8000].astype("float64")
    expected[-n:] *= 1 - r
    expected[:n] *= r
    assert (result["seamMode"], result["periodSamples"]) == ("fade", 8000)
    np.testing.assert_allclose(y, expected, atol=1e-6)


def test_the_file_is_named_for_the_track_and_a_hash_of_file_region_and_seam(
    tmp_path: Path,
) -> None:
    write(tmp_path, "layers/bed.wav", noise(1, frames=20_000))
    first = built(tmp_path, document([layer(1000, 8000)]))[0]["loopFile"]

    again = built(tmp_path, document([layer(1000, 8000, faderDb=-9)]))[0]["loopFile"]
    moved = built(tmp_path, document([layer(1001, 8000)]))[0]["loopFile"]
    write(tmp_path, "layers/bed.wav", noise(2, frames=20_000))
    changed = built(tmp_path, document([layer(1000, 8000)]))[0]["loopFile"]

    assert Path(first).parent == tmp_path / "cache/loops"
    assert Path(first).name.startswith("bed-") and first.endswith(".loop.wav")
    assert again == first
    assert len({first, moved, changed}) == 3


def test_a_loop_without_a_region_is_the_whole_file(tmp_path: Path) -> None:
    write(tmp_path, "layers/bed.wav", noise(1, frames=9000))
    bed = track("bed", "layers/bed.wav", kind="aux", loop={"enabled": True})

    assert built(tmp_path, document([bed]))[0]["periodSamples"] == 9000


@pytest.mark.parametrize(
    ("bed", "code"),
    [
        (layer(0, 439), "E_LOOP_REGION"),  # shorter than the two fades
        (layer(1000, 661), "E_LOOP_REGION"),  # shorter than the crossfade
        (layer(30_000, 8000), "E_LOOP_REGION"),  # past the end of the file
        (layer(-10, 8000), "E_LOOP_REGION"),
        ({**layer(0, 8000), "loop": {"enabled": False}}, "E_LOOP_TRACK"),
        ({**layer(0, 8000), "kind": "stem"}, "E_LOOP_TRACK"),
        ({**layer(0, 8000), "id": "../bed"}, "E_LOOP_TRACK"),
    ],
)
def test_what_cannot_loop_is_refused(tmp_path: Path, bed: dict[str, Any], code: str) -> None:
    write(tmp_path, "layers/bed.wav", noise(1, frames=20_000))

    response = build(tmp_path, document([bed]), bed["id"])

    assert response["error"]["data"]["code"] == code
    assert not list(tmp_path.glob("cache/**/*.wav"))


def test_render_repeats_the_treated_loop_from_the_layer_offset(tmp_path: Path) -> None:
    write(tmp_path, "layers/bed.wav", noise(1, frames=20_000))
    period, offset = 8000, 3000
    doc = document([layer(1000, period, offsetSec=offset / SR)], duration_sec=1.0)

    out = render(tmp_path, doc)

    loop = built(tmp_path, doc)[1]
    write(tmp_path, "layers/flat.wav", np.tile(loop, (6, 1))[: SR - offset])
    flat = track("flat", "layers/flat.wav", kind="aux", offsetSec=offset / SR)
    assert np.array_equal(out, render(tmp_path, document([flat], duration_sec=1.0)))


# --- Seam gates (§4.4.4) --------------------------------------------------------------------


def seam_excess_db(y: np.ndarray, period: int, n: int) -> float:
    """The worst seam's largest 2 ms second-difference energy over the body median."""
    energy = np.convolve(np.diff(y, n=2) ** 2, np.ones(WINDOW), mode="valid")
    first = np.arange(len(energy))  # a window covers samples [first, first + WINDOW + 2)
    body = np.ones(len(energy), dtype=bool)
    seams = []
    for seam in range(period, len(y) - n + 1, period):
        touching = (first < seam + n) & (first + WINDOW + 2 > seam - n)
        seams.append(energy[touching].max())
        body &= ~touching
    assert len(seams) >= 3
    return 10 * math.log10(max(seams) / np.median(energy[body]))


def sine_fixture(freq: int, k: int, mode: str) -> tuple[np.ndarray, int]:
    """A sine file and the period of a region that starts at phase (k + 0.5) x 30 degrees and ends
    on the far peak, the one of the sign opposite to its first sample."""
    start, phase = START[mode], (k + 0.5) / 12  # in cycles
    far_peak = 0.75 if math.sin(2 * math.pi * phase) > 0 else 0.25
    cycles = (far_peak - phase) % 1 + freq // 4  # about a quarter of a second
    period = round(cycles * SR / freq) + 1
    n = np.arange(start + period + 100)
    x = 0.5 * np.sin(2 * np.pi * (phase + freq * (n - start) / SR))
    return np.stack([x, x], axis=1).astype("float32"), period


def rendered_loop(project: Path, x: np.ndarray, mode: str, period: int) -> np.ndarray:
    """Four and a bit periods of the looping layer: seams at 1, 2, 3 and 4 periods."""
    write(project, "layers/bed.wav", x)
    doc = document([layer(START[mode], period)], duration_sec=(4 * period + 2000) / SR)
    return render(project, doc)[:, 0].astype("float64")


@pytest.mark.parametrize("mode", ["crossfade", "fade"])
@pytest.mark.parametrize("freq", [50, 100, 220, 440])
@pytest.mark.parametrize("k", range(12))
def test_no_seam_of_a_sine_stands_out_and_every_untreated_one_clicks(
    tmp_path: Path, k: int, freq: int, mode: str
) -> None:
    x, period = sine_fixture(freq, k, mode)
    region = x[START[mode] : START[mode] + period, 0].astype("float64")
    assert np.sign(region[-1]) != np.sign(region[0]) and abs(region[-1]) > 0.499

    treated = rendered_loop(tmp_path, x, mode, period)

    assert seam_excess_db(treated, period, N[mode]) <= 12
    assert seam_excess_db(np.tile(region, 5), period, N[mode]) >= 35


@pytest.mark.parametrize("mode", ["crossfade", "fade"])
@pytest.mark.parametrize("seed", range(5))
def test_no_seam_of_white_noise_stands_out(tmp_path: Path, seed: int, mode: str) -> None:
    out = rendered_loop(tmp_path, noise(seed, frames=20_000), mode, 11_025)

    assert seam_excess_db(out, 11_025, N[mode]) <= 6


def test_after_64_repeats_the_loop_is_still_on_the_grid(tmp_path: Path) -> None:
    period, tick = 1471, 700  # not a whole number of milliseconds
    x = np.zeros((period, 2), dtype="float32")
    x[tick] = 0.5
    write(tmp_path, "layers/bed.wav", x)

    out = render(tmp_path, document([layer(0, period)], duration_sec=65 * period / SR))

    at = [int(np.argmax(np.abs(out[k * period : (k + 1) * period, 0]))) for k in range(65)]
    assert at == [tick] * 65
