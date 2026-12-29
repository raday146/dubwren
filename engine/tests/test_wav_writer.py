from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from wav_chunks import chunk_ids

from dubwren_engine.wav_writer import resample, write_wav

SR = 44_100


def tone(seconds: float = 0.5, amp: float = 0.25) -> np.ndarray:
    t = np.arange(int(SR * seconds)) / SR
    wave = amp * np.sin(2 * np.pi * 440 * t)
    return np.stack([wave, 0.5 * wave], axis=1).astype("float32")


def test_the_chunk_walker_sees_the_extra_chunks_libsndfile_adds(tmp_path: Path) -> None:
    """Guards the guard: soundfile's float WAV carries fact/PEAK, and the walker reports them."""
    sf.write(tmp_path / "x.wav", tone(), SR, subtype="FLOAT")
    assert chunk_ids(tmp_path / "x.wav") != ["fmt ", "data"]


@pytest.mark.parametrize("fmt", ["pcm24", "float32"])
@pytest.mark.parametrize("sr", [44_100, 48_000])
def test_only_fmt_and_data_chunks(tmp_path: Path, fmt: str, sr: int) -> None:
    write_wav(tmp_path / "a.wav", tone(), sr, fmt)
    assert chunk_ids(tmp_path / "a.wav") == ["fmt ", "data"]


@pytest.mark.parametrize(("fmt", "subtype"), [("pcm24", "PCM_24"), ("float32", "FLOAT")])
def test_readers_agree_on_format_and_length(tmp_path: Path, fmt: str, subtype: str) -> None:
    data = tone()
    write_wav(tmp_path / "a.wav", data, 48_000, fmt)
    info = sf.info(tmp_path / "a.wav")
    assert (info.samplerate, info.channels, info.subtype, info.frames) == (
        48_000, 2, subtype, len(data)
    )  # fmt: skip


def test_float32_is_bit_exact_and_unclipped(tmp_path: Path) -> None:
    data = tone(amp=1.5)
    write_wav(tmp_path / "a.wav", data, SR, "float32")
    back, _ = sf.read(tmp_path / "a.wav", dtype="float32")
    assert np.array_equal(back, data)


def test_pcm24_clips_at_full_scale_instead_of_wrapping(tmp_path: Path) -> None:
    write_wav(tmp_path / "a.wav", tone(amp=2.0), SR, "pcm24")
    back, _ = sf.read(tmp_path / "a.wav", dtype="float32")
    assert back.max() <= 1.0 and back.min() >= -1.0 and back.max() > 0.99


def test_pcm24_uses_tpdf_dither(tmp_path: Path) -> None:
    """Rounding alone has an error std of 1/sqrt(12) LSB = 0.29; TPDF adds two uniform ±½ LSB
    terms, so the total is sqrt(1/12 + 2/12) = 0.5 LSB."""
    data = tone(seconds=2.0)
    write_wav(tmp_path / "a.wav", data, SR, "pcm24")
    back, _ = sf.read(tmp_path / "a.wav", dtype="float64")
    err_lsb = (back - data.astype("float64")) * 2**23
    assert 0.45 < err_lsb.std() < 0.55
    assert abs(err_lsb.mean()) < 0.02


def test_dither_noise_is_not_correlated_between_channels(tmp_path: Path) -> None:
    mono = tone(seconds=2.0)[:, :1]
    write_wav(tmp_path / "a.wav", np.repeat(mono, 2, axis=1), SR, "pcm24")
    back, _ = sf.read(tmp_path / "a.wav", dtype="float64")
    err = (back - mono) * 2**23
    assert abs(np.corrcoef(err[:, 0], err[:, 1])[0, 1]) < 0.05


def test_an_unknown_format_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        write_wav(tmp_path / "a.wav", tone(), SR, "pcm16")


def test_resampling_to_48k_keeps_duration_and_pitch() -> None:
    out = resample(tone(seconds=1.0), 44_100, 48_000)
    assert out.shape == (48_000, 2) and out.dtype == np.float32
    peak_bin = int(np.argmax(np.abs(np.fft.rfft(out[:, 0]))))  # 1 s long: bin == Hz
    assert peak_bin == 440


def info_tags(path: Path) -> dict[str, str]:
    """The `LIST/INFO` entries, read by hand."""
    raw = path.read_bytes()
    at = raw.index(b"LIST")
    size = int.from_bytes(raw[at + 4 : at + 8], "little")
    body, found = raw[at + 8 : at + 8 + size], {}
    assert body[:4] == b"INFO"
    pos = 4
    while pos < len(body):
        n = int.from_bytes(body[pos + 4 : pos + 8], "little")
        value = body[pos + 8 : pos + 8 + n]
        assert value.endswith(b"\0")
        found[body[pos : pos + 4].decode()] = value[:-1].decode("utf-8")
        pos += 8 + n + (n & 1)
    return found


@pytest.mark.parametrize("fmt", ["pcm24", "float32"])
def test_only_filled_tags_are_written_as_utf8(tmp_path: Path, fmt: str) -> None:
    path = tmp_path / "a.wav"
    data = tone()[:101]
    write_wav(path, data, SR, fmt, tags={"title": "ארבע 9 AM", "artist": "Zoë"})
    assert chunk_ids(path) == ["fmt ", "data", "LIST"]
    assert info_tags(path) == {"INAM": "ארבע 9 AM", "IART": "Zoë"}
    assert sf.info(path).frames == 101

    write_wav(path, data, SR, fmt, tags={"title": "", "artist": "Zoë"})
    assert info_tags(path) == {"IART": "Zoë"}
    for empty in ({"title": " ", "artist": "\0"}, {}, None):
        write_wav(path, data, SR, fmt, tags=empty)
        assert chunk_ids(path) == ["fmt ", "data"]


@pytest.mark.parametrize("fmt", ["pcm24", "float32"])
def test_every_song_detail_has_its_info_tag(tmp_path: Path, fmt: str) -> None:
    path = tmp_path / "a.wav"
    details = {"title": "T", "artist": "A", "album": "Al", "genre": "G"}
    write_wav(path, tone(), SR, fmt, tags={**details, "year": "2026", "track": "3"})
    assert info_tags(path) == {
        "INAM": "T",
        "IART": "A",
        "IPRD": "Al",
        "IGNR": "G",
        "ICRD": "2026",
        "ITRK": "3",
    }


def test_empty_further_details_leave_the_file_bit_identical(tmp_path: Path) -> None:
    empty = {"album": "", "genre": " ", "year": "", "track": ""}
    for name, tags in (("a", {"title": "T"}), ("b", {"title": "T", **empty})):
        write_wav(tmp_path / f"{name}.wav", tone(), SR, "float32", tags=tags)
    assert (tmp_path / "a.wav").read_bytes() == (tmp_path / "b.wav").read_bytes()


@pytest.mark.parametrize(
    "title",
    [
        "\u200fארבע\u00a0PM\u200e (חי)",  # direction marks and a no-break space
        "می\u200cخواهم",  # Persian: the non-joiner is part of the spelling
        "Family \U0001f468\u200d\U0001f469\u200d\U0001f467",  # one emoji of three, joined
    ],
)
def test_a_tag_keeps_the_marks_that_belong_to_its_text(tmp_path: Path, title: str) -> None:
    write_wav(tmp_path / "a.wav", tone(), SR, "float32", tags={"title": title})
    assert info_tags(tmp_path / "a.wav") == {"INAM": title}


def test_a_tag_has_no_control_characters(tmp_path: Path) -> None:
    write_wav(tmp_path / "a.wav", tone(), SR, "float32", tags={"title": "a\nb\0c\u2028d\x7f"})
    assert info_tags(tmp_path / "a.wav") == {"INAM": "a b c d"}


def test_tags_do_not_change_the_audio(tmp_path: Path) -> None:
    write_wav(tmp_path / "a.wav", tone(), SR, "float32")
    write_wav(tmp_path / "b.wav", tone(), SR, "float32", tags={"title": "T"})
    a, b = (sf.read(tmp_path / f"{n}.wav", dtype="float32")[0] for n in "ab")
    assert np.array_equal(a, b)
