"""analyze.importSource (SPEC §4.3, A.3), tested through the JSON-RPC handler."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from dubwren_engine.handlers import handle

REPO = Path(__file__).resolve().parents[2]


def _load_fixture_script() -> Any:
    spec = importlib.util.spec_from_file_location(
        "make_fixtures", REPO / "tests/fixtures/make_fixtures.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="session")
def fixtures(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    return _load_fixture_script().generate(tmp_path_factory.mktemp("fixtures"))


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the engine at the pinned sidecars from `just fetch-sidecars`, never Homebrew's."""
    for name in ("ffmpeg", "ffprobe"):
        found = sorted((REPO / "src-tauri/binaries").glob(f"{name}-*"))
        assert found, f"{name} sidecar missing: run `just fetch-sidecars`"
        monkeypatch.setenv(f"DUBWREN_{name.upper()}", str(found[0]))


def import_source(src: Path, project: Path) -> dict[str, Any]:
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "analyze.importSource",
            "params": {"input": str(src), "projectDir": str(project)},
        }
    )
    assert response is not None
    if "error" in response:
        raise RuntimeError(response["error"]["message"])
    result: dict[str, Any] = response["result"]
    return result


def read(path: str) -> tuple[np.ndarray, int]:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    return data, sr


def test_imports_a_48k_stereo_file(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["stereo_48k"], tmp_path)

    assert result["sr"] == 48_000
    assert result["channels"] == 2
    assert result["durationSec"] == pytest.approx(2.0, abs=1e-3)
    assert result["sourceWav"] == str(tmp_path / "source/source.wav")
    assert result["conformedWav"] == str(tmp_path / "source/source.44k1.wav")

    info = sf.info(result["sourceWav"])
    assert (info.samplerate, info.channels, info.subtype) == (48_000, 2, "FLOAT")
    info = sf.info(result["conformedWav"])
    assert (info.samplerate, info.channels, info.subtype) == (44_100, 2, "FLOAT")
    assert info.frames == 88_200


def test_conformed_source_keeps_the_signal(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["stereo_48k"], tmp_path)

    data, sr = read(result["conformedWav"])
    mid = data[sr // 2 : -sr // 2, 0]  # away from the filter edges
    assert np.max(np.abs(mid)) == pytest.approx(0.5, abs=0.01)
    spectrum = np.abs(np.fft.rfft(mid * np.hanning(len(mid))))
    assert np.argmax(spectrum) * sr / len(mid) == pytest.approx(997.0, abs=2.0)


def test_44k1_source_gets_a_hard_link_not_a_resample(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    result = import_source(fixtures["stereo_44k1"], tmp_path)

    assert os.path.samefile(result["sourceWav"], result["conformedWav"])
    assert os.stat(result["sourceWav"]).st_nlink == 2


def test_resampled_conformed_source_is_its_own_file(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    result = import_source(fixtures["stereo_48k"], tmp_path)

    assert not os.path.samefile(result["sourceWav"], result["conformedWav"])


def test_mono_becomes_dual_mono_at_full_level(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["mono_44k1"], tmp_path)

    assert result["channels"] == 1
    data, _ = read(result["sourceWav"])
    assert data.shape[1] == 2
    assert np.array_equal(data[:, 0], data[:, 1])
    assert np.max(np.abs(data)) == pytest.approx(0.5, abs=1e-3)


def test_more_than_two_channels_are_downmixed_with_a_warning(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    result = import_source(fixtures["six_channel"], tmp_path)

    assert result["channels"] == 6
    assert sf.info(result["sourceWav"]).channels == 2
    assert len(result["warnings"]) == 1
    assert "6" in result["warnings"][0]


def test_clean_import_has_no_warnings(fixtures: dict[str, Path], tmp_path: Path) -> None:
    assert import_source(fixtures["stereo_44k1"], tmp_path)["warnings"] == []


def test_original_is_copied_untouched_and_hashed(fixtures: dict[str, Path], tmp_path: Path) -> None:
    src = fixtures["stereo_48k"]
    result = import_source(src, tmp_path)

    original = tmp_path / "source/original.wav"
    assert original.read_bytes() == src.read_bytes()
    assert result["sha256"] == hashlib.sha256(src.read_bytes()).hexdigest()


def test_loudness_and_true_peak_of_a_known_sine(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["stereo_48k"], tmp_path)

    # EBU Tech 3341 case 1: a 997 Hz sine at X dBFS in both channels reads X LUFS.
    assert result["lufsI"] == pytest.approx(-6.02, abs=0.1)
    assert result["truePeakDbtp"] == pytest.approx(-6.02, abs=0.1)


def test_silence_has_no_measurable_loudness(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["silence"], tmp_path)

    assert result["lufsI"] is None


def test_measurements_are_stored_in_the_project(fixtures: dict[str, Path], tmp_path: Path) -> None:
    import json

    result = import_source(fixtures["stereo_48k"], tmp_path)

    stored = json.loads((tmp_path / "source/source.json").read_text())
    assert stored == result


def test_rejects_files_over_30_minutes(fixtures: dict[str, Path], tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="30 minutes"):
        import_source(fixtures["too_long"], tmp_path)
    assert not (tmp_path / "source").exists()


def test_rejects_a_file_that_is_not_audio(fixtures: dict[str, Path], tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="audio"):
        import_source(fixtures["not_audio"], tmp_path)


def test_rejects_a_file_without_an_audio_stream(fixtures: dict[str, Path], tmp_path: Path) -> None:
    video_only = tmp_path / "silent.mp4"
    import subprocess

    subprocess.run(
        [
            os.environ["DUBWREN_FFMPEG"],
            "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=0.2",
            "-c:v", "mpeg4", str(video_only),
        ],
        check=True,
    )  # fmt: skip

    with pytest.raises(RuntimeError, match="audio stream"):
        import_source(video_only, tmp_path / "project")


def test_keeps_the_file_name_as_the_track_name(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = import_source(fixtures["stereo_48k"], tmp_path)

    assert result["name"] == fixtures["stereo_48k"].stem
    assert json.loads((tmp_path / "source/source.json").read_text())["name"] == result["name"]
