"""`layer.import` (SPEC §4.2, §4.4.4): a dropped loop is copied into `layers/` and conformed."""

import importlib.util
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import call

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def fixtures(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    spec = importlib.util.spec_from_file_location(
        "make_fixtures", REPO / "tests/fixtures/make_fixtures.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.generate(tmp_path_factory.mktemp("layer-fixtures"))  # type: ignore[no-any-return]


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    """The pinned sidecars from `just fetch-sidecars`, never Homebrew's."""
    for name in ("ffmpeg", "ffprobe"):
        found = sorted((REPO / "src-tauri/binaries").glob(f"{name}-*"))
        assert found, f"{name} sidecar missing: run `just fetch-sidecars`"
        monkeypatch.setenv(f"DUBWREN_{name.upper()}", str(found[0]))


def add(src: Path, project: Path, layer_id: str = "aux-a1b2c3") -> dict[str, Any]:
    response = call("layer.import", input=str(src), projectDir=str(project), id=layer_id)
    assert "result" in response, response
    result: dict[str, Any] = response["result"]
    return result


def test_a_48k_file_is_conformed_to_a_44k1_float_wav_in_layers(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    result = add(fixtures["stereo_48k"], tmp_path)

    assert result["file"] == "layers/aux-a1b2c3.wav"
    info = sf.info(tmp_path / result["file"])
    assert (info.samplerate, info.channels, info.subtype) == (44_100, 2, "FLOAT")
    assert info.frames == 88_200
    assert result["name"] == "stereo_48k"
    assert result["durationSec"] == pytest.approx(2.0, abs=1e-3)


def test_the_original_is_kept_beside_it_and_nothing_else_is_left(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    src = fixtures["stereo_48k"]
    add(src, tmp_path)

    assert (tmp_path / "layers/aux-a1b2c3.original.wav").read_bytes() == src.read_bytes()
    assert sorted(p.name for p in (tmp_path / "layers").iterdir()) == [
        "aux-a1b2c3.original.wav",
        "aux-a1b2c3.wav",
    ]


def test_mono_becomes_dual_mono_at_full_level(fixtures: dict[str, Path], tmp_path: Path) -> None:
    result = add(fixtures["mono_44k1"], tmp_path)

    data, _ = sf.read(tmp_path / result["file"], dtype="float32", always_2d=True)
    assert data.shape[1] == 2 and np.array_equal(data[:, 0], data[:, 1])
    assert np.max(np.abs(data)) == pytest.approx(0.5, abs=1e-3)


def test_a_file_that_is_not_audio_is_refused_and_leaves_nothing(
    fixtures: dict[str, Path], tmp_path: Path
) -> None:
    response = call(
        "layer.import", input=str(fixtures["not_audio"]), projectDir=str(tmp_path), id="aux-1"
    )

    assert response["error"]["data"]["code"] == "E_IMPORT_NO_AUDIO"
    assert not (tmp_path / "layers").exists()


@pytest.mark.parametrize("bad", ["", "../x", "a/b", ".hidden"])
def test_an_id_that_cannot_name_a_file_is_refused(
    fixtures: dict[str, Path], tmp_path: Path, bad: str
) -> None:
    response = call(
        "layer.import", input=str(fixtures["stereo_44k1"]), projectDir=str(tmp_path), id=bad
    )

    assert response["error"]["data"]["code"] == "E_LAYER_ID"
