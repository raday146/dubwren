"""The duck module (SPEC §4.8.13, H1, H2): `hybrid.buildControl`'s one-period control file and the
subtractive LR4 duck in `render.mix`. Each against an independent reference (scipy filters and a
plain Python follower loop); synthetic audio only."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, document, noise, render, track, write
from scipy import signal
from test_hybrid_bus import bus

PERIOD = SR // 2  # the loop region: 0.5 s of a 1.5 s file, so that the seam is a crossfade
DUCK = {"enabled": True, "depthDb": 4, "crossoverHz": 150, "releaseMs": 120, "lookaheadMs": 5}
LOOKAHEAD = round(5 * SR / 1000)  # 220 samples


def kick(length: int = 6000, hz: float = 60) -> np.ndarray:
    t = np.arange(length) / SR
    return np.sin(2 * np.pi * hz * t) * np.exp(-t * 40)


def loop_audio(burst_at: list[int], burst: np.ndarray | None = None) -> np.ndarray:
    """A 1.5 s file whose middle half second (the region) holds low bursts at `burst_at`."""
    x = np.zeros((3 * PERIOD, 2), dtype="float32")
    b = kick() if burst is None else burst
    for at in burst_at:
        end = min(PERIOD + at + len(b), 3 * PERIOD)
        x[PERIOD + at : end] += b[: end - PERIOD - at, None]
    return x


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "layers/k.wav", loop_audio([3000, 20_000]))
    write(tmp_path, "stems/a.wav", noise(1))
    return tmp_path


def key(**over: Any) -> dict[str, Any]:
    return track(
        "k", "layers/k.wav", kind="aux", loop={"enabled": True, "startSec": 0.5, "endSec": 1.0},
        **over,
    )  # fmt: skip


def doc_of(tracks: list[dict[str, Any]], **duck: Any) -> dict[str, Any]:
    hybrid = bus(["a"], keyTrackId="k", duckTargetIds=["a"], duck={**DUCK, **duck}, inserts={})
    return {**document(tracks), "hybridBus": hybrid}


def doc(**duck: Any) -> dict[str, Any]:
    return doc_of([track("a", "stems/a.wav"), key()], **duck)


def build(project: Path, d: dict[str, Any], track_id: str = "k") -> dict[str, Any]:
    response = call(
        "hybrid.buildControl", doc=d, trackId=track_id, projectDir=str(project),
        outDir=str(project / "cache/control"),
    )  # fmt: skip
    assert "result" in response, response
    return response["result"]


def read(path: str) -> np.ndarray:
    data, sr = sf.read(path, dtype="float32", always_2d=False)
    assert sr == SR
    return data


def loop_of(project: Path, d: dict[str, Any]) -> np.ndarray:
    out = call(
        "layer.buildLoop", doc=d, trackId="k", projectDir=str(project),
        outDir=str(project / "cache/loops"),
    )["result"]  # fmt: skip
    return sf.read(out["loopFile"], dtype="float64", always_2d=True)[0]


# --- The reference: the §4.8.13 steps, written out with scipy and a Python loop -----------------


def follow(x: np.ndarray, attack_ms: float, release_ms: float) -> np.ndarray:
    a_att, a_rel = (np.exp(-1 / (SR * ms / 1000)) for ms in (attack_ms, release_ms))
    env, out = 0.0, np.empty(len(x))
    for i, level in enumerate(np.abs(x)):
        a = a_att if level > env else a_rel
        env = a * env + (1 - a) * level
        out[i] = env
    return out


def lr4(x: np.ndarray, hz: float) -> np.ndarray:
    b, a = signal.butter(2, hz, "lowpass", fs=SR)
    return signal.lfilter(b, a, signal.lfilter(b, a, x, axis=0), axis=0)


def reference_control(
    loop: np.ndarray, depth: float, release: float, lookahead: float, periods: int = 2
) -> np.ndarray:
    key_signal = lr4(np.tile(loop.mean(axis=1), periods), 120)
    e = follow(key_signal, 2, release)[-len(loop) :]
    p99 = np.percentile(e, 99)
    e = np.clip(e / p99, 0, 1) if p99 > 0 else np.zeros_like(e)
    c = 1 - 10 ** (-depth * e / 20)
    return np.roll(c, -round(lookahead * SR / 1000))


# --- The control file ---------------------------------------------------------------------------


def test_the_control_file_is_one_loop_period_of_mono_float32_at_44k1(project: Path) -> None:
    result = build(project, doc())

    info = sf.info(result["controlFile"])
    assert (info.samplerate, info.channels, info.subtype) == (SR, 1, "FLOAT")
    assert info.frames == result["periodSamples"] == PERIOD
    assert result["controlFile"].endswith(".duck.wav")
    assert Path(result["controlFile"]).parent == project / "cache/control"
    assert Path(result["controlFile"]).name.startswith("k-")


def test_the_control_curve_is_the_spec_s_follower_normalized_shifted_and_wrapped(
    project: Path,
) -> None:
    d = doc()
    control = read(build(project, d)["controlFile"])

    expected = reference_control(loop_of(project, d), 4, 120, 5)

    np.testing.assert_allclose(control, expected, atol=2e-6, rtol=0)
    assert control.max() == pytest.approx(1 - 10 ** (-4 / 20), rel=1e-3)  # clipped e = 1
    assert control.min() >= 0


def test_the_release_tail_wraps_at_the_loop_seam_two_period_test(project: Path) -> None:
    """The second kick is cut by the seam while it is still loud, so its release runs into the
    next pass. A follower run over one period alone would start that pass from silence."""
    d = doc(lookaheadMs=0)
    control = read(build(project, d)["controlFile"])

    loop = loop_of(project, d)
    one_period = reference_control(loop, 4, 120, 0, periods=1)
    two_periods = reference_control(loop, 4, 120, 0, periods=2)

    np.testing.assert_allclose(control, two_periods, atol=2e-6, rtol=0)
    assert control[0] > 0.05 and one_period[0] < 1e-6  # the tail is there at sample 0
    assert control[SR // 50] > one_period[SR // 50]  # and decays as a 120 ms release does


def rise(c: np.ndarray) -> int:
    """Where the curve climbs through half its height, counted from its lowest point (circular)."""
    low = int(np.argmin(c))
    after = np.roll(c, -low)
    return (low + int(np.argmax(after >= c.max() / 2))) % len(c)


@pytest.mark.parametrize("index", [3000, 100, PERIOD - 50])
@pytest.mark.parametrize("lookahead_ms", [0, 5, 10])
def test_an_impulse_puts_the_curve_at_index_minus_lookahead_to_the_sample(
    project: Path, index: int, lookahead_ms: int
) -> None:
    """The curve of an impulse rises smoothly (an LR4 low-pass at 120 Hz, a 2 ms attack) out of
    the release tail of the same impulse one pass earlier, so its half-height is the landmark: it
    follows the impulse by less than 10 ms, and the look-ahead moves the whole curve earlier by
    exactly `lookahead_ms`, circularly."""
    write(project, "layers/k.wav", loop_audio([index], burst=np.array([1.0])))
    d = doc(lookaheadMs=lookahead_ms)
    control = read(build(project, d)["controlFile"])

    shift = round(lookahead_ms * SR / 1000)
    unshifted = reference_control(loop_of(project, d), 4, 120, 0)
    assert 0 < (rise(unshifted) - index) % PERIOD < SR // 100  # just after the impulse
    assert rise(control) == (rise(unshifted) - shift) % PERIOD
    np.testing.assert_allclose(control, np.roll(unshifted, -shift), atol=2e-6, rtol=0)


def test_a_silent_loop_gives_a_silent_control_file(project: Path) -> None:
    write(project, "layers/k.wav", np.zeros((3 * PERIOD, 2), dtype="float32"))

    control = read(build(project, doc())["controlFile"])

    assert control.shape == (PERIOD,) and not control.any()


def test_depth_zero_writes_an_all_zero_file(project: Path) -> None:
    control = read(build(project, doc(depthDb=0))["controlFile"])

    assert control.shape == (PERIOD,) and not control.any()


def test_the_hash_covers_the_loop_file_the_region_and_every_duck_parameter(
    project: Path,
) -> None:
    def name(d: dict[str, Any]) -> str:
        return Path(build(project, d)["controlFile"]).name

    base = name(doc())
    assert name(doc()) == base  # the same inputs, the same file
    for change in (
        {"depthDb": 3}, {"crossoverHz": 200}, {"releaseMs": 200}, {"lookaheadMs": 4},
    ):  # fmt: skip
        assert name(doc(**change)) != base, change

    region = doc_of([track("a", "stems/a.wav"), key()])
    region["tracks"][1]["loop"]["endSec"] = 1.1
    assert name(region) != base

    write(project, "layers/k.wav", loop_audio([3000, 21_000]))  # another loop file
    assert name(doc()) != base


def test_building_again_reuses_the_file_and_the_enabled_flag_does_not_rename_it(
    project: Path,
) -> None:
    first = build(project, doc())["controlFile"]
    stamp = Path(first).stat().st_mtime_ns

    again = build(project, doc(enabled=False))["controlFile"]

    assert again == first and Path(again).stat().st_mtime_ns == stamp


def test_it_refuses_a_track_that_is_not_a_looping_layer_and_a_project_without_a_bus(
    project: Path,
) -> None:
    for d, track_id in ((doc(), "a"), ({**doc(), "hybridBus": None}, "k")):
        response = call(
            "hybrid.buildControl", doc=d, trackId=track_id, projectDir=str(project),
            outDir=str(project / "cache/control"),
        )  # fmt: skip
        assert response["error"]["data"]["code"] == "E_CONTROL_TRACK", response


# --- The duck in render.mix ---------------------------------------------------------------------


def stem_strip() -> np.ndarray:
    """The target stem as the strip leaves it: the 10 Hz high-pass is still in the chain."""
    b, a = signal.butter(2, 10, "highpass", fs=SR)
    return signal.lfilter(b, a, noise(1).astype("float64"), axis=0)


def placed_control(project: Path, d: dict[str, Any], offset: int, frames: int) -> np.ndarray:
    control = read(build(project, d)["controlFile"]).astype("float64")
    return np.tile(control, frames // len(control) + 2)[: frames - offset]


def test_the_duck_is_the_subtractive_lr4_split_driven_by_the_control_file(project: Path) -> None:
    d = doc_of([track("a", "stems/a.wav"), key(faderDb=None, offsetSec=0.1)])
    offset = round(0.1 * SR)

    out = render(project, d)

    c = np.zeros(SR)
    c[offset:] = placed_control(project, d, offset, SR)
    x = stem_strip()
    expected = x - c[:, None] * lr4(x, 150)
    np.testing.assert_allclose(out, expected.astype("float32"), atol=2e-5, rtol=0)
    assert np.abs(out - x).max() > 0.01  # and it did duck: the test is not vacuous


def test_the_control_curve_is_placed_at_the_loop_s_offset_across_loop_seams(
    project: Path,
) -> None:
    """The ducking sits on the key track's timeline: nothing before its offset, then the curve,
    repeating every period. An off-by-one in either shows as a mismatch far above the tolerance
    (the curve moves 1e-3 per sample at its steepest)."""
    d = doc_of([track("a", "stems/a.wav"), key(faderDb=None, offsetSec=0.123)])
    offset = round(0.123 * SR)

    out = render(project, d)

    x = stem_strip()
    removed = x - out  # c(t) · LP(x)
    assert np.abs(removed[:offset]).max() < 1e-6
    c = placed_control(project, d, offset, SR)
    low = lr4(x, 150)[offset:]
    np.testing.assert_allclose(removed[offset:], c[:, None] * low, atol=2e-5, rtol=0)
    second_seam = offset + PERIOD  # the loop repeats, so the curve does too
    assert np.abs(removed[second_seam : second_seam + 400]).max() > 1e-3


def test_depth_zero_leaves_the_duck_target_unchanged(project: Path) -> None:
    ducked = render(project, doc_of([track("a", "stems/a.wav"), key()], depthDb=0))
    plain = render(project, {**doc(), "hybridBus": None})

    assert np.abs(ducked - plain).max() <= 1e-6  # -120 dBFS


@pytest.mark.parametrize("case", ["disabled", "no key track", "not a target", "bus off"])
def test_a_duck_that_is_off_or_has_no_key_or_target_changes_nothing(
    project: Path, case: str
) -> None:
    d = doc()
    hybrid = d["hybridBus"]
    match case:
        case "disabled":
            hybrid["duck"]["enabled"] = False
        case "no key track":
            hybrid["keyTrackId"] = None
        case "not a target":
            hybrid["duckTargetIds"] = []
        case "bus off":
            hybrid["enabled"] = False

    out = render(project, d)

    assert np.abs(out - render(project, {**doc(), "hybridBus": None})).max() <= 1e-6


@pytest.mark.parametrize("case", ["muted", "another track is soloed"])
def test_a_silent_key_track_does_not_duck(project: Path, case: str) -> None:
    """§4.8.14 "Loop muted": with a default bus (duck on), a loop that is not heard leaves not one
    bit of difference to the project with the bus and no loop."""
    target = track("a", "stems/a.wav", solo=case != "muted")
    hybrid = doc()["hybridBus"]
    hybrid["members"] = ["a", "k"]
    hybrid["room"]["sends"] = {"a": -18, "k": -18}
    hybrid["inserts"] = {"k": {"sat": {"enabled": True, "driveDb": 1.5, "mixPct": 20}}}
    with_loop = {**document([target, key(mute=case == "muted")]), "hybridBus": hybrid}
    no_loop = {
        **document([target]),
        "hybridBus": {
            **hybrid,
            "members": ["a"],
            "keyTrackId": None,
            "inserts": {},
            "room": {**hybrid["room"], "sends": {"a": -18}},
        },
    }

    assert np.array_equal(render(project, with_loop), render(project, no_loop))


def test_a_soloed_key_track_ducks_though_it_is_muted(project: Path) -> None:
    """§4.4.3: a solo wins over a mute, for the duck as for the gate."""
    soloed = track("a", "stems/a.wav", solo=True)
    ducked = render(project, doc_of([soloed, key(solo=True, mute=True, faderDb=None)]))
    plain = render(project, doc_of([soloed, key(mute=True)]))

    assert np.abs(ducked - plain).max() > 0.01


def test_the_duck_comes_before_the_sat_slot(project: Path) -> None:
    """With sat on, the duck still works on undelayed audio and the result is sat(duck(x))."""
    d = doc()
    d["hybridBus"]["inserts"] = {"a": {"sat": {"enabled": True, "driveDb": 0, "mixPct": 0}}}

    out = render(project, d)

    assert np.abs(out - render(project, doc())).max() <= 1e-6


def test_the_control_file_keeps_its_hash_name_for_a_second_render(project: Path) -> None:
    render(project, doc())
    files = sorted((project / "cache/control").glob("*.duck.wav"))

    render(project, doc())

    assert len(files) == 1 and sorted((project / "cache/control").glob("*.duck.wav")) == files
