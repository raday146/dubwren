"""`analyze.mixCheck` (SPEC §4.7.7) through the JSON-RPC handler: every metric against a plain numpy
reference, on synthetic fixtures."""

import json
import subprocess
import sys
from collections.abc import Callable
from concurrent.futures import Future
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
import pyloudnorm
import pytest
import soundfile as sf
from mix_project import SR, call, document, noise, peak_mb, track, write
from scipy.signal import butter, resample_poly, sosfilt
from test_hybrid_align import BAR, BAR_PATTERN, BPM
from test_hybrid_align import render as groove
from test_hybrid_bus import bus
from test_render_master import music

from dubwren_engine import mix_check
from dubwren_engine.master_presets import MASTER_PRESETS, effective

MASTER_CHECKS = ["loudness", "stereo-phase", "mono-low-end", "clipping"]
LOOP_CHECKS = ["loop-timing", "loop-phase"]


def check(project: Path, wav: Path, doc: dict[str, Any]) -> dict[str, Any]:
    response = call("analyze.mixCheck", wav=str(wav), doc=doc, projectDir=str(project))
    assert "result" in response, response
    return response["result"]


def by_id(result: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {c["id"]: c for c in result["checks"]}


def values(checked: dict[str, Any]) -> dict[str, float | None]:
    return {v["name"]: v["value"] for v in checked["values"]}


def of(tmp_path: Path, x: np.ndarray, sr: int = SR, subtype: str = "PCM_24") -> dict[str, Any]:
    """The checks of `x` as the mastered song of a project without a drum loop."""
    return at_target(tmp_path, x, None, sr, subtype)


def at_target(
    tmp_path: Path, x: np.ndarray, target: float | None, sr: int = SR, subtype: str = "PCM_24"
) -> dict[str, Any]:
    """The same with a loudness target."""
    write(tmp_path, "stems/a.wav", noise(1))
    sf.write(tmp_path / "master.wav", x, sr, subtype=subtype)
    doc = document([track("a", "stems/a.wav")])
    doc["master"] = {**effective(None), "loudnessTarget": target}
    return by_id(check(tmp_path, tmp_path / "master.wav", doc))


def tone(hz: float, seconds: float = 2.0, amp: float = 0.25, phase: float = 0.0) -> np.ndarray:
    return amp * np.sin(2 * np.pi * hz * np.arange(round(seconds * SR)) / SR + phase)


def stereo(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    return np.stack([left, right], axis=1)


def low_band(x: np.ndarray, sr: int = SR) -> np.ndarray:
    """Under 150 Hz: a 4th-order Butterworth."""
    return sosfilt(butter(4, 150, fs=sr, output="sos"), x, axis=0)


# --- The mastered song ----------------------------------------------------------------------


@pytest.mark.parametrize("sr", [44_100, 48_000])
def test_every_metric_of_the_mastered_song_matches_numpy(tmp_path: Path, sr: int) -> None:
    x = music(7.25, sr) * 0.5
    checks = of(tmp_path, x, sr, "FLOAT")
    assert list(checks) == MASTER_CHECKS
    assert {c["measured"] for c in checks.values()} == {"master"}
    x = x.astype("float64")

    loud = values(checks["loudness"])
    meter = pyloudnorm.Meter(sr, filter_class="DeMan")
    assert loud["lufsI"] == pytest.approx(meter.integrated_loudness(x), abs=0.02)
    peak = 20 * np.log10(np.abs(resample_poly(x, 16, 1, axis=0)).max())
    assert loud["truePeakDbtp"] == pytest.approx(peak, abs=0.1)

    hop = sr // 10
    windows = [x[a : a + 4 * hop] for a in range(0, len(x) - 4 * hop + 1, hop)]
    r = [np.sum(w[:, 0] * w[:, 1]) / np.sqrt(np.prod(np.sum(w**2, axis=0))) for w in windows]
    phase = values(checks["stereo-phase"])
    assert phase["mean"] == pytest.approx(np.mean(r), abs=0.0006)
    assert phase["worst"] == pytest.approx(np.min(r), abs=0.0006)

    low = low_band(x, sr)
    loss = 10 * np.log10(np.mean(low**2) / np.mean(low.mean(axis=1) ** 2))
    assert values(checks["mono-low-end"])["lossDb"] == pytest.approx(loss, abs=0.006)
    assert values(checks["clipping"]) == {"overs": 0}


def test_an_ordinary_song_passes_everything(tmp_path: Path) -> None:
    checks = of(tmp_path, music(5) * 0.5)
    assert {c["status"] for c in checks.values()} == {"pass"}
    assert not any("ranges" in c for c in checks.values())


def test_a_peak_above_minus_1_warns_on_loudness(tmp_path: Path) -> None:
    for amp_db, status in ((-1.1, "pass"), (-0.9, "warning")):
        x = tone(1000, amp=10 ** (amp_db / 20))
        assert of(tmp_path, stereo(x, x))["loudness"]["status"] == status


@pytest.mark.parametrize(
    ("target", "below", "reasons"),
    [(-14, 0.9, None), (-14, 1.1, ["quiet"]), (-16, 0.9, None), (-16, 1.1, ["quiet"]),
     (None, 20, None), (-14, -3, None)],
)  # fmt: skip
def test_a_song_quieter_than_its_target_warns_and_says_so(
    tmp_path: Path, target: float | None, below: float, reasons: list[str] | None
) -> None:
    """A tone of 997 Hz in both channels at a peak of p dBFS reads p LUFS (BS.1770)."""
    x = tone(997, 3, amp=10 ** (((target or -14) - below) / 20))
    loudness = at_target(tmp_path, stereo(x, x), target)["loudness"]
    assert loudness["status"] == ("warning" if reasons else "pass")
    assert loudness.get("reasons") == reasons


def test_a_peak_that_is_too_high_is_told_apart_from_a_quiet_song(tmp_path: Path) -> None:
    x = tone(997, 6, amp=0.02)
    x[SR : SR + 200] = 0.95 * np.sin(np.pi * np.arange(200) / 200)
    assert at_target(tmp_path, stereo(x, x), -14)["loudness"]["reasons"] == ["peak", "quiet"]
    assert at_target(tmp_path, stereo(x, x), None)["loudness"]["reasons"] == ["peak"]


def test_silence_is_not_quieter_than_its_target(tmp_path: Path) -> None:
    assert at_target(tmp_path, np.zeros((SR, 2)), -14)["loudness"]["status"] == "pass"


def test_anti_phase_warns_on_stereo_phase_and_says_where(tmp_path: Path) -> None:
    left, right = tone(400, 6), tone(400, 6)
    right[2 * SR : 3 * SR] *= -1
    phase = of(tmp_path, stereo(left, right))["stereo-phase"]
    assert phase["status"] == "warning"
    assert values(phase)["worst"] == pytest.approx(-1, abs=0.001)
    assert len(phase["ranges"]) == 1
    # Windows of 400 ms that are mostly anti-phase: half a window more at most on either side.
    assert phase["ranges"][0] == pytest.approx([2, 3], abs=0.2)


def test_near_silence_and_a_hard_panned_sound_are_not_phase_problems(tmp_path: Path) -> None:
    """The dither of a quiet passage is unrelated left and right: a coin toss, not a problem."""
    rng = np.random.default_rng(3)
    hiss = rng.normal(0, 1e-6, (3 * SR, 2))
    sound = np.repeat(tone(300, 3)[:, None], 2, axis=1)
    panned = stereo(tone(300, 3), rng.normal(0, 1e-6, 3 * SR))
    phase = of(tmp_path, np.concatenate([sound, hiss, panned]))["stereo-phase"]
    assert phase["status"] == "pass"
    assert values(phase)["worst"] >= 0


@pytest.mark.parametrize(
    ("degrees", "loss", "status"), [(0, 0, "pass"), (80, 2.32, "pass"), (100, 3.84, "warning")]
)
def test_low_end_that_cancels_in_mono_warns(
    tmp_path: Path, degrees: float, loss: float, status: str
) -> None:
    """Two tones `d` degrees apart sum to cos(d/2) of their level."""
    x = stereo(tone(60, 4), tone(60, 4, phase=np.radians(degrees)))
    low = of(tmp_path, x)["mono-low-end"]
    assert values(low)["lossDb"] == pytest.approx(loss, abs=0.02)
    assert low["status"] == status


def test_low_end_that_is_gone_in_mono_is_still_a_number(tmp_path: Path) -> None:
    low = of(tmp_path, stereo(tone(60), -tone(60)))["mono-low-end"]
    assert low["status"] == "warning"
    assert values(low)["lossDb"] == 100


def test_highs_that_cancel_are_not_a_low_end_problem(tmp_path: Path) -> None:
    bass, lead = tone(60), tone(3000)
    assert of(tmp_path, stereo(bass + lead, bass - lead))["mono-low-end"]["status"] == "pass"


def test_silence_has_nothing_to_measure_and_nothing_to_warn_about(tmp_path: Path) -> None:
    checks = of(tmp_path, np.zeros((SR, 2)))
    assert {c["status"] for c in checks.values()} == {"pass"}
    assert values(checks["loudness"]) == {
        "lufsI": None,
        "truePeakDbtp": None,
        "reductionDb": None,
    }
    assert values(checks["stereo-phase"]) == {"mean": None, "worst": None}
    assert values(checks["mono-low-end"]) == {"lossDb": None}
    assert values(checks["clipping"]) == {"overs": 0}


def test_it_tells_how_much_the_limiter_turns_the_song_down(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", music(8, SR))
    doc = document([track("a", "stems/a.wav")])
    found = []
    for target in (-16, -14, None):
        # Warm as first released: the newest one leaves this signal under the ceiling at -16.
        first = MASTER_PRESETS["warm"][0]["settings"]
        doc["master"] = {**effective(None), **first, "shelves": None, "loudnessTarget": target}
        del doc["master"]["shelves"]
        out = tmp_path / "out.wav"
        call("render.finished", doc=doc, projectDir=str(tmp_path), out=str(out))
        found.append(values(by_id(check(tmp_path, out, doc))["loudness"])["reductionDb"])
    assert found[1] - found[0] == pytest.approx(2, abs=0.3)  # 2 dB louder, the same ceiling
    assert found[0] > 0
    doc["tracks"][0]["faderDb"] = -30
    call("render.finished", doc=doc, projectDir=str(tmp_path), out=str(out))
    assert values(by_id(check(tmp_path, out, doc))["loudness"])["reductionDb"] == 0


# --- Clipping -------------------------------------------------------------------------------


def _runs(over: np.ndarray) -> list[tuple[int, int]]:
    edges = np.flatnonzero(np.diff(np.concatenate([[0], over.astype(int), [0]])))
    return [(int(a), int(b)) for a, b in edges.reshape(-1, 2)]


def test_every_over_of_a_clipped_song_is_listed(tmp_path: Path) -> None:
    x = np.repeat(tone(50, 12, amp=0.3)[:, None], 2, axis=1)
    # Three bursts that clip on some of their half waves; the last only on the right, and one
    # lies across the 5-second mark, where the file is read in two parts.
    for at, channels in ((1.0, (0, 1)), (4.98, (0, 1)), (9.0, (1,))):
        a, n = round(at * SR), round(0.06 * SR)
        for c in channels:
            x[a : a + n, c] = 1.6 * np.sin(2 * np.pi * 50 * np.arange(n) / SR)
    x = np.clip(x, -1, 1)
    clipping = of(tmp_path, x)["clipping"]
    expected = _runs((np.abs(x) >= 1 - 2**-23).any(axis=1))
    assert len(expected) == 18
    assert clipping["status"] == "warning"
    assert values(clipping) == {"overs": len(expected)}
    # The curve around a clipped stretch goes over a little sooner and later than its samples.
    got = np.array(clipping["ranges"]) * SR
    assert np.abs(got - np.array(expected)).max() <= 3


def test_an_over_between_the_samples_counts(tmp_path: Path) -> None:
    """A tone at a quarter of the rate, sampled at 45 degrees: every sample is 3 dB under the
    top of the wave."""
    x = np.zeros(2 * SR)
    a, b = SR, SR + SR // 10
    n = np.arange(b - a)
    fade = np.minimum(1, np.minimum(n, n[::-1]) / 1000)
    x[a:b] = 1.3 * fade * np.sin(np.pi / 2 * n + np.pi / 4)
    assert np.abs(x).max() < 0.95
    clipping = of(tmp_path, stereo(x, x))["clipping"]
    assert clipping["status"] == "warning"
    assert all(1.0 <= s < e <= 1.11 for s, e in clipping["ranges"]), clipping["ranges"]


# --- The drum loop --------------------------------------------------------------------------

SONG_SEC = 40.0
START = 1.0


def hybrid(
    tmp_path: Path, placed: float = START, polarity: float = 1.0, **over: Any
) -> dict[str, Any]:
    """A song whose guide starts at `START`, with a loop of the same groove placed at `placed`
    and a `no_drums` that has the same kick in it."""
    guide = groove(BAR_PATTERN, BPM, 14, start_sec=START, total_sec=SONG_SEC, seed=2)
    write(tmp_path, "stems/drums.wav", guide)
    write(tmp_path, "stems/no_drums.wav", 0.4 * guide + 0.02 * noise(4, len(guide)))
    write(tmp_path, "layers/loop.wav", polarity * groove(BAR_PATTERN, BPM, 2, seed=1))
    drum_loop = {
        "guideTrackId": "drums.guide",
        "align": None,
        "nudgeMs": 0,
        "seam": {"mode": "fade", "samples": 220},
    }
    loop = track(
        "loop", "layers/loop.wav", kind="aux", loop={"enabled": True}, offsetSec=placed,
        drumLoop=drum_loop,
    )  # fmt: skip
    tracks = [
        track("no_drums", "stems/no_drums.wav"),
        track("drums.guide", "stems/drums.wav", mute=True),
        {**loop, **over},
    ]
    doc = document(tracks, SONG_SEC)
    doc["bpm"] = {"value": BPM, "source": "user", "firstBeatSec": START}
    doc["hybridBus"] = bus(["no_drums", "loop"], keyTrackId="loop")
    sf.write(tmp_path / "master.wav", music(2) * 0.5, SR, subtype="PCM_24")
    return doc


def checks_of(tmp_path: Path, doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return by_id(check(tmp_path, tmp_path / "master.wav", doc))


@pytest.mark.parametrize(
    ("late_ms", "status"),
    [(0, "pass"), (4, "pass"), (-4, "pass"), (7, "warning"), (-9, "warning"), (90, "warning")],
)
def test_the_lag_between_the_loop_and_the_guide(
    tmp_path: Path, late_ms: float, status: str
) -> None:
    checks = checks_of(tmp_path, hybrid(tmp_path, START + late_ms / 1000))
    assert list(checks) == ["loudness", "stereo-phase", "mono-low-end", *LOOP_CHECKS, "clipping"]
    timing = checks["loop-timing"]
    assert (timing["measured"], timing["status"]) == ("mix", status)
    assert values(timing)["lagMs"] == pytest.approx(abs(late_ms), abs=0.8)
    if status == "warning":  # eight bars from where the loop comes in
        start = START + late_ms / 1000
        assert timing["ranges"] == [pytest.approx([start, start + 8 * BAR], abs=0.001)]


def test_a_loop_a_whole_bar_later_is_on_time(tmp_path: Path) -> None:
    timing = checks_of(tmp_path, hybrid(tmp_path, START + 3 * BAR))["loop-timing"]
    assert timing["status"] == "pass"


def test_the_low_band_correlation_matches_numpy_and_a_flipped_loop_warns(tmp_path: Path) -> None:
    found = {}
    for polarity in (1.0, -1.0):
        doc = hybrid(tmp_path, polarity=polarity)
        phase = checks_of(tmp_path, doc)["loop-phase"]
        assert phase["measured"] == "mix"
        found[polarity] = values(phase)["correlation"]
        assert phase["status"] == ("pass" if polarity > 0 else "warning")
        others = sf.read(tmp_path / "stems/no_drums.wav")[0]
        period = sf.read(tmp_path / "layers/loop.wav")[0]
        placed = np.zeros_like(others)
        at = round(START * SR)
        placed[at:] = np.tile(period, (10, 1))[: len(others) - at]
        a, b = (low_band(low_10(x))[at:] for x in (placed, others))
        expected = np.sum(a * b) / np.sqrt(np.sum(a**2) * np.sum(b**2))
        assert found[polarity] == pytest.approx(expected, abs=0.002)
    assert found[-1.0] == pytest.approx(-found[1.0], abs=0.001)
    assert found[1.0] > 0.5


def low_10(x: np.ndarray) -> np.ndarray:
    """The 10 Hz high-pass that is in every strip (§4.4.2)."""
    return sosfilt(butter(2, 10, "highpass", fs=SR, output="sos"), x, axis=0)


OTHER_PATTERN = [(0.6, "snare", 0.9), (1.45, "kick", 0.8), (1.7, "kick", 0.5), (3.3, "snare", 1.0)]


def unlike(tmp_path: Path, polarity: float = 1.0) -> dict[str, Any]:
    """The song with a loop whose groove has little in common with the guide's."""
    doc = hybrid(tmp_path)
    write(tmp_path, "layers/loop.wav", polarity * groove(OTHER_PATTERN, BPM, 2, seed=5))
    return doc


def test_a_loop_unlike_the_old_drums_cannot_be_judged(tmp_path: Path) -> None:
    for polarity in (1.0, -1.0):
        checks = checks_of(tmp_path, unlike(tmp_path, polarity))
        assert {checks[name]["status"] for name in LOOP_CHECKS} == {"unsure"}
        assert not any("ranges" in checks[name] for name in LOOP_CHECKS)


def test_a_loop_placed_by_hand_gets_its_numbers_and_no_verdict(tmp_path: Path) -> None:
    by_hand = {"lagSec": 1.0, "confidence": 0.1, "method": "manual", "alternatives": []}
    late, flipped, other = hybrid(tmp_path, START + 0.09), None, None
    for polarity, doc in ((1.0, late), (-1.0, flipped), (1.0, other)):
        doc = doc or hybrid(tmp_path, polarity=polarity)
        doc["tracks"][2]["drumLoop"]["align"] = by_hand
        checks = checks_of(tmp_path, doc)
        for name in LOOP_CHECKS:
            assert checks[name]["status"] == "info"
            assert "ranges" not in checks[name]
            assert all(v is not None for v in values(checks[name]).values())


def test_a_loop_that_auto_align_placed_is_judged(tmp_path: Path) -> None:
    doc = hybrid(tmp_path, START + 0.02)
    doc["tracks"][2]["drumLoop"]["align"] = {
        "lagSec": 1.0, "confidence": 0.9, "method": "auto", "alternatives": [1.0],
    }  # fmt: skip
    assert checks_of(tmp_path, doc)["loop-timing"]["status"] == "warning"


@pytest.mark.parametrize("late_ms", [-4.5, 4.5])
def test_a_loop_a_little_off_is_not_taken_for_a_flipped_one(tmp_path: Path, late_ms: float) -> None:
    checks = checks_of(tmp_path, hybrid(tmp_path, START + late_ms / 1000))
    assert checks["loop-phase"]["status"] == "pass"


def test_the_phase_of_a_loop_that_is_not_on_time_is_not_judged(tmp_path: Path) -> None:
    """Half a wave late looks like a flip: the timing comes first."""
    checks = checks_of(tmp_path, hybrid(tmp_path, START + 0.009))
    assert values(checks["loop-phase"])["correlation"] < -0.5
    assert (checks["loop-timing"]["status"], checks["loop-phase"]["status"]) == (
        "warning", "unsure",
    )  # fmt: skip


def test_there_are_no_loop_checks_without_a_loop_that_is_heard(tmp_path: Path) -> None:
    assert list(checks_of(tmp_path, hybrid(tmp_path, mute=True))) == MASTER_CHECKS
    plain_layer = hybrid(tmp_path)
    del plain_layer["tracks"][2]["drumLoop"]
    assert list(checks_of(tmp_path, plain_layer)) == MASTER_CHECKS


def test_a_loop_that_cannot_be_compared_has_no_values_and_no_verdict(tmp_path: Path) -> None:
    doc = hybrid(tmp_path)
    write(tmp_path, "stems/drums.wav", np.zeros((SR, 2), dtype="float32"))
    doc["tracks"][0]["mute"] = True  # nothing else is heard
    checks = checks_of(tmp_path, doc)
    for name, value in (("loop-timing", "lagMs"), ("loop-phase", "correlation")):
        assert values(checks[name]) == {value: None}
        assert checks[name]["status"] == "unsure"


def test_the_check_hears_the_inserts_as_the_render_does(tmp_path: Path) -> None:
    """Its saturation is not oversampled; under 150 Hz that must not show."""
    doc = hybrid(tmp_path)
    sat = {"enabled": True, "driveDb": 6, "mixPct": 60}
    tone_module = {"enabled": True, "lowGainDb": 3, "highGainDb": 3}
    inserts = {i: {"sat": sat, "tone": tone_module} for i in ("no_drums", "loop")}
    doc["hybridBus"]["inserts"] = inserts
    checked = values(checks_of(tmp_path, doc)["loop-phase"])["correlation"]
    alone = []
    for name in ("loop", "no_drums"):
        solo = json.loads(json.dumps(doc))
        for t in solo["tracks"]:
            t["solo"] = t["id"] == name
        out = tmp_path / f"{name}.wav"
        call("render.mix", doc=solo, projectDir=str(tmp_path), out=str(out))
        alone.append(low_band(sf.read(out)[0])[round(START * SR) :])
    a, b = alone
    expected = np.sum(a * b) / np.sqrt(np.sum(a**2) * np.sum(b**2))
    assert checked == pytest.approx(expected, abs=0.001)


def test_without_a_bus_the_loop_is_compared_with_every_other_track(tmp_path: Path) -> None:
    doc = hybrid(tmp_path, polarity=-1.0)
    with_bus = checks_of(tmp_path, doc)["loop-phase"]
    doc["hybridBus"] = None
    without = checks_of(tmp_path, doc)["loop-phase"]
    assert without["status"] == "warning"
    assert values(without)["correlation"] == pytest.approx(
        values(with_bus)["correlation"], abs=0.002
    )


# --- The whole answer -----------------------------------------------------------------------


def test_two_runs_give_the_same_answer_to_the_last_bit(tmp_path: Path) -> None:
    doc = hybrid(tmp_path, START + 0.007)
    params = {"wav": str(tmp_path / "master.wav"), "doc": doc, "projectDir": str(tmp_path)}
    here = check(tmp_path, tmp_path / "master.wav", doc)
    script = (
        "import json,sys\nfrom dubwren_engine.mix_check import mix_check\n"
        "print(json.dumps(mix_check(json.load(sys.stdin))))"
    )
    fresh = subprocess.run(
        [sys.executable, "-c", script], input=json.dumps(params), capture_output=True, text=True,
        check=True,
    )  # fmt: skip
    assert json.loads(fresh.stdout) == here
    assert "score" not in fresh.stdout


def test_the_mix_going_over_does_not_count_when_the_master_is_clean(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", music(6))
    doc = document([track("a", "stems/a.wav", faderDb=6)], 6)
    mix, master = tmp_path / "mix.wav", tmp_path / "master.wav"
    common = {"doc": doc, "projectDir": str(tmp_path)}
    call("render.mix", out=str(mix), **common)
    call("render.master", out=str(master), sampleRate=SR, **common)
    assert np.abs(sf.read(mix)[0]).max() > 1
    clipping = by_id(check(tmp_path, master, doc))["clipping"]
    assert (clipping["status"], values(clipping)) == ("pass", {"overs": 0})


class OneAtATime:
    """An executor that runs each job where it is submitted."""

    def __init__(self, **_: Any) -> None:
        pass

    def __enter__(self) -> "OneAtATime":
        return self

    def __exit__(self, *_: object) -> None:
        pass

    def submit(self, work: Callable[..., Any], *args: Any) -> Future[Any]:
        done: Future[Any] = Future()
        done.set_result(work(*args))
        return done


def test_a_song_twice_as_long_needs_no_more_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # In parallel, the peak is the sum of whatever happens to overlap, which differs by 15% from
    # run to run. One at a time it is the same every run, and each part has its own bound, so that
    # a small one cannot grow unseen behind a big one.
    monkeypatch.setattr(mix_check, "ThreadPoolExecutor", OneAtATime)
    doc = hybrid(tmp_path)
    pad = sf.read(tmp_path / "stems/no_drums.wav", dtype="float32")[0]
    peaks = []
    for times in (2, 4):
        song = np.tile(pad, (times, 1))
        write(tmp_path, "stems/no_drums.wav", song)
        write(tmp_path, "stems/drums.wav", np.zeros_like(song))
        sf.write(tmp_path / "master.wav", song * 0.5, SR, subtype="PCM_24")
        read = mix_check.checked_document(doc)
        loop = mix_check._drum_loop(read)
        assert loop is not None
        parts: list[Callable[[], object]] = [
            lambda: checks_of(tmp_path, doc),
            partial(mix_check._loop_residual, tmp_path, read, loop),
            partial(mix_check._loop_correlation, tmp_path, read, loop),
            lambda: mix_check._master_checks(tmp_path / "master.wav", -14.0, None),
        ]
        peaks.append([peak_mb(part) for part in parts])
    for short, long in zip(*peaks, strict=True):
        assert long < 1.1 * short


def render_id(project: Path, doc: dict[str, Any]) -> str:
    response = call("analyze.mixCheckId", doc=doc, projectDir=str(project))
    assert "result" in response, response
    return response["result"]["renderId"]


def test_the_render_id_changes_with_what_is_heard_or_compared_and_with_nothing_else(
    tmp_path: Path,
) -> None:
    doc = hybrid(tmp_path)
    before = render_id(tmp_path, doc)
    assert check(tmp_path, tmp_path / "master.wav", doc)["renderId"] == before

    renamed = json.loads(json.dumps(doc))
    renamed["name"], renamed["tracks"][0]["name"] = "Other", "Other"
    renamed["export"] = {"title": "T", "artist": "A"}
    assert render_id(tmp_path, renamed) == before

    louder, retimed = json.loads(json.dumps(doc)), json.loads(json.dumps(doc))
    louder["tracks"][0]["faderDb"] = -1
    retimed["bpm"]["value"] = BPM + 1
    assert before not in (render_id(tmp_path, louder), render_id(tmp_path, retimed))

    # The guide is muted, so the render does not depend on it, but the timing check does.
    write(tmp_path, "stems/drums.wav", noise(9, round(SONG_SEC * SR)))
    assert render_id(tmp_path, doc) != before


def test_a_missing_or_mono_file_is_refused_in_words(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", noise(1))
    doc = document([track("a", "stems/a.wav")])
    write(tmp_path, "mono.wav", noise(1, channels=1))
    for name in ("gone.wav", "mono.wav"):
        response = call(
            "analyze.mixCheck", wav=str(tmp_path / name), doc=doc, projectDir=str(tmp_path)
        )
        assert name in response["error"]["message"]
