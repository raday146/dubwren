"""`render.mp3` (SPEC §4.7.5): the MP3 of a finished song, and what it really reads."""

import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from dubwren_engine.errors import RpcError
from dubwren_engine.handlers import METHODS
from dubwren_engine.wav_writer import write_wav

BINARIES = Path(__file__).parents[2] / "src-tauri" / "binaries"


def sidecar(name: str) -> str:
    found = next(BINARIES.glob(f"{name}-*"), None)
    assert found, f"no {name} sidecar: run `just fetch-sidecars`"
    return str(found)


@pytest.fixture(autouse=True)
def _ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DUBWREN_FFMPEG", sidecar("ffmpeg"))


def probe(path: Path) -> dict:
    cmd = [sidecar("ffprobe"), "-v", "error", "-show_format", "-show_streams", "-of", "json"]
    return json.loads(subprocess.run([*cmd, str(path)], capture_output=True, check=True).stdout)


def song(path: Path, rate: int, gain: float) -> None:
    """Two seconds of noise clipped hard, which an MP3 cannot follow without overshooting."""
    noise = np.random.default_rng(1).standard_normal((2 * rate, 2))
    write_wav(path, np.clip(noise, -1, 1).astype("float32") * gain, rate, "pcm24")


def encode(tmp_path: Path, tags: dict[str, str], rate: int = 44_100, gain: float = 0.89) -> dict:
    song(tmp_path / "a.wav", rate, gain)
    params = {"wav": str(tmp_path / "a.wav"), "out": str(tmp_path / "a.mp3"), "tags": tags}
    return METHODS["render.mp3"](params)


@pytest.mark.parametrize("rate", [44_100, 48_000])
def test_it_is_320_kbps_at_the_songs_rate(tmp_path: Path, rate: int) -> None:
    encode(tmp_path, {}, rate)
    found = probe(tmp_path / "a.mp3")
    stream = found["streams"][0]
    assert (stream["codec_name"], stream["sample_rate"], stream["bit_rate"]) == (
        "mp3",
        str(rate),
        "320000",
    )
    assert "tags" not in found["format"]


def test_it_carries_the_filled_song_details_and_no_other_tags(tmp_path: Path) -> None:
    filled = {"title": "ארבע", "artist": "Zoë", "album": "Al", "genre": "Lo-fi"}
    encode(tmp_path, {**filled, "year": "2026", "track": "3"})
    assert probe(tmp_path / "a.mp3")["format"]["tags"] == {**filled, "date": "2026", "track": "3"}
    encode(tmp_path, {"title": "T", "artist": " ", "album": ""})
    assert probe(tmp_path / "a.mp3")["format"]["tags"] == {"title": "T"}


def test_it_reads_the_peak_of_the_decoded_mp3_and_leaves_the_wav(tmp_path: Path) -> None:
    song(tmp_path / "before.wav", 44_100, 0.89)
    result = encode(tmp_path, {})
    assert (tmp_path / "a.wav").read_bytes()[44:] != b""
    # The WAV peaks at about -1 dBFS; the encoder overshoots it.
    assert result["truePeakDbtp"] > -1.0
    assert result["lufsI"] is not None
    assert sorted(p.name for p in tmp_path.iterdir()) == ["a.mp3", "a.wav", "before.wav"]


def test_it_says_when_ffmpeg_cannot_write_mp3(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = tmp_path / "ffmpeg"
    fake.write_text("#!/bin/sh\necho \"Unknown encoder 'libmp3lame'\" >&2\nexit 8\n")
    fake.chmod(0o755)
    monkeypatch.setenv("DUBWREN_FFMPEG", str(fake))
    with pytest.raises(RpcError, match="MP3"):
        encode(tmp_path, {})
    assert not (tmp_path / "a.mp3").exists()
