"""`render.master` (SPEC §4.7.1 steps 6-10, §4.7.4); its meters are checked against ffmpeg's."""

import re
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, document, noise, peak_mb, track, write
from scipy.signal import butter, lfilter, resample_poly
from test_hybrid_bus import bus
from wav_chunks import chunk_ids

from dubwren_engine import loop_seam, notify, render_master, render_mix
from dubwren_engine.master_presets import MASTER_PRESETS
from dubwren_engine.meters import LoudnessMeter, PeakMeter
from dubwren_engine.polyphase import Polyphase, resampled

REPO = Path(__file__).parents[2]
SECONDS = 12
RATES = [44_100, 48_000]


def master(sound: str = "warm", target: int | None = -14, **over: Any) -> dict[str, Any]:
    newest = MASTER_PRESETS[sound][-1]
    return {
        **newest["settings"],
        "presetId": sound,
        "presetVersion": newest["version"],
        "loudnessTarget": target,
        **over,
    }


def plain(target: int | None = None) -> dict[str, Any]:
    """Every module of the colour off: only the finishing is left."""
    chain = master("safe", target)
    for name in ("saturation", "wowFlutter", "stereo", "gainDrift"):
        chain[name] = {**chain[name], "enabled": False}
    return chain


def music(seconds: float, sr: int = SR, seed: int = 1) -> np.ndarray:
    """Beats over a bass and a moving noise band: loud and quiet passages, transients, treble."""
    n = round(seconds * sr)
    t = np.arange(n) / sr
    rng = np.random.default_rng(seed)
    beat = np.exp(-(t % 0.5) / 0.04) * np.sin(2 * np.pi * 70 * (t % 0.5))
    hats = np.exp(-((t + 0.25) % 0.5) / 0.02)[:, None] * rng.normal(0, 0.25, (n, 2))
    bass = 0.2 * np.sin(2 * np.pi * 55 * t)
    level = 0.25 + 0.75 * (np.sin(2 * np.pi * t / 7) > -0.3)
    x = ((0.6 * beat + bass)[:, None] + hats) * level[:, None] * [[1.0, 0.8]]
    return lfilter(*butter(2, 16_000, fs=sr), x, axis=0).astype("float32")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "stems/a.wav", music(SECONDS))
    write(tmp_path, "stems/b.wav", music(SECONDS, seed=2) * 0.5)
    return tmp_path


def song(chain: dict[str, Any] | None, **over: Any) -> dict[str, Any]:
    tracks = [track("a", "stems/a.wav"), track("b", "stems/b.wav", pan=0.4)]
    return {**document(tracks, SECONDS), "master": chain, **over}


def run(
    project: Path, doc: dict[str, Any], sr: int = SR, name: str = "m.wav", **params: Any
) -> tuple[dict[str, Any], np.ndarray]:
    out = project / "renders" / name
    response = call(
        "render.master", doc=doc, projectDir=str(project), out=str(out), sampleRate=sr, **params
    )
    assert "result" in response, response
    data, rate = sf.read(out, dtype="float64", always_2d=True)
    result = response["result"]
    assert (rate, result["path"]) == (sr, str(out))
    assert result["durationSec"] == pytest.approx(len(data) / sr)
    return result, data


def ffmpeg(wav: Path) -> dict[str, float]:
    """`ebur128`'s integrated loudness, loudness range and true peak, to a tenth."""
    binary = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))[0]
    run = subprocess.run(
        [binary, "-nostdin", "-i", wav, "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    summary = run.stderr[run.stderr.rindex("Summary:") :]
    found = {
        key: re.search(rf"\b{name}:\s+(-?[\d.]+)", summary)
        for key, name in (("lufsI", "I"), ("lra", "LRA"), ("truePeakDbtp", "Peak"))
    }
    return {key: float(m.group(1)) for key, m in found.items() if m}


def agrees(result: dict[str, Any], wav: Path) -> dict[str, float]:
    """ffmpeg prints tenths, so half of one is its rounding."""
    theirs = ffmpeg(wav)
    assert result["lufsI"] == pytest.approx(theirs["lufsI"], abs=0.1)
    assert result["lra"] == pytest.approx(theirs["lra"], abs=0.5)
    # In a fierce treble no two meters agree; ours may read higher, never lower.
    assert result["truePeakDbtp"] >= theirs["truePeakDbtp"] - 0.1
    return theirs


# --- Meters and resampling ------------------------------------------------------------------


@pytest.mark.parametrize("sr", RATES)
def test_the_meters_agree_with_ffmpeg_whatever_the_block_size(tmp_path: Path, sr: int) -> None:
    x = music(40, sr) * 0.7
    write(tmp_path, "x.wav", x, sr)
    found = []
    for block in (1000, 77_777, len(x)):
        loudness, peak = LoudnessMeter(sr), PeakMeter()
        for i in range(0, len(x), block):
            loudness.add(x[i : i + block])
            peak.add(x[i : i + block])
        found.append((loudness.integrated(), loudness.range(), peak.dbtp()))
    for other in found[1:]:
        assert other == pytest.approx(found[0], abs=1e-6)
    theirs = agrees(
        dict(zip(("lufsI", "lra", "truePeakDbtp"), found[0], strict=True)), tmp_path / "x.wav"
    )
    assert found[0][2] == pytest.approx(theirs["truePeakDbtp"], abs=0.1)


def test_silence_and_a_blip_have_no_loudness() -> None:
    for frames in (SR, 100):
        loudness, peak = LoudnessMeter(SR), PeakMeter()
        loudness.add(np.zeros((frames, 2), "float32"))
        peak.add(np.zeros((frames, 2), "float32"))
        assert (loudness.integrated(), loudness.range(), peak.dbtp()) == (None, None, None)


def test_resampling_in_blocks_has_the_bits_of_resampling_in_one_piece() -> None:
    x = noise(1, 100_000)
    for sizes in ([100_000], [1] * 50 + [99_950], [30_000, 7, 69_993]):
        cuts = np.cumsum([0, *sizes])
        blocks = [x[a:b] for a, b in zip(cuts, cuts[1:], strict=False)]
        same_as_scipy = np.concatenate(list(resampled(blocks, Polyphase(SR, 48_000))))
        assert np.array_equal(same_as_scipy, resample_poly(x, 160, 147, axis=0))


def test_the_export_filter_keeps_the_treble_and_stops_the_images() -> None:
    t = np.arange(SR) / SR
    for hz in (1000, 15_000, 19_500):
        x = np.sin(2 * np.pi * hz * t)[:, None]
        y = np.concatenate(list(resampled([x], render_master.to_rate(48_000))))[4800:-4800, 0]
        want = np.sin(2 * np.pi * hz * (np.arange(len(y)) + 4800) / 48_000)
        assert np.abs(y - want).max() < 1e-4, hz  # -80 dB: level, place, and nothing else in it


# --- The finished song ----------------------------------------------------------------------


@pytest.mark.parametrize("sr", RATES)
@pytest.mark.parametrize("sound", ["safe", "warm", "vintage"])
def test_a_finished_song_is_at_its_loudness_and_under_the_ceiling(
    project: Path, sound: str, sr: int
) -> None:
    result, data = run(project, song(master(sound)), sr)

    theirs = agrees(result, Path(result["path"]))
    assert theirs["truePeakDbtp"] <= -1.0 and result["truePeakDbtp"] <= -1.0
    assert -15 < result["lufsI"] < -13.8  # the limiter may take a little off the target
    assert len(data) == SECONDS * sr
    assert chunk_ids(Path(result["path"])) == ["fmt ", "data"]
    assert sf.info(result["path"]).subtype == "PCM_24"
    assert result["renderMs"] > 0


@pytest.mark.parametrize("sr", RATES)
def test_a_hot_mix_stays_under_the_ceiling(tmp_path: Path, sr: int) -> None:
    """+12 dB over full scale, with clicks and a tone whose peaks lie between the samples."""
    t = np.arange(6 * SR) / SR
    x = music(6) * 4 + 0.8 * np.sin(2 * np.pi * SR / 4 * t + np.pi / 4)[:, None]
    x[:: SR // 3] = 5.0
    write(tmp_path, "stems/a.wav", x.astype("float32"))
    doc = {**document([track("a", "stems/a.wav")], 6), "master": plain()}

    result, _ = run(tmp_path, doc, sr)

    assert agrees(result, Path(result["path"]))["truePeakDbtp"] <= -1.0


def bright(kind: str) -> np.ndarray:
    """Sounds with energy right up to 22 kHz, where true-peak meters differ most."""
    n = 6 * SR
    t, rng = np.arange(n) / SR, np.random.default_rng(1)
    if kind == "clicks":
        x = np.zeros(n)
        x[1000::5000], x[1001::5000] = 1.6, -1.6
    elif kind == "noise":
        x = rng.uniform(-1.4, 1.4, n)
    else:
        x = np.exp(-((t + 0.25) % 0.5) / 0.02) * rng.normal(0, 0.5, n)
    return np.stack([x, 0.9 * x], axis=1).astype("float32")


@pytest.mark.parametrize("sr", RATES)
@pytest.mark.parametrize("chain", [plain(), master("warm")], ids=["no colour", "warm"])
@pytest.mark.parametrize("kind", ["clicks", "noise", "hats"])
def test_treble_up_to_the_top_stays_under_the_ceiling(
    tmp_path: Path, kind: str, chain: dict[str, Any], sr: int
) -> None:
    write(tmp_path, "stems/a.wav", bright(kind))
    doc = {**document([track("a", "stems/a.wav")], 6), "master": chain}

    result, _ = run(tmp_path, doc, sr)

    assert ffmpeg(Path(result["path"]))["truePeakDbtp"] <= -1.0


def test_a_range_cut_at_a_crest_reports_no_peak_that_is_not_there(tmp_path: Path) -> None:
    t = np.arange(4 * SR) / SR
    write(tmp_path, "stems/a.wav", np.sin(2 * np.pi * 50 * t)[:, None].astype("float32") * [[1, 1]])
    doc = {**document([track("a", "stems/a.wav")], 4), "master": plain()}
    result, data = run(tmp_path, doc, range={"startSec": 1.005, "endSec": 3.015})
    assert abs(data[0, 0]) > 0.8
    assert result["truePeakDbtp"] <= -1.0


def test_a_muted_track_whose_file_is_gone_is_in_no_ones_way(project: Path) -> None:
    doc = song(master())
    gone = track("gone", "layers/gone.wav", kind="aux", mute=True)
    run(project, {**doc, "tracks": [*doc["tracks"], gone]})


@pytest.mark.parametrize("target", [-16, -14])
def test_without_the_limiter_at_work_the_target_is_met_exactly(project: Path, target: int) -> None:
    write(project, "stems/a.wav", music(SECONDS) * 0.05)
    steady = noise(3, SECONDS * SR) * 0.3
    write(project, "stems/b.wav", steady)
    result, _ = run(project, song(plain(target)))
    assert result["lufsI"] == pytest.approx(target, abs=0.02)


def test_as_it_is_leaves_a_mix_under_the_ceiling_alone(project: Path) -> None:
    for name in ("a", "b"):
        write(project, f"stems/{name}.wav", music(SECONDS) * 0.4)
    doc = song(plain())
    out = project / "mix.wav"
    call("render.mix", doc=doc, projectDir=str(project), out=str(out))
    mix = sf.read(out)[0] * 1.0
    assert np.abs(mix).max() < 0.85
    _, data = run(project, doc)
    assert np.abs(data - mix).max() < 3 / 2**23  # the dither and the rounding


def test_a_song_that_was_never_mastered_is_warm_at_14(project: Path) -> None:
    never, a = run(project, song(None))
    warm, b = run(project, song(master("warm")))
    assert np.array_equal(a, b) and never["lufsI"] == warm["lufsI"]


@pytest.mark.parametrize("sr", RATES)
def test_the_same_song_gives_the_same_file(project: Path, sr: int) -> None:
    first = Path(run(project, song(master()), sr)[0]["path"]).read_bytes()
    for cached in (project / "cache/master").iterdir():
        cached.unlink()
    assert Path(run(project, song(master()), sr)[0]["path"]).read_bytes() == first


@pytest.mark.parametrize("sr", RATES)
@pytest.mark.parametrize("measured_before", [False, True])
def test_a_range_is_that_part_of_the_whole_song(
    project: Path, monkeypatch: pytest.MonkeyPatch, sr: int, measured_before: bool
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", SR)
    hybrid = bus(["a"])
    hybrid["room"] = {**hybrid["room"], "enabled": True, "sends": {"a": -10}}
    doc = song(master("vintage"), hybridBus=hybrid)
    part = {"startSec": 2.5, "endSec": 5.75}
    if measured_before:
        _, whole = run(project, doc, sr)
        result, data = run(project, doc, sr, "part.wav", range=part)
    else:
        result, data = run(project, doc, sr, "part.wav", range=part)
        _, whole = run(project, doc, sr)
    assert np.array_equal(data, whole[round(2.5 * sr) : round(5.75 * sr)])
    # What it reports is the file it wrote. (ffmpeg's range counts windows that are not full yet,
    # which decides the value of so short a file.)
    theirs = ffmpeg(Path(result["path"]))
    assert result["lufsI"] == pytest.approx(theirs["lufsI"], abs=0.1)
    assert result["truePeakDbtp"] == pytest.approx(theirs["truePeakDbtp"], abs=0.1)


def test_the_song_is_measured_once_and_again_after_a_change(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    measured: list[int] = []
    measure = render_master._measure

    def spy(*args: Any) -> Any:
        measured.append(1)
        return measure(*args)

    monkeypatch.setattr(render_master, "_measure", spy)

    def renders(doc: dict[str, Any], sr: int = SR) -> int:
        before = len(measured)
        run(project, doc, sr)
        return len(measured) - before

    doc = song(master())
    assert [renders(doc), renders(doc)] == [1, 0]
    renamed = song(master(), name="Other", view={**doc["view"], "showLoudnessLane": True})
    renamed["tracks"][0]["name"] = "Drums"
    assert renders(renamed) == 0
    louder = song(master())
    louder["tracks"][0]["faderDb"] = -1
    assert [renders(louder), renders(song(master(target=-16))), renders(doc, 48_000)] == [1, 1, 1]
    write(project, "stems/a.wav", music(SECONDS, seed=5))
    assert renders(doc) == 1


def test_a_peak_of_exactly_full_scale_is_not_silence() -> None:
    peak = PeakMeter()
    peak.add(np.array([[0.0, 0.0]] * 40 + [[1.0, 0.0]] + [[0.0, 0.0]] * 40, "float32"))
    assert peak.dbtp() == 0.0


def test_a_ceiling_that_the_first_pass_misses_is_met_by_the_next(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A limiter that lands 0.3 dB too high: the verify pass sees it and aims lower."""
    limiter, aimed = render_master.dsp_kernels.Limiter, []

    def misses(rate: float, ceiling_db: float, release_ms: float) -> Any:
        aimed.append(ceiling_db)
        return limiter(rate, ceiling_db + 0.3, release_ms)

    monkeypatch.setattr(render_master.dsp_kernels, "Limiter", misses)
    result, _ = run(project, song(master()))
    assert len(aimed) == 3 and aimed[1] < aimed[0] and aimed[2] == aimed[1]
    assert ffmpeg(Path(result["path"]))["truePeakDbtp"] <= -1.0


def test_silence_renders_and_has_no_loudness(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", np.zeros((SR, 2), "float32"))
    result, _ = run(tmp_path, {**document([track("a", "stems/a.wav")]), "master": master()})
    assert result["lufsI"] is None and result["lra"] is None


def test_progress_goes_up_in_steps_of_5_percent(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", SR // 2)
    seen: list[float] = []
    notify.set_sink(lambda message: seen.append(message["params"]["fraction"]))
    try:
        run(project, song(master()))
    finally:
        notify.set_sink(None)
    assert seen == sorted(set(seen)) and seen[-1] == 1.0
    assert all(abs(20 * f - round(20 * f)) < 1e-9 for f in seen)
    assert len(seen) == 20, "a first render of a song this long reports every step"


def test_a_wrong_request_is_refused(project: Path) -> None:
    base = {"doc": song(None), "projectDir": str(project), "out": str(project / "x.wav")}
    assert "error" in call("render.master", **base)  # no sample rate
    assert "error" in call("render.master", **base, sampleRate=96_000)
    outside = {"startSec": 50, "endSec": 60}
    assert "error" in call("render.master", **base, sampleRate=SR, range=outside)
    assert not (project / "x.wav").exists()


def test_a_render_that_fails_leaves_no_file(project: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def breaks(*_args: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(render_master.WavWriter, "write", breaks)
    out = project / "out/x.wav"
    response = call(
        "render.master", doc=song(None), projectDir=str(project), out=str(out), sampleRate=SR
    )
    assert "error" in response
    assert list(out.parent.iterdir()) == []


@pytest.mark.parametrize("sr", RATES)
def test_a_longer_song_needs_no_more_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sr: int
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", SR)
    monkeypatch.setattr(loop_seam, "BLOCK", SR)
    monkeypatch.setattr(render_mix, "_WORKERS", 1)
    peaks = []
    for seconds in (5, 5, 20):  # the first run also pays for imports and caches
        folder = tmp_path / f"{len(peaks)}"
        write(folder, "stems/a.wav", music(seconds))
        doc = {**document([track("a", "stems/a.wav")], seconds), "master": master("vintage")}
        params = {"doc": doc, "projectDir": str(folder), "out": str(folder / "m.wav")}
        peaks.append(peak_mb(lambda p=params: call("render.master", **p, sampleRate=sr)))
        assert (folder / "m.wav").is_file()
    assert peaks[2] < 1.1 * peaks[1], peaks
