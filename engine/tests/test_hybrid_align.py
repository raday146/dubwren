"""hybrid.align and hybrid.checkLoop (SPEC §4.8.11 steps 2-4, §4.8.14), through the JSON-RPC handler
on synthetic grooves with known offsets."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, document, track, write

from dubwren_engine import hybrid_align

BPM = 90.0
BEAT = 60 / BPM
BAR = 4 * BEAT


def _hit(kind: str, rng: np.random.Generator) -> np.ndarray:
    t = np.arange(int(SR * 0.12)) / SR
    if kind == "kick":
        return np.sin(2 * np.pi * 55 * t) * np.exp(-t * 1000 / 70)
    if kind == "snare":
        return rng.standard_normal(len(t)) * np.exp(-t * 1000 / 40)
    return rng.standard_normal(len(t)) * np.exp(-t * 1000 / 8)


# (position in beats, kind, gain): hits on a 16th grid so that no two differ by the same distance,
# which makes a shift by anything but the true lag a poor match.
BAR_PATTERN = [
    (0.0, "kick", 1.0),
    (0.25, "snare", 0.5),
    (1.0, "snare", 0.8),
    (2.25, "kick", 0.7),
    (2.75, "snare", 0.6),
]
BEAT_PATTERN = [(0.0, "kick", 1.0), (0.5, "hat", 0.3)]  # identical every beat


def render(
    pattern: list[tuple[float, str, float]],
    bpm: float,
    bars: int,
    start_sec: float = 0.0,
    total_sec: float | None = None,
    seed: int = 0,
    beats_per_period: int = 4,
) -> np.ndarray:
    """`pattern` repeated for `bars` bars from `start_sec`, as stereo float32 of `total_sec`."""
    rng = np.random.default_rng(seed)
    beat = 60 / bpm
    total = total_sec if total_sec is not None else start_sec + bars * 4 * beat
    out = np.zeros(int(round(total * SR)) + SR)
    sounds = {k: _hit(k, rng) for k in ("kick", "snare", "hat")}
    for n in range(bars * 4 // beats_per_period):
        for pos, kind, gain in pattern:
            i = int(round((start_sec + (n * beats_per_period + pos) * beat) * SR))
            if i < 0 or i >= len(out):
                continue
            hit = sounds[kind][: len(out) - i]
            out[i : i + len(hit)] += gain * hit
    out = out[: int(round(total * SR))]
    return np.stack([out, out], axis=1).astype("float32")


def project(
    tmp_path: Path,
    guide: np.ndarray,
    loop: np.ndarray,
    first_beat: float = 0.0,
    bpm: float | None = BPM,
    variant: str = "raw",
) -> tuple[dict[str, Any], Path]:
    write(tmp_path, "stems/drums.wav", guide)
    write(tmp_path, "layers/aux-1.wav", loop)
    guide_track = track("drums.guide", "stems/drums.wav", mute=True)
    if variant == "prepped":
        guide_track.update(variant="prepped", preppedFile="stems/drums.prep.wav")
    loop_track = track(
        "aux-1",
        "layers/aux-1.wav",
        kind="aux",
        trimDb=-6,
        loop={"enabled": True},
        drumLoop={
            "guideTrackId": "drums.guide",
            "align": None,
            "nudgeMs": 0,
            "seam": {"mode": "fade", "samples": 220},
        },
    )
    doc = document([guide_track, loop_track], duration_sec=len(guide) / SR)
    doc["bpm"] = {"value": bpm, "source": "user", "firstBeatSec": first_beat}
    return doc, tmp_path


def align(doc: dict[str, Any], project_dir: Path) -> dict[str, Any]:
    response = call("hybrid.align", doc=doc, projectDir=str(project_dir), trackId="aux-1")
    assert "result" in response, response
    return response["result"]


@pytest.mark.parametrize("delta", [0.030, 0.0071, -0.0123, 0.2, 0.0])
def test_a_known_offset_is_found_within_2_ms(tmp_path: Path, delta: float) -> None:
    first_beat = 1.0
    loop = render(BAR_PATTERN, BPM, 2, seed=1)
    guide = render(BAR_PATTERN, BPM, 14, start_sec=first_beat + delta, total_sec=40, seed=2)
    doc, folder = project(tmp_path, guide, loop, first_beat)
    result = align(doc, folder)
    assert result["lagSec"] == pytest.approx(first_beat + delta, abs=0.002)
    assert result["confidence"] >= 0.5
    assert result["alternatives"][0] == result["lagSec"]
    assert 1 <= len(result["alternatives"]) <= 3


def test_the_guide_is_the_file_its_variant_selects(tmp_path: Path) -> None:
    loop = render(BAR_PATTERN, BPM, 2, seed=1)
    raw = render(BAR_PATTERN, BPM, 14, start_sec=1.1, total_sec=40, seed=2)
    prepped = render(BAR_PATTERN, BPM, 14, start_sec=1.0, total_sec=40, seed=3)
    doc, folder = project(tmp_path, raw, loop, 1.0, variant="prepped")
    write(folder, "stems/drums.prep.wav", prepped)
    assert align(doc, folder)["lagSec"] == pytest.approx(1.0, abs=0.002)


def test_a_beat_alias_resolves_to_the_lag_nearest_a_bar_line(tmp_path: Path) -> None:
    # A groove that repeats every beat: the lags a beat apart correlate equally well.
    first_beat = 2.0
    loop = render(BEAT_PATTERN, BPM, 2, seed=1, beats_per_period=1)
    guide = render(
        BEAT_PATTERN,
        BPM,
        20,
        start_sec=first_beat + 0.04 - 2 * BEAT,
        total_sec=40,
        seed=2,
        beats_per_period=1,
    )
    doc, folder = project(tmp_path, guide, loop, first_beat)
    result = align(doc, folder)
    assert result["lagSec"] == pytest.approx(first_beat + 0.04, abs=0.002)


def test_an_alias_tie_goes_to_the_earliest_lag(tmp_path: Path) -> None:
    # Half a beat after the marker: the lags half a beat either side are equally near the bar line.
    first_beat = 2.0
    loop = render(BEAT_PATTERN, BPM, 2, seed=1, beats_per_period=1)
    guide = render(
        BEAT_PATTERN,
        BPM,
        20,
        start_sec=first_beat + BEAT / 2 - 2 * BEAT,
        total_sec=40,
        seed=2,
        beats_per_period=1,
    )
    doc, folder = project(tmp_path, guide, loop, first_beat)
    assert align(doc, folder)["lagSec"] == pytest.approx(first_beat - BEAT / 2, abs=0.002)


def test_a_guide_with_no_groove_in_common_is_uncertain(tmp_path: Path) -> None:
    loop = render(BAR_PATTERN, BPM, 2, seed=1)
    noise = np.random.default_rng(5).standard_normal((40 * SR, 2)).astype("float32") * 0.1
    doc, folder = project(tmp_path, noise, loop, 1.0)
    assert align(doc, folder)["confidence"] < 0.5


def test_align_needs_the_project_tempo(tmp_path: Path) -> None:
    loop = render(BAR_PATTERN, BPM, 2, seed=1)
    guide = render(BAR_PATTERN, BPM, 14, total_sec=40, seed=2)
    doc, folder = project(tmp_path, guide, loop, bpm=None)
    response = call("hybrid.align", doc=doc, projectDir=str(folder), trackId="aux-1")
    assert response["error"]["data"]["code"] == "E_ALIGN_NO_TEMPO"


def test_align_refuses_a_track_that_is_not_the_drum_loop(tmp_path: Path) -> None:
    loop = render(BAR_PATTERN, BPM, 2, seed=1)
    guide = render(BAR_PATTERN, BPM, 14, total_sec=40, seed=2)
    doc, folder = project(tmp_path, guide, loop)
    response = call("hybrid.align", doc=doc, projectDir=str(folder), trackId="drums.guide")
    assert response["error"]["data"]["code"] == "E_ALIGN_TRACK"


def check(path: Path, bpm: float = BPM) -> dict[str, Any]:
    response = call("hybrid.checkLoop", wav=str(path), bpm=bpm)
    assert "result" in response, response
    return response["result"]


def loop_file(tmp_path: Path, data: np.ndarray) -> Path:
    path = tmp_path / "loop.wav"
    sf.write(path, data, SR, subtype="FLOAT")
    return path


@pytest.mark.parametrize(("ratio", "blocked"), [(1.015, True), (0.985, True), (1.005, False)])
def test_a_loop_more_than_1_percent_off_the_project_tempo_blocks(
    tmp_path: Path, ratio: float, blocked: bool
) -> None:
    path = loop_file(tmp_path, render(BAR_PATTERN, BPM * ratio, 4, seed=1))
    result = check(path)
    assert result["blocked"] is blocked
    assert (result["message"] is not None) is blocked
    assert result["loopBpm"] == pytest.approx(BPM * ratio, rel=0.006)


def test_a_loop_a_long_way_off_the_tempo_blocks(tmp_path: Path) -> None:
    path = loop_file(tmp_path, render(BAR_PATTERN, 100.0, 4, seed=1))
    assert check(path)["blocked"] is True


@pytest.mark.parametrize("project_bpm", [70.0, 120.0, 140.0])
def test_the_tempo_limit_holds_at_other_tempos(tmp_path: Path, project_bpm: float) -> None:
    for ratio, blocked in [(1.012, True), (0.988, True), (0.995, False), (1.0, False)]:
        data = render(BAR_PATTERN, project_bpm * ratio, 2, seed=1)
        assert check(loop_file(tmp_path, data), project_bpm)["blocked"] is blocked


def test_a_short_loop_is_checked_too(tmp_path: Path) -> None:
    path = loop_file(tmp_path, render(BAR_PATTERN, BPM * 1.015, 1, seed=1))
    assert check(path)["blocked"] is True
    path = loop_file(tmp_path, render(BAR_PATTERN, BPM, 1, seed=1))
    assert check(path)["blocked"] is False


def test_a_loop_is_rounded_to_whole_bars(tmp_path: Path) -> None:
    path = loop_file(tmp_path, render(BAR_PATTERN, BPM, 4, seed=1))
    result = check(path)
    assert result["bars"] == 4
    assert result["warnings"] == []
    assert result["lengthSec"] == pytest.approx(4 * BAR, abs=1e-3)


def test_a_loop_3_percent_off_a_whole_bar_warns_but_does_not_block(tmp_path: Path) -> None:
    # The groove is on tempo; the file runs 3 % of a bar past its last whole bar.
    data = render(BAR_PATTERN, BPM, 4, total_sec=4 * BAR + 0.03 * BAR, seed=1)
    result = check(loop_file(tmp_path, data))
    assert result["blocked"] is False
    assert result["bars"] == 4
    assert len(result["warnings"]) == 1
    assert "bar" in result["warnings"][0]
    short = render(BAR_PATTERN, BPM, 4, total_sec=4 * BAR - 0.01 * BAR, seed=1)
    assert check(loop_file(tmp_path, short))["warnings"] == []


def test_a_loop_is_aligned_by_its_region_not_its_whole_file(tmp_path: Path) -> None:
    # The file runs 0.1 bar past its 4 bars; `drum_loop_load` cuts the loop to those 4 bars.
    first_beat = 1.0
    loop = render(BAR_PATTERN, BPM, 4, total_sec=4.1 * BAR, seed=1)
    guide = render(BAR_PATTERN, BPM, 16, start_sec=first_beat + 0.02, total_sec=40, seed=2)
    doc, folder = project(tmp_path, guide, loop, first_beat)
    doc["tracks"][1]["loop"] = {"enabled": True, "startSec": 0.0, "endSec": 4 * BAR}
    result = align(doc, folder)
    assert result["lagSec"] == pytest.approx(first_beat + 0.02, abs=0.002)
    assert result["confidence"] >= 0.5


@pytest.mark.parametrize("bars", [2, 3, 4])
def test_a_loop_1_8_percent_off_a_whole_bar_is_not_blocked(tmp_path: Path, bars: int) -> None:
    # On tempo, but the file runs 1.8 % past its whole bars: the repeat seam is not a tempo error.
    # (A 1-bar loop has only its length to go on, so there the seam is read as tempo.)
    data = render(BAR_PATTERN, BPM, bars, total_sec=bars * BAR * 1.018, seed=1)
    result = check(loop_file(tmp_path, data))
    assert result["blocked"] is False
    assert result["loopBpm"] == pytest.approx(BPM, rel=0.006)


def test_a_loop_too_short_for_a_tempo_is_a_warning_not_a_crash(tmp_path: Path) -> None:
    clip = np.random.default_rng(0).standard_normal((SR // 10, 2)).astype("float32") * 0.1
    result = check(loop_file(tmp_path, clip))
    assert result["blocked"] is False
    assert result["loopBpm"] is None
    assert any("tempo" in w for w in result["warnings"])


def test_the_tempo_envelope_subtracts_a_half_second_local_mean(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # §4.3 envelope: 0.5 s local mean, whatever hop the tempo check runs at.
    seen: list[tuple[int, int]] = []
    real = hybrid_align._onset_envelope

    def spy(mono: np.ndarray, n_fft: int, hop: int, local_mean: int) -> np.ndarray:
        seen.append((hop, local_mean))
        return real(mono, n_fft, hop, local_mean)

    monkeypatch.setattr(hybrid_align, "_onset_envelope", spy)
    hybrid_align._loop_bpm(render(BAR_PATTERN, BPM, 2, seed=1).mean(axis=1), BPM)
    assert seen
    for hop, local_mean in seen:
        assert local_mean * hop / SR == pytest.approx(0.5, abs=hop / SR)
