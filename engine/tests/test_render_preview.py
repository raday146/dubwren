"""`render.preview` (SPEC §4.7.3, §4.7.4): 30 seconds of the finished song, cut from the file that
the project keeps."""

import os
import shutil
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, track, write
from test_hybrid_bus import bus
from test_render_master import master, music, song

from dubwren_engine import finished, render_mix
from dubwren_engine.meters import LoudnessMeter

SECONDS = 24


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "stems/a.wav", music(SECONDS))
    write(tmp_path, "stems/b.wav", music(SECONDS, seed=2) * 0.5)
    return tmp_path


def preview(project: Path, doc: dict[str, Any], start: float, end: float) -> dict[str, Any]:
    response = call(
        "render.preview",
        doc=doc,
        projectDir=str(project),
        range={"startSec": start, "endSec": end},
    )
    assert "result" in response, response
    return response["result"]


def ints(path: str | Path) -> np.ndarray:
    """The samples as the 24-bit numbers that they are."""
    data = sf.read(path, dtype="float64", always_2d=True)[0] * 2**23
    assert np.array_equal(data, np.rint(data))
    return data.astype("int32")


def with_room(doc: dict[str, Any]) -> dict[str, Any]:
    room = {**bus(["a"])["room"], "enabled": True}
    return {**doc, "hybridBus": bus(["a"], room=room)}


def exported(project: Path, doc: dict[str, Any]) -> Path:
    out = project / "renders/out.wav"
    call("render.master", doc=doc, projectDir=str(project), out=str(out), sampleRate=SR)
    return out


@pytest.mark.parametrize("room", [False, True])
def test_a_preview_is_that_part_of_the_finished_file(project: Path, room: bool) -> None:
    doc = song(master())
    doc = with_room(doc) if room else doc
    whole = ints(exported(project, doc))
    assert whole.any()
    shutil.rmtree(project / "cache/master")  # what the export left: the preview renders its own
    # The start, off the grid in the middle, and up to the last sample.
    for start, end in [(0, 5), (7.12345, 12.12345), (SECONDS - 5, SECONDS)]:
        result = preview(project, doc, start, end)
        got = ints(result["path"])
        assert np.array_equal(got, whole[round(start * SR) : round(end * SR)])
        assert result["durationSec"] == pytest.approx(5)
        # What the app's loader reads: 32-bit float at the mix's rate.
        info = sf.info(result["path"])
        assert (info.subtype, info.samplerate) == ("FLOAT", SR)


def test_the_song_is_rendered_once_however_often_the_marker_moves(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc = song(master())
    preview(project, doc, 0, 5)
    renders = []
    mix_blocks = render_mix.mix_blocks
    monkeypatch.setattr(render_mix, "mix_blocks", lambda *a: renders.append(1) or mix_blocks(*a))
    preview(project, doc, 10, 15)
    preview(project, {**doc, "name": "Another name"}, 12, 17)
    assert not renders
    preview(project, song(master("vintage")), 12, 17)
    assert len(renders) == 1


def test_going_back_to_a_sound_renders_nothing(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for sound in ("warm", "vintage", "safe"):
        preview(project, song(master(sound)), 0, 5)
    # The one that was used last is not the next to go.
    preview(project, song(master("warm")), 7, 12)
    preview(project, song(master("warm", target=-16)), 0, 5)
    mix_blocks = render_mix.mix_blocks
    monkeypatch.setattr(render_mix, "mix_blocks", lambda *_: pytest.fail("rendered again"))
    preview(project, song(master("warm")), 3, 8)
    preview(project, song(master("safe")), 3, 8)
    renders = []
    monkeypatch.setattr(render_mix, "mix_blocks", lambda *a: renders.append(1) or mix_blocks(*a))
    preview(project, song(master("vintage")), 3, 8)
    assert renders


def test_a_cut_is_used_again_without_its_song(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc = song(master())
    first = preview(project, doc, 3, 8)
    # Checks of other songs, which make no cuts.
    others = [master("vintage"), master("safe"), master("safe", target=None)]
    for i, sound in enumerate(others):
        out = project / f"renders/{i}.wav"
        call("render.finished", doc=song(sound), projectDir=str(project), out=str(out))
    kept = project / "cache/master"
    key = Path(first["path"]).name.split("-")[0]
    assert not (kept / f"{key}.wav").exists()
    monkeypatch.setattr(render_mix, "mix_blocks", lambda *_: pytest.fail("rendered again"))
    again = preview(project, doc, 3, 8)
    assert {**again, "renderMs": 0} == {**first, "renderMs": 0}


def test_it_reads_the_part_as_a_meter_does(project: Path) -> None:
    result = preview(project, song(master()), 4, 14)
    x = sf.read(result["path"])[0]
    meter = LoudnessMeter(SR)
    meter.add(x)
    assert result["lra"] == pytest.approx(meter.range(), abs=0.01)
    hop = SR // 10
    powers = np.convolve(meter.hops(), np.ones(30), "valid") / (30 * hop)
    loudest = -0.691 + 10 * np.log10(powers.max())
    assert result["shortTermMaxLufs"] == pytest.approx(loudest, abs=0.01)
    assert result["shortTermMaxLufs"] >= result["lufsI"]


def test_it_tells_how_loud_the_mix_and_the_master_are_there(project: Path) -> None:
    doc = song(master())
    result = preview(project, doc, 10, 20)
    out = project / "renders/mix.wav"
    call("render.mix", doc=doc, projectDir=str(project), out=str(out))
    for key, path in [("mixLufsI", out), ("lufsI", exported(project, doc))]:
        meter = LoudnessMeter(SR)
        meter.add(sf.read(path)[0][10 * SR : 20 * SR])
        assert result[key] == pytest.approx(meter.integrated(), abs=0.03), key
    assert result["lufsI"] != result["mixLufsI"]
    whole = LoudnessMeter(SR)
    whole.add(sf.read(out)[0])
    assert result["songMixLufsI"] == pytest.approx(whole.integrated(), abs=0.03)


def test_silence_has_no_loudness(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", np.zeros((SR * 4, 2), "float32"))
    doc = {**song(master()), "tracks": [track("a", "stems/a.wav")]}
    result = preview(tmp_path, doc, 0, 2)
    assert (result["lufsI"], result["mixLufsI"]) == (None, None)
    assert (result["shortTermMaxLufs"], result["lra"]) == (None, None)


def test_three_finished_songs_are_kept_and_nothing_else_is_touched(project: Path) -> None:
    kept = project / "cache/master"
    kept.mkdir(parents=True)
    (kept / "mine.wav").write_text("not ours")
    sounds = [master("warm"), master("vintage"), master("safe"), master("safe", target=None)]
    for sound in sounds:
        for start in (0, 5, 10):
            result = preview(project, song(sound), start, start + 5)
            assert Path(result["path"]).is_file()
    wavs = {p.name for p in kept.glob("*.wav")}
    assert "mine.wav" in wavs
    songs = [n for n in wavs - {"mine.wav"} if "-" not in n]
    # The cut before is still there, for an app that is loading it.
    assert (len(songs), len(wavs), len(list(kept.glob("*.npy")))) == (3, 6, 3)
    assert not list(kept.glob("*.tmp"))


@pytest.mark.parametrize("damage", ["cut short", "no levels"])
def test_a_damaged_file_is_made_again(project: Path, damage: str) -> None:
    doc = song(master())
    good = ints(preview(project, doc, 3, 8)["path"])
    kept = project / "cache/master"
    if damage == "cut short":
        file = next(p for p in kept.glob("*.wav") if "-" not in p.name)
        os.truncate(file, file.stat().st_size // 2)
    else:
        next(kept.glob("*.npy")).write_bytes(b"")
    assert np.array_equal(ints(preview(project, doc, 3, 8)["path"]), good)


def test_a_render_that_fails_keeps_the_song_before(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc = song(master())
    preview(project, doc, 0, 5)
    before = {p.name for p in (project / "cache/master").iterdir()}

    def broken(*_: Any) -> Any:
        yield np.zeros((SR, 2), "float32")
        raise render_mix.fail("X", "no")

    monkeypatch.setattr(render_mix, "mix_blocks", broken)
    response = call(
        "render.preview",
        doc=song(master("vintage")),
        projectDir=str(project),
        range={"startSec": 0, "endSec": 5},
    )
    assert "error" in response
    assert {p.name for p in (project / "cache/master").iterdir()} == before


def test_the_whole_finished_song_costs_no_second_file(project: Path) -> None:
    doc = song(master())
    out = project / "renders/previews/song.wav"
    params = {"doc": doc, "projectDir": str(project), "out": str(out)}
    result = call("render.finished", **params)["result"]
    assert result["path"] == str(out)
    assert out.read_bytes() == exported(project, doc).read_bytes()
    assert out.stat().st_nlink == 2
    out.unlink()
    assert preview(project, doc, 0, 5)["renderMs"] < 1000


def test_an_export_leaves_the_finished_song_for_the_next_preview(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc = song(master())
    rendered = preview(project, doc, 3, 8)
    wanted = ints(rendered["path"])
    shutil.rmtree(project / "cache/master")

    out = exported(project, doc)
    kept = next(p for p in (project / "cache/master").glob("*.wav"))
    assert np.array_equal(ints(kept), ints(out))
    assert not list(kept.parent.glob("*.tmp"))
    # The user's file is theirs: whatever happens to it, the kept one stays as it was.
    assert out.stat().st_nlink == 1
    out.write_bytes(b"edited")
    monkeypatch.setattr(render_mix, "mix_blocks", lambda *_: pytest.fail("rendered again"))
    result = preview(project, doc, 3, 8)
    assert np.array_equal(ints(result["path"]), wanted)
    for key in ("lufsI", "mixLufsI", "songMixLufsI"):
        assert result[key] == rendered[key]


@pytest.mark.parametrize("extra", [{"sampleRate": 48_000}, {"range": {"startSec": 1, "endSec": 5}}])
def test_an_export_that_is_not_the_finished_song_leaves_none(
    project: Path, extra: dict[str, Any]
) -> None:
    out = project / "renders/out.wav"
    params = {"doc": song(master()), "projectDir": str(project), "out": str(out), "sampleRate": SR}
    assert "result" in call("render.master", **{**params, **extra})
    assert not [p for p in (project / "cache/master").iterdir() if p.suffix != ".json"]


def test_an_export_works_where_the_disk_cannot_clone(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc = song(master())
    with_clone = exported(project, doc).read_bytes()
    shutil.rmtree(project / "cache/master")

    def refused(*_: Any) -> None:
        raise OSError("not supported")

    monkeypatch.setattr(finished, "_clone", refused)
    assert exported(project, doc).read_bytes() == with_clone
    assert not [p for p in (project / "cache/master").iterdir() if p.suffix != ".json"]


def test_a_range_outside_the_song_is_refused(project: Path) -> None:
    response = call(
        "render.preview",
        doc=song(master()),
        projectDir=str(project),
        range={"startSec": 99, "endSec": 129},
    )
    assert response["error"]["message"] == "That range is empty or outside the song."
