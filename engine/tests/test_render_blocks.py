"""`render.mix` in blocks (SPEC §4.7.4): the bits of the render from before, and memory that
does not grow with the song."""

from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import render_reference as reference
import soundfile as sf
from mix_project import SR, call, document, noise, peak_mb, render, track, write
from test_hybrid_bus import bus

from dubwren_engine import render_mix
from dubwren_engine.wav_writer import WavWriter

FRAMES = 3 * SR + 1234  # no block size below divides it
BLOCKS = [4096, 50_000, SR, 10 * SR]
DB_120 = 10 ** (-120 / 20)


@pytest.fixture
def project(tmp_path: Path) -> Path:
    for i in range(4):
        write(tmp_path, f"stems/s{i}.wav", noise(i, FRAMES) * 0.6)
    write(tmp_path, "stems/prep/s1.wav", noise(11, FRAMES) * 0.3)
    write(tmp_path, "layers/mono.wav", noise(20, SR, channels=1))
    write(tmp_path, "layers/rain.wav", noise(21, 2 * SR))
    write(tmp_path, "layers/other-rate.wav", noise(22, 48_000 * 2), sr=48_000)
    write(tmp_path, "layers/long.wav", noise(23, FRAMES + SR))
    beat = noise(24, 40_000) * np.exp(-(np.arange(40_000) % 10_000) / 1500)[:, None]
    write(tmp_path, "layers/beat.wav", beat.astype("float32"))
    return tmp_path


def aux(track_id: str, file: str, **over: Any) -> dict[str, Any]:
    return track(track_id, f"layers/{file}.wav", kind="aux", **over)


def stems() -> list[dict[str, Any]]:
    return [
        track("s0", "stems/s0.wav", trimDb=-3, faderDb=1.5, pan=-0.4),
        track("s1", "stems/s1.wav", variant="prepped", preppedFile="stems/prep/s1.wav", pan=0.7),
        track("s2", "stems/s2.wav", hpf={"enabled": True, "freqHz": 180}),
        track("s3", "stems/s3.wav", lpf={"enabled": True, "freqHz": 5200}, faderDb=-7),
    ]


def layers() -> list[dict[str, Any]]:
    region = {"enabled": True, "startSec": 0.1, "endSec": 0.8}
    return [
        aux("mono", "mono", offsetSec=0.777, pan=0.3),
        aux("mono-loop", "mono", offsetSec=0.31, loop=region),
        aux("rain", "rain", offsetSec=2.2),  # cut by the end of the song
        aux("late", "rain", offsetSec=99),  # never heard
        aux("rate", "other-rate", offsetSec=0.123),
        aux("rate-loop", "other-rate", loop={"enabled": True}),
        aux("long", "long", loop={"enabled": True}, offsetSec=0.5),
        aux("beat", "beat", loop={"enabled": True}, offsetSec=0.25, trimDb=-6),
    ]


INSERTS = {
    "beat": {
        "bandwidth": {"enabled": True, "freqHz": 12_000, "slope": 24},
        "tone": {"enabled": True, "lowGainDb": -2, "highGainDb": 1.5},
        "autoGainDb": 3,
        "balanceDb": -1,
        "sat": {"enabled": True, "driveDb": 4, "mixPct": 35},
    },
    "s0": {"sat": {"enabled": True, "driveDb": 1.5, "mixPct": 60}},
    "s1": {"bandwidth": {"enabled": True, "freqHz": 9000, "slope": 12}},
}


def hybrid(**over: Any) -> dict[str, Any]:
    on = bus(["s0", "s1", "beat"], INSERTS)
    on["keyTrackId"], on["duckTargetIds"] = "beat", ["s0"]
    on["duck"] = {**on["duck"], "enabled": True, "depthDb": 3}
    on["glue"] = {**on["glue"], "enabled": True, "thresholdDb": -24, "mixPct": 70}
    for part, values in over.items():
        on[part] = {**on[part], **values} if isinstance(values, dict) else values
    return on


ROOM = {"enabled": True, "sends": {"beat": -12, "s0": -20}, "returnDb": -2}
MIXES: dict[str, Callable[[], tuple[list[dict[str, Any]], dict[str, Any] | None]]] = {
    "stems": lambda: (stems(), None),
    "stems and layers": lambda: (stems() + layers(), None),
    "a solo": lambda: ([*stems(), aux("m", "mono", solo=True)], None),
    "a hybrid bus": lambda: (stems() + layers(), hybrid()),
    "a bus that is off": lambda: (stems() + layers(), hybrid(enabled=False)),
    "a bus without glue": lambda: (stems() + layers(), hybrid(glue={"enabled": False})),
    "a room nobody sends to": lambda: (
        stems() + layers(),
        hybrid(room={"enabled": True, "sends": {}, "returnDb": 0}),
    ),
}


def mixed(tracks: list[dict[str, Any]], hybrid_bus: dict[str, Any] | None) -> dict[str, Any]:
    return {**document(tracks, FRAMES / SR), "hybridBus": hybrid_bus}


@pytest.mark.parametrize("block", BLOCKS)
@pytest.mark.parametrize("name", MIXES)
def test_the_render_has_the_bits_of_the_one_from_before(
    project: Path, monkeypatch: pytest.MonkeyPatch, name: str, block: int
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", block)
    doc = mixed(*MIXES[name]())

    out = render(project, doc)

    expected = reference.render(project, doc, FRAMES)
    assert expected.any() and np.array_equal(out, expected)


@pytest.mark.parametrize("name", ["stems and layers", "a hybrid bus"])
@pytest.mark.parametrize(("start", "end"), [(0.4, 1.9), (0, 0.01), (2.9, 99)])
def test_a_range_has_the_bits_of_the_one_from_before(
    project: Path, monkeypatch: pytest.MonkeyPatch, name: str, start: float, end: float
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", 30_000)
    doc = mixed(*MIXES[name]())

    out = render(project, doc, range={"startSec": start, "endSec": end})

    span = round(start * SR), min(round(end * SR), FRAMES)
    assert np.array_equal(out, reference.render(project, doc, FRAMES, *span))


@pytest.mark.parametrize("block", BLOCKS)
def test_with_the_room_on_the_render_is_the_one_from_before_to_120_db(
    project: Path, monkeypatch: pytest.MonkeyPatch, block: int
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", block)
    doc = mixed(stems() + layers(), hybrid(room=ROOM))

    out = render(project, doc)

    expected = reference.render(project, doc, FRAMES)
    without = reference.render(project, mixed(stems() + layers(), hybrid()), FRAMES)
    assert np.abs(expected - without).max() > 1e-3, "the test hears the room"
    assert np.abs(out - expected).max() <= DB_120


def test_a_loop_file_is_the_one_from_before(project: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("dubwren_engine.loop_seam.BLOCK", 7000)
    source = reference.read_track(project / "layers/rain.wav")
    for start, end in [(0, 2 * SR), (30_000, 80_001), (100, 7100), (662, 662 + 14_300)]:
        region = {"enabled": True, "startSec": start / SR, "endSec": end / SR}
        doc = document([aux("bed", "rain", loop=region)])
        out = {"projectDir": str(project), "outDir": str(project / "cache/loops")}
        found = call("layer.buildLoop", doc=doc, trackId="bed", **out)["result"]

        expected, mode = reference._treat(source, start, end)

        data, _ = sf.read(found["loopFile"], dtype="float32", always_2d=True)
        assert found["seamMode"] == mode
        assert np.array_equal(data, expected.astype("float32"))


@pytest.mark.parametrize("frames", [100, 101, 7000, 44_123, 60_050])
def test_a_control_file_is_the_one_from_before(
    project: Path, monkeypatch: pytest.MonkeyPatch, frames: int
) -> None:
    monkeypatch.setattr("dubwren_engine.duck_control.BLOCK", 7000)
    write(project, "layers/key.wav", noise(5, frames) * np.linspace(1, 0.1, frames)[:, None])
    region = {"enabled": True, "startSec": 0, "endSec": frames / SR}
    doc = mixed([*stems(), aux("beat", "key", loop=region)], hybrid())
    out = {"projectDir": str(project), "outDir": str(project / "cache/control")}
    if frames < SR:  # shorter than a loop may be: the curve itself
        from dubwren_engine import duck_control
        from dubwren_engine.track_reader import TrackReader

        with TrackReader(project / "layers/key.wav") as loop:
            file = project / "c.wav"
            duck_control._write_curve(loop, doc["hybridBus"]["duck"], file)
            source = loop.read(0, frames)
    else:
        reply = call("hybrid.buildControl", doc=doc, trackId="beat", **out)
        assert "result" in reply, reply
        file = reply["result"]["controlFile"]
        source = sf.read(next((project / "cache/loops").iterdir()), dtype="float32")[0]

    expected = reference.duck_curve(source, doc["hybridBus"]["duck"])
    assert expected.any() and np.array_equal(sf.read(file, dtype="float32")[0], expected)


@pytest.mark.parametrize("room", [None, {"enabled": False}, ROOM])
def test_a_longer_song_needs_no_more_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, room: dict[str, Any] | None
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", SR)
    monkeypatch.setattr("dubwren_engine.loop_seam.BLOCK", SR)
    monkeypatch.setattr("dubwren_engine.duck_control.BLOCK", SR)
    # One at a time: how many tracks overlap is chance, and the test's blocks are small.
    monkeypatch.setattr(render_mix, "_WORKERS", 1)
    peaks = []
    for seconds in (5, 20):
        folder = tmp_path / str(seconds)
        for i in range(2):
            write(folder, f"stems/s{i}.wav", noise(i, seconds * SR))
        write(folder, "layers/beat.wav", noise(3, SR // 2))
        write(folder, "layers/long.wav", noise(4, seconds * SR))
        tracks = [track("s0", "stems/s0.wav"), track("s1", "stems/s1.wav")]
        tracks += [aux(t, t, loop={"enabled": True}) for t in ("beat", "long")]
        doc = document(tracks, seconds)
        if room is not None:
            # The key loop is as long as the song.
            doc["hybridBus"] = hybrid(room=room, keyTrackId="long")

        def work(folder: Path = folder, doc: dict[str, Any] = doc) -> object:
            return call("render.mix", doc=doc, projectDir=str(folder), out=str(folder / "m.wav"))

        work()  # imports and caches
        for made in (folder / "cache").rglob("*.wav"):
            made.unlink()
        peaks.append(peak_mb(work))
    assert peaks[1] < 1.1 * peaks[0], peaks


def test_a_render_that_fails_half_way_leaves_no_file_and_keeps_the_one_that_was_there(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(render_mix, "BLOCK", 30_000)
    doc = mixed(stems(), None)
    before = render(project, doc)
    written = 0
    write_block = WavWriter.write

    def breaks(self: WavWriter, data: np.ndarray) -> None:
        nonlocal written
        written += 1
        if written == 3:
            raise OSError("disk full")
        write_block(self, data)

    monkeypatch.setattr(WavWriter, "write", breaks)
    out = project / "renders/previews/mix.wav"
    assert "error" in call("render.mix", doc=doc, projectDir=str(project), out=str(out))
    assert [f.name for f in out.parent.iterdir()] == ["mix.wav"]
    assert np.array_equal(sf.read(out, dtype="float32")[0], before)
