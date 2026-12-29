"""ffmpeg runner (SPEC §4.8.6): args, progress, float32, metadata, length check, rename."""

import os
import stat
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from prep_reference import SR, make_signal

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_run import build_command, run_chain

REPO = Path(__file__).resolve().parents[2]
Op = dict[str, Any]


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> str:
    """Point the engine at the pinned sidecar from `just fetch-sidecars`, never Homebrew's."""
    found = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))
    assert found, "ffmpeg sidecar missing: run `just fetch-sidecars`"
    monkeypatch.setenv("DUBWREN_FFMPEG", str(found[0]))
    return str(found[0])


def write_input(path: Path, seconds: float = 2.0) -> np.ndarray:
    x = make_signal(seconds)
    sf.write(path, x, SR, subtype="FLOAT")
    return x


def test_command_is_an_argument_array_with_the_spec_flags(tmp_path: Path) -> None:
    cmd = build_command(
        "ffmpeg", tmp_path / "in.wav", tmp_path / ".tmp-x.wav", [{"op": "gain", "db": -3}]
    )
    assert isinstance(cmd, list) and all(isinstance(a, str) for a in cmd)
    assert cmd[:6] == ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-progress"]
    assert cmd[6] == "pipe:1"
    assert cmd[cmd.index("-i") + 1] == str(tmp_path / "in.wav")
    assert cmd.index("-i") < cmd.index("-af")
    tail = ["-c:a", "pcm_f32le", "-map_metadata", "-1", "-fflags", "+bitexact",
            "-flags:a", "+bitexact", "-y", str(tmp_path / ".tmp-x.wav")]  # fmt: skip
    assert cmd[-len(tail) :] == tail


def test_graph_chain_uses_filter_complex_and_map(tmp_path: Path) -> None:
    chain: list[Op] = [{"op": "saturate", "driveDb": 3, "mixPct": 50}]
    cmd = build_command("ffmpeg", tmp_path / "in.wav", tmp_path / "o.wav", chain)
    assert "-filter_complex" in cmd and "-af" not in cmd
    assert cmd[cmd.index("-map") + 1].startswith("[")


def test_run_writes_a_clean_float32_file_and_leaves_no_temp(tmp_path: Path) -> None:
    src, out_dir = tmp_path / "raw.wav", tmp_path / "prepped"
    out_dir.mkdir()
    x = write_input(src)
    result = run_chain(src, out_dir, "bass", [{"op": "gain", "db": -6}])
    assert result == out_dir / "bass.wav"
    assert sorted(p.name for p in out_dir.iterdir()) == ["bass.wav"]
    info = sf.info(result)
    assert (info.subtype, info.samplerate, info.channels) == ("FLOAT", SR, 2)
    data = sf.read(result, dtype="float32")[0]
    assert len(data) == len(x)
    assert np.allclose(data, x * 0.5011872, atol=1e-6)
    raw = result.read_bytes()
    assert b"LIST" not in raw and b"Lavf" not in raw  # no encoder or metadata chunks (bitexact)


def test_empty_chain_is_a_bit_exact_copy(tmp_path: Path) -> None:
    src, out_dir = tmp_path / "raw.wav", tmp_path / "out"
    out_dir.mkdir()
    x = write_input(src)
    assert np.array_equal(sf.read(run_chain(src, out_dir, "drums", []), dtype="float32")[0], x)


def test_progress_is_read_from_ffmpeg_and_ends_at_one(tmp_path: Path) -> None:
    src, out_dir = tmp_path / "raw.wav", tmp_path / "out"
    out_dir.mkdir()
    write_input(src, 120)
    seen: list[float] = []
    chain: list[Op] = [{"op": "saturate", "driveDb": 6, "mixPct": 100}]
    run_chain(src, out_dir, "other", chain, on_progress=seen.append)
    assert len(seen) >= 2 and seen == sorted(seen)
    assert 0 <= seen[0] < 1 and seen[-1] == 1.0


def test_failed_ffmpeg_raises_and_leaves_nothing_behind(tmp_path: Path) -> None:
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    (tmp_path / "bad.wav").write_text("not audio")
    with pytest.raises(RpcError) as exc:
        run_chain(tmp_path / "bad.wav", out_dir, "bass", [])
    assert exc.value.error_code in ("E_PREP_BAD_INPUT", "E_PREP_FFMPEG")
    assert list(out_dir.iterdir()) == []


def test_length_mismatch_is_rejected_before_the_rename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A fake ffmpeg that exits 0 but writes half a second: the runner must not publish it."""
    fake = tmp_path / "fake-ffmpeg"
    real = os.environ["DUBWREN_FFMPEG"]
    fake.write_text(
        f'#!/bin/sh\nfor last; do :; done\nexec "{real}" -nostdin -v error -f lavfi '
        '-i anullsrc=r=44100:cl=stereo -t 0.5 -c:a pcm_f32le -f wav -y "$last"\n'
    )
    fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("DUBWREN_FFMPEG", str(fake))
    src, out_dir = tmp_path / "raw.wav", tmp_path / "out"
    out_dir.mkdir()
    write_input(src, 2.0)
    with pytest.raises(RpcError) as exc:
        run_chain(src, out_dir, "bass", [])
    assert exc.value.error_code == "E_PREP_LENGTH"
    assert list(out_dir.iterdir()) == []


def test_a_missing_sidecar_path_is_a_clear_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DUBWREN_FFMPEG")
    write_input(tmp_path / "raw.wav", 0.5)
    with pytest.raises(RpcError) as exc:
        run_chain(tmp_path / "raw.wav", tmp_path, "bass", [])
    assert exc.value.error_code == "E_PREP_NO_SIDECAR"
