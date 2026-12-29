"""What an export asks of the engine (SPEC §4.7.5): `render.stems`, the 48 kHz and tagged forms of
`render.mix` and `render.master`, and `analyze.loudness` of a written file."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, call, document, noise, peak_mb, render, track, write
from test_hybrid_bus import bus
from test_render_master import ffmpeg, music, plain
from wav_chunks import chunk_ids

from dubwren_engine import notify

TAGS = {"title": "9 AM", "artist": "Artist"}


def ok(method: str, **params: Any) -> dict[str, Any]:
    response = call(method, **params)
    assert "result" in response, response
    return response["result"]


def stems(project: Path, doc: dict[str, Any], rate: int = SR, **params: Any) -> dict[str, Any]:
    out = project / "out"
    result = ok(
        "render.stems", doc=doc, projectDir=str(project), outDir=str(out), sampleRate=rate, **params
    )
    files = {f["trackId"]: Path(f["path"]) for f in result["files"]}
    assert all(p.parent == out for p in files.values())
    return files


def read(path: Path) -> np.ndarray:
    return sf.read(path, dtype="float32", always_2d=True)[0]


def song(project: Path, seconds: float = 6.3, **over: Any) -> dict[str, Any]:
    """Two stems with strips, one of them muted, and a looping layer that keys the bus's duck."""
    frames = round(seconds * SR)
    for i, name in enumerate(("a", "b", "c")):
        write(project, f"stems/{name}.wav", noise(i, frames))
    hits = noise(9, SR) * np.exp(-(np.arange(SR) % (SR // 4)) / 900)[:, None]
    write(project, "layers/l.wav", hits.astype("float32"))
    tracks = [
        track("a", "stems/a.wav", pan=-0.4, trimDb=-3, hpf={"enabled": True, "freqHz": 200}),
        track("b", "stems/b.wav", faderDb=5, lpf={"enabled": True, "freqHz": 5000}),
        track("c", "stems/c.wav", mute=True),
        track("l", "layers/l.wav", kind="aux", loop={"enabled": True}, offsetSec=0.5),
    ]
    return {**document(tracks, seconds), **over}


def with_bus(doc: dict[str, Any]) -> dict[str, Any]:
    sat = {"enabled": True, "driveDb": 6, "mixPct": 60}
    made = bus(["a", "l"], keyTrackId="l", duckTargetIds=["a"], inserts={"a": {"sat": sat}})
    made["duck"]["enabled"] = True
    return {**doc, "hybridBus": made}


@pytest.mark.parametrize("rate", [44_100, 48_000])
@pytest.mark.parametrize("hybrid", [False, True])
def test_the_stems_of_the_heard_tracks_sum_to_the_mix(
    tmp_path: Path, rate: int, hybrid: bool
) -> None:
    doc = song(tmp_path)
    doc = with_bus(doc) if hybrid else doc
    files = stems(tmp_path, doc, rate)
    assert list(files) == ["a", "b", "l"]
    for path in files.values():
        assert sf.info(path).subtype == "FLOAT" and sf.info(path).samplerate == rate
        assert chunk_ids(path) == ["fmt ", "data"]

    out = tmp_path / "mix.wav"
    ok("render.mix", doc=doc, projectDir=str(tmp_path), out=str(out), sampleRate=rate)
    mix = read(out)
    total = sum(read(p).astype("float64") for p in files.values())
    assert total.shape == mix.shape == (-(-round(6.3 * SR) * rate // SR), 2)
    assert np.abs(mix).max() > 0.5
    assert np.abs(total - mix).max() < 10 ** (-120 / 20)


def test_a_stem_has_the_duck_but_not_the_room_and_glue(tmp_path: Path) -> None:
    doc = with_bus(song(tmp_path))
    dry = read(stems(tmp_path, doc)["a"])
    loud = {**doc["hybridBus"]}
    loud["room"] = {**loud["room"], "enabled": True, "sends": {"a": 0, "l": 0}}
    loud["glue"] = {**loud["glue"], "enabled": True, "thresholdDb": -30}
    assert np.array_equal(read(stems(tmp_path, {**doc, "hybridBus": loud})["a"]), dry)
    calm = {**doc["hybridBus"], "duck": {**doc["hybridBus"]["duck"], "enabled": False}}
    assert not np.array_equal(read(stems(tmp_path, {**doc, "hybridBus": calm})["a"]), dry)


def test_a_mix_over_full_scale_is_not_clipped_at_either_rate(tmp_path: Path) -> None:
    write(tmp_path, "stems/a.wav", music(4) * 3)
    doc = document([track("a", "stems/a.wav")], 4)
    plain_mix = render(tmp_path, doc)
    for rate in (44_100, 48_000):
        out = tmp_path / "x.wav"
        ok("render.mix", doc=doc, projectDir=str(tmp_path), out=str(out), sampleRate=rate)
        data = read(out)
        assert np.abs(data).max() > 1.5
        assert sf.info(out).subtype == "FLOAT"
        if rate == SR:
            assert np.array_equal(data, plain_mix)


def test_tags_reach_all_three_kinds_and_a_wrong_rate_is_refused(tmp_path: Path) -> None:
    doc = song(tmp_path, 1.0)
    at = {"doc": doc, "projectDir": str(tmp_path)}
    paths = list(stems(tmp_path, doc, tags=TAGS).values())
    for method in ("render.mix", "render.master"):
        paths.append(tmp_path / f"{method}.wav")
        ok(method, **at, out=str(paths[-1]), sampleRate=48_000, tags=TAGS)
    assert all(chunk_ids(p) == ["fmt ", "data", "LIST"] for p in paths)
    for method, out in (("render.mix", "out"), ("render.stems", "outDir")):
        wrong = call(method, **at, **{out: str(tmp_path / "no")}, sampleRate=96_000)
        assert wrong["error"]["data"]["code"] == "E_RENDER_BAD_RATE"
    assert not (tmp_path / "no").exists()


@pytest.mark.parametrize("rate", [44_100, 48_000])
def test_loudness_is_measured_in_the_written_file(tmp_path: Path, rate: int) -> None:
    write(tmp_path, "stems/a.wav", music(8) * 4)
    doc = {**document([track("a", "stems/a.wav")], 8), "master": plain(-14)}
    out = tmp_path / "m.wav"
    made = ok("render.master", doc=doc, projectDir=str(tmp_path), out=str(out), sampleRate=rate)
    found = ok("analyze.loudness", wav=str(out))
    # Of the song before it became 24 bits, so a rounding apart.
    assert found == pytest.approx({k: made[k] for k in found}, abs=0.011)
    theirs = ffmpeg(out)
    assert found["lufsI"] == pytest.approx(theirs["lufsI"], abs=0.1)
    assert max(found["truePeakDbtp"], theirs["truePeakDbtp"]) <= -1.0

    write(tmp_path, "quiet.wav", np.zeros((SR, 2)))
    silent = ok("analyze.loudness", wav=str(tmp_path / "quiet.wav"))
    assert silent == {"lufsI": None, "truePeakDbtp": None, "lra": None}


@pytest.mark.parametrize("method", ["render.mix", "render.stems"])
def test_progress_is_the_part_that_is_done(
    tmp_path: Path, method: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, float]] = []
    monkeypatch.setattr(notify, "progress", lambda phase, at: seen.append((phase, at)))
    out = {"out": str(tmp_path / "x.wav"), "outDir": str(tmp_path / "x")}
    ok(method, doc=song(tmp_path, 21), projectDir=str(tmp_path), sampleRate=48_000, **out)
    assert {phase for phase, _ in seen} == {method}
    at = [fraction for _, fraction in seen]
    assert at == sorted(set(at)) and at[-1] == 1.0 and len(at) >= 5


def test_a_failed_stem_leaves_no_file(tmp_path: Path) -> None:
    doc = song(tmp_path)
    (tmp_path / "stems/b.wav").write_bytes(b"RIFF not a wav")
    out = tmp_path / "out"
    failed = call("render.stems", doc=doc, projectDir=str(tmp_path), outDir=str(out), sampleRate=SR)
    assert "error" in failed
    assert not out.exists() or not list(out.iterdir())


@pytest.mark.parametrize("rate", [44_100, 48_000])
def test_stems_of_a_song_twice_as_long_need_no_more_memory(tmp_path: Path, rate: int) -> None:
    short, long = tmp_path / "short", tmp_path / "long"
    docs = {short: with_bus(song(short, 30)), long: with_bus(song(long, 60))}
    stems(short, docs[short], rate)  # what is only made once
    peaks = [peak_mb(lambda p=p: stems(p, docs[p], rate)) for p in (short, long)]
    assert peaks[1] < peaks[0] * 1.1
