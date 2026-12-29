"""`render.mix` (SPEC §4.6), `render.stems` (§4.7.5) and `layer.buildLoop` (§4.4.4): the offline
mix of a `ProjectDocument`, or its tracks one by one, no mastering.

Each track goes through the engine's twin of the preview graph (§4.4.2): trim, high-pass,
low-pass, stereo panner, fader, mute/solo gate; then a plain float32 sum. The mix is as long as
the song (its stems), and layers running past that are cut. A looping layer plays its
seam-treated loop file (`loop_seam`), never the raw region. A project with a Hybrid Bus routes
its members through it (`hybrid_bus`), delays every other track by the bus's latency D, and trims
D leading samples from the result, so the render is as long as the song and nothing moves.

The mix is made in blocks (§4.7.4): files are read, processed and summed `BLOCK` frames at a time,
and every filter carries its state, so memory does not grow with the song.
"""

import math
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from dubwren_engine import duck_control, hybrid_bus
from dubwren_engine.errors import RpcError
from dubwren_engine.filters import Filter, lowpass_coefficients
from dubwren_engine.loop_seam import write_loop
from dubwren_engine.notify import Steps
from dubwren_engine.oversample import Delay
from dubwren_engine.polyphase import Resampler, resampled, to_rate
from dubwren_engine.project_doc import validate_project
from dubwren_engine.track_reader import SR, Placed
from dubwren_engine.wav_writer import WavWriter

BLOCK = 5 * SR  # frames mixed at a time
RATES = (SR, 48_000)  # what a song is exported at
_WORKERS = 4  # tracks processed at the same time

_Q = 0.7071  # linear: the Butterworth response of the UI filters (-3.01 dB on the Web Audio node)
# §4.4.2: a disabled filter is still in the preview graph, at these frequencies.
_HPF_OFF_HZ, _LPF_OFF_HZ = 10.0, SR / 2


def fail(code: str, message: str) -> RpcError:
    return RpcError(-32060, message, f"E_RENDER_{code}")


def checked_document(doc: Any) -> dict[str, Any]:
    """The document at the current schema version, or `E_RENDER_BAD_DOC`."""
    result = validate_project(doc)
    if not result["ok"]:
        where = "{path}: {message}".format(**result["errors"][0])
        raise fail("BAD_DOC", f"The project cannot be rendered: {where}")
    return result["doc"]


def track_path(project: Path, track: dict[str, Any]) -> Path:
    """The file the mixer plays for this track (§4.8.8)."""
    prepped = track.get("preppedFile") if track["variant"] == "prepped" else None
    path = project / (prepped or track["file"])
    if not path.is_file():
        raise fail("MISSING", f"{path.name} is missing.")
    return path


def _gain(db: float | None) -> float:
    return 0.0 if db is None else 10 ** (db / 20)


def _filters(track: dict[str, Any]) -> list[Filter]:
    """The high-pass and the low-pass of a strip, as `BiquadFilterNode` computes them (RBJ
    Audio-EQ-Cookbook). A low-pass at half the sample rate is transparent."""
    hpf, lpf = track["hpf"], track["lpf"]
    high = hpf["freqHz"] if hpf["enabled"] else _HPF_OFF_HZ
    low = lpf["freqHz"] if lpf["enabled"] else _LPF_OFF_HZ
    w0 = 2 * math.pi * high / SR
    cos, alpha = math.cos(w0), math.sin(w0) / (2 * _Q)
    edge = 1 + cos
    filters = [Filter([edge / 2, -edge, edge / 2], [1 + alpha, -2 * cos, 1 - alpha])]
    if low < SR / 2:
        filters.append(Filter(*lowpass_coefficients(low, _Q)))
    return filters


def _pan(x: np.ndarray, pan: float) -> np.ndarray:
    """`StereoPannerNode`'s equal-power law, for a mono or a stereo input."""
    if x.shape[1] == 1:
        angle = (pan + 1) / 2 * math.pi / 2
        return x * [math.cos(angle), math.sin(angle)]
    angle = (pan + 1 if pan <= 0 else pan) * math.pi / 2
    left, right = x[:, 0], x[:, 1]
    if pan <= 0:
        return np.stack([left + right * math.cos(angle), right * math.sin(angle)], axis=1)
    return np.stack([left * math.cos(angle), right + left * math.sin(angle)], axis=1)


class Strip:
    """A track's channel strip, in blocks: trim, high-pass, low-pass, panner, fader."""

    def __init__(self, track: dict[str, Any]) -> None:
        self._trim, self._fader = _gain(track["trimDb"]), _gain(track["faderDb"])
        self._pan = track["pan"]
        self._filters = _filters(track)

    def process(self, x: np.ndarray) -> np.ndarray:
        x = x * self._trim
        for f in self._filters:
            x = f.process(x)
        return _pan(x, self._pan) * self._fader


def _strip(x: np.ndarray, track: dict[str, Any]) -> np.ndarray:
    return Strip(track).process(x)


def audible(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The §4.4.3 truth table: with any solo, only soloed tracks; otherwise the unmuted ones."""
    soloed = [t for t in tracks if t["solo"]]
    return soloed or [t for t in tracks if not t["mute"]]


def song_frames(project: Path, doc: dict[str, Any]) -> int:
    stems = [sf.info(track_path(project, t)) for t in doc["tracks"] if t["kind"] == "stem"]
    lengths = [math.ceil(i.frames * SR / i.samplerate) for i in stems]
    return max(lengths, default=round(doc["source"]["durationSec"] * SR))


def span(range_: dict[str, Any] | None, frames: int) -> tuple[int, int]:
    if range_ is None:
        return 0, frames
    start = round(range_["startSec"] * SR)
    end = min(round(range_["endSec"] * SR), frames)
    if not 0 <= start < end:
        raise fail("BAD_RANGE", "That range is empty or outside the song.")
    return start, end


def _loop_of(project: Path, track: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    return write_loop(track, track_path(project, track), out_dir)


def _is_loop(track: dict[str, Any]) -> bool:
    return track["kind"] == "aux" and track["loop"]["enabled"]


def build_layer_loop(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, trackId, projectDir, outDir }` -> `{ loopFile, periodSamples, seamMode }`."""
    doc = checked_document(params["doc"])
    track = next((t for t in doc["tracks"] if t["id"] == params["trackId"]), None)
    if track is None or not _is_loop(track):
        raise RpcError(-32061, "That is not a looping layer.", "E_LOOP_TRACK")
    return _loop_of(Path(params["projectDir"]), track, Path(params["outDir"]))


def build_control(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, trackId, projectDir, outDir }` -> `{ controlFile, periodSamples }` (§4.8.13)."""
    doc = checked_document(params["doc"])
    track = next((t for t in doc["tracks"] if t["id"] == params["trackId"]), None)
    if track is None or not _is_loop(track) or doc["hybridBus"] is None:
        raise duck_control.refusal("That is not a looping layer of a project with a Hybrid Bus.")
    loop = _loop_of(Path(params["projectDir"]), track, Path(params["projectDir"]) / "cache/loops")
    return duck_control.write_control(
        track, Path(loop["loopFile"]), doc["hybridBus"]["duck"], Path(params["outDir"])
    )


def _duck(project: Path, doc: dict[str, Any]) -> Placed | None:
    """The duck's `c(t)` on the timeline of the mix, from the key track's loop: it starts where
    the key track does and repeats with it. `None` when nothing ducks: also when the key track is
    not audible (§4.4.3), so that a muted loop leaves no trace in the mix (§4.8.14)."""
    bus = doc["hybridBus"]
    if not (bus and bus["enabled"] and bus["duck"]["enabled"] and bus["duckTargetIds"]):
        return None
    key = next((t for t in audible(doc["tracks"]) if t["id"] == bus["keyTrackId"]), None)
    if key is None or not _is_loop(key):
        return None
    built = build_control(
        {
            "doc": doc,
            "trackId": key["id"],
            "projectDir": project,
            "outDir": project / "cache/control",
        }
    )
    return Placed(Path(built["controlFile"]), round(key["offsetSec"] * SR), True)


def _duck_control(project: Path, doc: dict[str, Any], frames: int) -> np.ndarray | None:
    """The first `frames` of `_duck`, one value each."""
    duck = _duck(project, doc)
    if duck is None:
        return None
    try:
        return duck.read(0, frames)[:, 0]
    finally:
        duck.close()


class _TrackRender:
    """One audible track, from its file to the sum it goes to. With a Hybrid Bus it comes out D
    samples late, and `flush` gives the last D."""

    def __init__(
        self,
        project: Path,
        track: dict[str, Any],
        bus: dict[str, Any] | None,
        oversampled: bool = True,
    ) -> None:
        loop = _is_loop(track)
        path = (
            Path(_loop_of(project, track, project / "cache/loops")["loopFile"])
            if loop
            else track_path(project, track)
        )
        self.id = track["id"]
        self.source = Placed(path, round(track["offsetSec"] * SR), loop)
        self._strip = Strip(track)
        self.is_member = bool(bus) and self.id in bus["members"]
        self._member = hybrid_bus.Member(bus, self.id, oversampled) if self.is_member else None
        self._delay = Delay(hybrid_bus.LATENCY_D if bus else 0)

    def read(self, start: int, stop: int, control: np.ndarray | None) -> np.ndarray:
        x = self._strip.process(self.source.read(start, stop))
        if self._member:
            return self._member.process(x, control)
        return self._delay.process(x.astype("float32"))

    def flush(self) -> np.ndarray:
        if self._member:
            return self._member.flush()
        return self._delay.process(np.zeros((hybrid_bus.LATENCY_D, 2), dtype="float32"))


class _Sums:
    """The master sum with its Hybrid Bus: the bus's members, room and glue, and the other
    tracks."""

    def __init__(self, bus: dict[str, Any] | None) -> None:
        self._bus = bus
        room_on = bus and bus["enabled"] and bus["room"]["enabled"]
        self._room = hybrid_bus.Room(bus) if room_on else None
        self._glue = hybrid_bus.bus_glue(bus) if bus else None

    def add(self, tracks: list[_TrackRender], outputs: list[np.ndarray], frames: int) -> np.ndarray:
        mix = np.zeros((frames, 2), dtype="float32")
        bus_sum = np.zeros_like(mix)
        room_in = np.zeros_like(mix)
        for track, out in zip(tracks, outputs, strict=True):
            if not track.is_member:
                mix += out
                continue
            bus_sum += out
            if self._room:
                room_in += hybrid_bus.room_send(out, self._bus, track.id)
        if self._bus is None:
            return mix
        if self._room:
            bus_sum += self._room.process(room_in)
        return mix + (self._glue.process(bus_sum) if self._glue else bus_sum)


def track_blocks(
    project: Path, doc: dict[str, Any], end: int, oversampled: bool = True
) -> Iterator[tuple[list[_TrackRender], list[np.ndarray]]]:
    """Every audible track of a checked document after its strip, its inserts and the duck, from
    the start of the song to frame `end`, in float32 blocks. With a Hybrid Bus they are its latency
    D late, and one more block gives the last D frames. `oversampled` is `hybrid_bus.Member`'s."""
    bus = doc["hybridBus"]
    tracks: list[_TrackRender] = []
    duck = None
    try:
        tracks.extend(_TrackRender(project, t, bus, oversampled) for t in audible(doc["tracks"]))
        duck = _duck(project, doc)
        with ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="mix") as pool:
            for start in range(0, end, BLOCK):
                stop = min(start + BLOCK, end)
                control = duck.read(start, stop)[:, 0] if duck else None

                jobs = [pool.submit(track.read, start, stop, control) for track in tracks]
                yield tracks, [job.result() for job in jobs]
        if bus:
            yield tracks, [track.flush() for track in tracks]
    finally:
        for track in tracks:
            track.source.close()
        if duck:
            duck.close()


def _on_time(late: int) -> Callable[[np.ndarray], np.ndarray]:
    """Drops the first `late` frames of what it is given, block by block: the bus's latency, not
    the song."""
    left = late

    def drop(block: np.ndarray) -> np.ndarray:
        nonlocal left
        kept = block[left:]
        left = max(left - len(block), 0)
        return kept

    return drop


def mix_blocks(project: Path, doc: dict[str, Any], end: int) -> Iterator[np.ndarray]:
    """The mix of a checked document from its start to frame `end`, in float32 blocks."""
    bus = doc["hybridBus"]
    late = hybrid_bus.LATENCY_D if bus else 0
    total, at = end + late, 0
    on_time, sums = _on_time(late), _Sums(bus)
    for tracks, outputs in track_blocks(project, doc, end):
        frames = min(BLOCK, end - at) if at < end else total - at
        block = on_time(sums.add(tracks, outputs, frames))
        at += frames
        if len(block):
            yield block


def cut(blocks: Iterator[np.ndarray], start: int, end: int) -> Iterator[np.ndarray]:
    """Frames `start` to `end` of a stream of blocks; nothing after `end` is asked for."""
    at = 0
    for block in blocks:
        part = block[max(start - at, 0) : end - at]
        if len(part):
            yield part
        at += len(block)
        if at >= end:
            return


def export_rate(params: dict[str, Any]) -> int:
    rate = params.get("sampleRate", SR)
    if rate not in RATES:
        raise fail("BAD_RATE", "A song is exported at 44.1 or 48 kHz.")
    return rate


def render_mix(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, out, range?, sampleRate?, tags? }` -> `{ path, durationSec }`; a float32
    WAV, at 44.1 kHz unless told otherwise."""
    doc, rate = checked_document(params["doc"]), export_rate(params)
    project, out = Path(params["projectDir"]), Path(params["out"])
    start, end = span(params.get("range"), song_frames(project, doc))

    progress = Steps("render.mix")
    blocks = progress.over(mix_blocks(project, doc, end), end)
    # A range renders from 0 too, so filter state is what playback would have.
    blocks = cut(blocks, start, end)
    if rate != SR:
        # In float64, here and in `render_stems`, so that the stems still sum to the mix.
        blocks = resampled((block.astype("float64") for block in blocks), to_rate(rate))
    out.parent.mkdir(parents=True, exist_ok=True)
    with WavWriter(out, 2, rate, "float32", tags=params.get("tags")) as wav:
        for block in blocks:
            wav.write(block)
    progress.at(1.0)
    return {"path": str(out), "durationSec": (end - start) / SR}


def render_stems(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, outDir, sampleRate?, tags? }` -> `{ files: [{ trackId, path }] }`: every
    audible track as it goes into the mix, after its strip and, on the Hybrid Bus, its inserts and
    the duck; a float32 WAV each. Room and Glue work on the whole bus and are in none of them."""
    doc, rate = checked_document(params["doc"]), export_rate(params)
    project, folder = Path(params["projectDir"]), Path(params["outDir"])
    frames, progress = song_frames(project, doc), Steps("render.stems")
    ids = [t["id"] for t in audible(doc["tracks"])]
    folder.mkdir(parents=True, exist_ok=True)
    # Numbered: an id or a name may not be fit for a file.
    paths = [folder / f"{n}.wav" for n in range(1, len(ids) + 1)]
    late, done = hybrid_bus.LATENCY_D if doc["hybridBus"] else 0, 0
    trims = [_on_time(late) for _ in ids]
    with ExitStack() as files, ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        wavs = [
            files.enter_context(WavWriter(p, 2, rate, "float32", tags=params.get("tags")))
            for p in paths
        ]
        converters = [Resampler(to_rate(rate)) for _ in ids] if rate != SR else []
        for _, outputs in track_blocks(project, doc, frames):
            blocks = [trim(out) for trim, out in zip(trims, outputs, strict=True)]
            done += len(blocks[0]) if blocks else 0
            if converters:
                blocks = list(
                    pool.map(lambda c, x: c.process(x.astype("float64")), converters, blocks)
                )
            for wav, block in zip(wavs, blocks, strict=True):
                wav.write(block)
            progress.at(done / frames)
        for wav, converter in zip(wavs, converters, strict=False):
            wav.write(converter.flush())
    return {"files": [{"trackId": i, "path": str(p)} for i, p in zip(ids, paths, strict=True)]}
