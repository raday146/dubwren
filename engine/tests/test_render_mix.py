"""`render.mix` (SPEC §4.6): each parity row against a numpy reference."""

import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import (
    SR,
    biquad,
    bypassed,
    call,
    document,
    noise,
    render,
    track,
    write,
)

TOL = 2e-6  # float32 rounding
# §4.6 fixes Q at 0.7071; scipy's Butterworth has 1/sqrt 2. Their outputs differ by about 1e-5.
FILTER_TOL = 2e-5


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "stems/a.wav", noise(1))
    write(tmp_path, "stems/b.wav", noise(2))
    write(tmp_path, "stems/hot.wav", np.full((SR, 2), 0.9, dtype="float32"))
    return tmp_path


def mix(project: Path, *tracks: dict[str, Any], **params: Any) -> np.ndarray:
    return render(project, document(list(tracks)), **params)


def a(**over: Any) -> dict[str, Any]:
    return track("a", "stems/a.wav", **over)


def b(**over: Any) -> dict[str, Any]:
    return track("b", "stems/b.wav", **over)


def close(actual: np.ndarray, expected: np.ndarray, tol: float = TOL) -> None:
    assert actual.shape == expected.shape
    np.testing.assert_allclose(actual, expected, atol=tol, rtol=0)


# --- Gain -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("trim", "fader", "lin"), [(-6, 0, 0.501187), (6, -26, 0.1), (0, 6, 1.99526)]
)
def test_trim_and_fader_gains_are_ten_to_the_db_over_twenty(
    project: Path, trim: float, fader: float, lin: float
) -> None:
    out = mix(project, a(trimDb=trim, faderDb=fader))

    np.testing.assert_allclose(out, bypassed(noise(1)) * lin, atol=1e-5)


def test_a_fader_at_minus_infinity_is_silent(project: Path) -> None:
    assert not mix(project, a(faderDb=None)).any()


# --- HPF / LPF ------------------------------------------------------------------------------


@pytest.mark.parametrize("freq", [20, 250, 2000])
def test_the_high_pass_is_a_butterworth_biquad(project: Path, freq: float) -> None:
    out = mix(project, a(hpf={"enabled": True, "freqHz": freq}))

    close(out, biquad(noise(1).astype("float64"), "highpass", freq).astype("float32"), FILTER_TOL)


@pytest.mark.parametrize("freq", [200, 6000, 20000])
def test_the_low_pass_is_a_butterworth_biquad(project: Path, freq: float) -> None:
    out = mix(project, a(lpf={"enabled": True, "freqHz": freq}))

    close(out, biquad(bypassed(noise(1)), "lowpass", freq).astype("float32"), FILTER_TOL)


def test_a_disabled_high_pass_sits_at_10_hz_and_a_disabled_low_pass_is_transparent(
    project: Path,
) -> None:
    close(mix(project, a()), bypassed(noise(1)).astype("float32"))


# --- StereoPanner ---------------------------------------------------------------------------

H = math.sqrt(0.5)


@pytest.mark.parametrize(
    ("pan", "left", "right"),
    [  # (share of inL, share of inR) reaching each output, from the §4.6 table
        (-1, (1, 1), (0, 0)),
        (-0.5, (1, H), (0, H)),
        (0, (1, 0), (0, 1)),
        (0.5, (H, 0), (H, 1)),
        (1, (0, 0), (1, 1)),
    ],
)
def test_the_stereo_panner_follows_the_web_audio_equal_power_law(
    project: Path, pan: float, left: tuple[float, float], right: tuple[float, float]
) -> None:
    out = mix(project, a(pan=pan))

    x = bypassed(noise(1))
    expected = np.stack([x @ np.array(left), x @ np.array(right)], axis=1)
    close(out, expected.astype("float32"))


@pytest.mark.parametrize(("pan", "left", "right"), [(-1, 1, 0), (0, H, H), (1, 0, 1)])
def test_a_mono_layer_is_panned_by_the_mono_law(
    project: Path, pan: float, left: float, right: float
) -> None:
    mono = noise(3, channels=1)
    write(project, "layers/mono.wav", mono)

    out = mix(project, track("m", "layers/mono.wav", kind="aux", pan=pan), a(mute=True))

    close(out, (bypassed(mono) * np.array([left, right])).astype("float32"))


# --- Summing --------------------------------------------------------------------------------


def test_tracks_are_summed_in_float32_without_normalisation(project: Path) -> None:
    hot = [track(f"h{i}", "stems/hot.wav") for i in range(3)]

    out = mix(project, *hot)

    one = mix(project, hot[0])
    assert np.array_equal(out, one + one + one)
    assert out.max() > 2.5  # over full scale, and left there


# --- Mute / solo ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("flags_a", "flags_b", "heard"),
    [
        ({}, {}, "ab"),
        ({"mute": True}, {}, "b"),
        ({"solo": True}, {}, "a"),
        ({"solo": True}, {"solo": True}, "ab"),
        ({"solo": True, "mute": True}, {}, "a"),  # any solo: the gate is "soloed", mute is moot
        ({"mute": True}, {"mute": True}, ""),
    ],
)
def test_mute_and_solo_follow_the_truth_table(
    project: Path, flags_a: dict[str, bool], flags_b: dict[str, bool], heard: str
) -> None:
    out = mix(project, a(**flags_a), b(**flags_b))

    parts = {"a": noise(1), "b": noise(2)}
    expected = sum((bypassed(parts[k]) for k in heard), np.zeros((SR, 2)))
    close(out, expected.astype("float32"))


# --- Which audio, and how long --------------------------------------------------------------


def test_the_variant_picks_the_raw_or_the_prepped_file(project: Path) -> None:
    write(project, "stems/prep/a.wav", noise(9))
    over = {"preppedFile": "stems/prep/a.wav"}

    close(mix(project, a(variant="prepped", **over)), bypassed(noise(9)).astype("float32"))
    close(mix(project, a(variant="raw", **over)), bypassed(noise(1)).astype("float32"))


def test_a_layer_starts_at_its_offset_and_the_mix_ends_with_the_song(project: Path) -> None:
    write(project, "layers/rain.wav", noise(4, frames=SR))

    out = mix(project, a(mute=True), track("r", "layers/rain.wav", kind="aux", offsetSec=0.25))

    expected = np.zeros((SR, 2))
    expected[SR // 4 :] = noise(4, frames=SR)[: SR - SR // 4]
    close(out, bypassed(expected).astype("float32"))


def test_a_layer_at_another_sample_rate_is_resampled_to_the_project_rate(project: Path) -> None:
    tone = np.sin(2 * np.pi * 1000 * np.arange(48_000) / 48_000)
    write(project, "layers/tone.wav", np.stack([tone, tone], axis=1), sr=48_000)

    out = mix(project, a(mute=True), track("t", "layers/tone.wav", kind="aux"))

    expected = bypassed(np.sin(2 * np.pi * 1000 * np.arange(SR) / SR))
    np.testing.assert_allclose(out[2000:-2000, 0], expected[2000:-2000], atol=2e-3)


def test_a_range_is_cut_out_of_the_whole_mix(project: Path) -> None:
    whole = mix(project, a(), b())

    part = mix(project, a(), b(), range={"startSec": 0.25, "endSec": 0.75})

    assert np.array_equal(part, whole[SR // 4 : 3 * SR // 4])


def test_the_render_has_only_fmt_and_data_chunks(project: Path) -> None:
    mix(project, a())

    info = sf.info(project / "renders/previews/mix.wav")
    assert info.subtype == "FLOAT" and "PEAK" not in info.extra_info


# --- Refusals -------------------------------------------------------------------------------


def refused(project: Path, doc: dict[str, Any], **params: Any) -> str:
    out = project / "mix.wav"
    response = call("render.mix", doc=doc, projectDir=str(project), out=str(out), **params)
    assert not out.exists()
    return response["error"]["data"]["code"]


def test_a_document_that_breaks_the_schema_is_not_rendered(project: Path) -> None:
    assert refused(project, {**document([a()]), "schemaVersion": 99}) == "E_RENDER_BAD_DOC"


def test_a_missing_track_file_is_named(project: Path) -> None:
    assert refused(project, document([track("x", "stems/x.wav")])) == "E_RENDER_MISSING"


@pytest.mark.parametrize(
    "bad",
    [{"startSec": 0.5, "endSec": 0.5}, {"startSec": -1, "endSec": 1}, {"startSec": 2, "endSec": 3}],
)
def test_an_empty_or_outside_range_is_refused(project: Path, bad: dict[str, float]) -> None:
    assert refused(project, document([a()]), range=bad) == "E_RENDER_BAD_RANGE"


def test_a_document_without_a_hybrid_bus_renders_as_an_m2_document_did(project: Path) -> None:
    v5 = document([a(), b(pan=0.5)])
    v3 = {k: v for k, v in v5.items() if k != "hybridBus"}
    v3 |= {"schemaVersion": 3, "master": {}, "export": {}}
    assert v5["hybridBus"] is None
    assert np.array_equal(render(project, v3), render(project, v5))


def test_a_muted_drum_loop_leaves_the_render_bit_exact_with_the_project_without_one(
    project: Path,
) -> None:
    """§4.8.14 "Loop muted": `Guide | Loop` set to Guide must change not one bit of the mix."""
    write(project, "layers/loop.wav", noise(5, frames=SR // 2))
    drum_loop = {
        "guideTrackId": "a",
        "align": {"lagSec": 0.2371, "confidence": 0.9, "method": "auto", "alternatives": [0.2371]},
        "nudgeMs": 17,
        "seam": {"mode": "fade", "samples": 220},
    }
    loop = track(
        "loop",
        "layers/loop.wav",
        kind="aux",
        trimDb=-6,
        offsetSec=0.2541,
        loop={"enabled": True},
        drumLoop=drum_loop,
    )
    with_loop = render(project, document([a(mute=True), b(), {**loop, "mute": True}]))
    without = render(project, document([a(mute=True), b()]))

    assert np.array_equal(with_loop, without)
    # And the test hears the loop: unmuted, the render is not the same.
    heard = render(project, document([a(mute=True), b(), loop]))
    assert not np.array_equal(heard, without)
