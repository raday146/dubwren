"""`analyze.loudnessCurve` (SPEC §4.4.7): BS.1770 short-term loudness, checked against ffmpeg's
`ebur128` filter as the reference implementation."""

import re
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from dubwren_engine.handlers import handle

REPO = Path(__file__).resolve().parents[2]


def curve(wav: Path, out_dir: Path) -> tuple[dict[str, Any], np.ndarray]:
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "analyze.loudnessCurve",
            "params": {"wav": str(wav), "outDir": str(out_dir)},
        }
    )
    assert response is not None and "result" in response, response
    result = response["result"]
    return result, np.fromfile(result["file"], dtype="<f4")


def reference(wav: Path) -> np.ndarray:
    """ffmpeg's short-term value per 100 ms frame; the first 29 (window not yet full) dropped."""
    ffmpeg = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))[0]
    graph = "ebur128=metadata=1,ametadata=print:key=lavfi.r128.S:file=-"
    out = subprocess.run(
        [ffmpeg, "-v", "error", "-nostdin", "-i", wav, "-af", graph, "-f", "null", "-"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return np.array([float(v) for v in re.findall(r"r128\.S=(\S+)", out)][29:])


def fixture(name: str, sr: int) -> np.ndarray:
    t = np.arange(sr * 8) / sr
    noise = np.random.default_rng(3).uniform(-1, 1, (len(t), 2))
    step = np.where(t < 4, 0.5, 0.05)[:, None]  # a 20 dB drop halfway
    if name == "noise":
        return noise * step
    freq = {"low": 60, "mid": 1000, "high": 6000}[name]
    tone = np.sin(2 * np.pi * freq * t)
    return np.stack([tone, 0.5 * tone], axis=1) * step


@pytest.mark.parametrize("sr", [44_100, 48_000])
@pytest.mark.parametrize("name", ["noise", "low", "mid", "high"])
def test_the_curve_matches_the_reference_within_a_tenth_of_an_lu(
    name: str, sr: int, tmp_path: Path
) -> None:
    wav = tmp_path / f"{name}.wav"
    sf.write(wav, fixture(name, sr), sr, subtype="FLOAT")

    result, values = curve(wav, tmp_path / "cache")

    assert (result["hopMs"], result["windowMs"]) == (100, 3000)
    assert len(values) == 51  # full 3 s windows of 8 s, every 100 ms
    assert np.abs(values - reference(wav)).max() <= 0.1


def test_silence_is_minus_infinity_and_a_file_shorter_than_the_window_is_empty(
    tmp_path: Path,
) -> None:
    sf.write(tmp_path / "silent.wav", np.zeros((44_100 * 4, 2)), 44_100, subtype="FLOAT")
    sf.write(tmp_path / "short.wav", np.zeros((44_100, 2)), 44_100, subtype="FLOAT")

    assert np.all(np.isneginf(curve(tmp_path / "silent.wav", tmp_path)[1]))
    assert len(curve(tmp_path / "short.wav", tmp_path)[1]) == 0
