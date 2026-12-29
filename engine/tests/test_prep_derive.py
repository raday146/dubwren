"""`prep.derive` (SPEC §4.8.2, §6 M1.5 acceptance): no_drums by minus (source - drums) or add."""

import math
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from prep_reference import SR, make_signal

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_derive import derive

MINUS = [{"name": "no_drums", "method": "minus"}]
ADD = [{"name": "no_drums", "method": "add"}]


def peak_dbfs(x: np.ndarray) -> float:
    peak = float(np.max(np.abs(x)))
    return 20 * math.log10(peak) if peak > 0 else -math.inf


def read64(path: Path | str) -> np.ndarray:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    assert sr == SR
    return data.astype(np.float64)


@pytest.fixture
def stems(tmp_path: Path) -> tuple[Path, Path]:
    """A conformed source and four 'Demucs' stems that do NOT sum to it (as in real life)."""
    stems_dir = tmp_path / "stems/htdemucs-1"
    stems_dir.mkdir(parents=True)
    source = tmp_path / "source.44k1.wav"
    sf.write(source, make_signal(3.0, seed=1), SR, subtype="FLOAT")
    for i, name in enumerate(["drums", "bass", "vocals", "other"]):
        sf.write(
            stems_dir / f"{name}.wav", make_signal(3.0, seed=10 + i) * 0.4, SR, subtype="FLOAT"
        )
    return stems_dir, source


def test_minus_residual_is_below_minus_100_dbfs(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    (file,) = derive(stems_dir, source, MINUS)
    assert Path(file) == stems_dir / "derived/no_drums.minus.wav"
    residual = read64(stems_dir / "drums.wav") + read64(file) - read64(source)
    assert peak_dbfs(residual) <= -100


def test_add_is_the_sum_of_the_other_stems(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    (file,) = derive(stems_dir, source, ADD)
    assert Path(file).name == "no_drums.add.wav"
    want = sum(read64(stems_dir / f"{n}.wav") for n in ("bass", "vocals", "other"))
    assert peak_dbfs(read64(file) - want) <= -100


def test_derived_files_are_float32_stereo_with_the_sources_length(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    for file in derive(stems_dir, source, [*MINUS, *ADD]):
        info = sf.info(file)
        assert (info.subtype, info.channels, info.frames) == ("FLOAT", 2, sf.info(source).frames)


def test_a_stem_one_sample_off_is_aligned_to_the_source(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    short = read64(stems_dir / "drums.wav")[:-1]
    sf.write(stems_dir / "drums.wav", short.astype("float32"), SR, subtype="FLOAT")
    (file,) = derive(stems_dir, source, MINUS)
    assert sf.info(file).frames == sf.info(source).frames


def test_raw_stems_are_never_modified_and_no_temp_is_left(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    before = {p.name: p.read_bytes() for p in stems_dir.glob("*.wav")}
    derive(stems_dir, source, MINUS)
    assert {p.name: p.read_bytes() for p in stems_dir.glob("*.wav")} == before
    assert [p.name for p in (stems_dir / "derived").iterdir()] == ["no_drums.minus.wav"]


def test_a_complete_derived_file_is_kept_not_recomputed(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    (file,) = derive(stems_dir, source, MINUS)
    stamp = Path(file).stat().st_mtime_ns
    derive(stems_dir, source, MINUS)
    assert Path(file).stat().st_mtime_ns == stamp


def test_a_missing_stem_is_a_clear_error(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    (stems_dir / "drums.wav").unlink()
    with pytest.raises(RpcError) as err:
        derive(stems_dir, source, MINUS)
    assert err.value.error_code == "E_PREP_NO_STEMS"


def test_a_different_sample_rate_is_rejected(stems: tuple[Path, Path]) -> None:
    stems_dir, source = stems
    sf.write(source, make_signal(1.0), 48_000, subtype="FLOAT")
    with pytest.raises(RpcError) as err:
        derive(stems_dir, source, MINUS)
    assert err.value.error_code == "E_PREP_BAD_INPUT"
