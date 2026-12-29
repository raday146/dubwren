"""peaks.build (SPEC §4.4.5, A.3), tested through the JSON-RPC handler on synthetic audio."""

import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from dubwren_engine.handlers import handle

SR = 44_100
LEVELS = [256, 1024, 4096]


def _build(wav: Path, out: Path) -> dict[str, Any]:
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "peaks.build",
            "params": {"wav": str(wav), "outDir": str(out), "levels": LEVELS},
        }
    )
    assert response is not None and "result" in response, response
    return response["result"]


def _read(path: Path) -> np.ndarray:
    return np.fromfile(path, dtype="<f4").reshape(-1, 2)


@pytest.fixture
def impulses(tmp_path: Path) -> Path:
    """Stereo, 10 000 frames. Left: +0.9 at 5000 and -0.7 at 300. Right: silent."""
    data = np.zeros((10_000, 2), dtype="float32")
    data[5000, 0] = 0.9
    data[300, 0] = -0.7
    path = tmp_path / "drums.wav"
    sf.write(path, data, SR, subtype="FLOAT")
    return path


def test_writes_one_file_per_level_named_after_the_wav(impulses: Path, tmp_path: Path) -> None:
    result = _build(impulses, tmp_path / "peaks")
    names = [Path(f).name for f in result["files"]]
    assert names == ["drums.256.peaks", "drums.1024.peaks", "drums.4096.peaks"]
    assert all(Path(f).is_file() for f in result["files"])
    assert (result["channels"], result["frames"], result["sampleRate"]) == (2, 10_000, SR)


def test_pairs_are_min_max_per_pixel_channel_after_channel(impulses: Path, tmp_path: Path) -> None:
    files = [Path(f) for f in _build(impulses, tmp_path / "peaks")["files"]]
    for spp, path in zip(LEVELS, files, strict=True):
        pairs = _read(path)
        per_channel = -(-10_000 // spp)  # the last, partial pixel counts
        assert len(pairs) == 2 * per_channel, spp
        left, right = pairs[:per_channel], pairs[per_channel:]
        assert np.all(right == 0), spp
        # Hand-worked: -0.7 sits at frame 300, +0.9 at frame 5000; everything else is 0.
        assert left[300 // spp, 0] == pytest.approx(-0.7), spp
        assert left[5000 // spp, 1] == pytest.approx(0.9), spp
        assert left.min() == pytest.approx(-0.7) and left.max() == pytest.approx(0.9), spp
        if spp == 256:  # a pixel with neither impulse is flat zero
            assert left[10].tolist() == [0.0, 0.0]


def test_a_zero_frame_wav_gets_empty_peak_files(tmp_path: Path) -> None:
    empty = tmp_path / "empty.wav"
    sf.write(empty, np.zeros((0, 2), dtype="float32"), SR, subtype="FLOAT")
    result = _build(empty, tmp_path / "peaks")
    assert (result["channels"], result["frames"]) == (2, 0)
    assert [Path(f).stat().st_size for f in result["files"]] == [0, 0, 0]


def test_second_build_reuses_files_and_a_newer_wav_rebuilds(impulses: Path, tmp_path: Path) -> None:
    out = tmp_path / "peaks"
    first = Path(_build(impulses, out)["files"][0])
    stamp = first.stat().st_mtime_ns
    _build(impulses, out)
    assert first.stat().st_mtime_ns == stamp
    sf.write(impulses, np.full((10_000, 2), 0.25, dtype="float32"), SR, subtype="FLOAT")
    again = _read(Path(_build(impulses, out)["files"][0]))
    assert again.min() == pytest.approx(0.25)


def test_streams_files_longer_than_one_read_block(tmp_path: Path) -> None:
    frames = 4096 * 300 + 77  # spans several blocks and ends mid-pixel
    wav = tmp_path / "long.wav"
    data = np.zeros((frames, 2), dtype="float32")
    data[-1] = [0.5, -0.5]
    sf.write(wav, data, SR, subtype="FLOAT")
    result = _build(wav, tmp_path / "peaks")
    pairs = _read(Path(result["files"][2]))
    per_channel = -(-frames // 4096)
    assert len(pairs) == 2 * per_channel
    assert pairs[per_channel - 1].tolist() == [0.0, 0.5]
    assert pairs[2 * per_channel - 1].tolist() == [-0.5, 0.0]


def test_numpy_is_not_loaded_at_engine_start() -> None:
    code = (
        "import sys; from dubwren_engine.handlers import handle; "
        "handle({'jsonrpc':'2.0','id':1,'method':'engine.hello'}); "
        "sys.exit(1 if 'numpy' in sys.modules else 0)"
    )
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0
