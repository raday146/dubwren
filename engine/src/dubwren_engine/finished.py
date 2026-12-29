"""`render.preview` and `render.finished` (SPEC §4.7.3, §4.7.4): the finished song of a project, as
one file that is kept in `cache/master/` and cut from.

A part of a file is that part of the file: nothing is rendered twice, so neither Room's tail nor
the limiter's past has to be brought back. The file is what an export at 44.1 kHz writes, and such
an export leaves it too. A project keeps the few that were used last, each under the key of its
gains (§4.7.4), so that going back to a sound that was just tried renders nothing.
"""

import ctypes
import os
import re
import shutil
import time
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np
import soundfile as sf

from dubwren_engine import render_mix
from dubwren_engine.master_presets import effective
from dubwren_engine.meters import LoudnessMeter
from dubwren_engine.render_master import gains_key, metered, render_master
from dubwren_engine.track_reader import SR
from dubwren_engine.wav_writer import WavWriter

# The only names that are ever removed from `cache/master/`.
_SONG = re.compile(r"[0-9a-f]{32}\.(wav|npy)")
_CUT = re.compile(r"[0-9a-f]{32}-\d+-\d+\.wav")
_HALF = re.compile(r"[0-9a-f]{32}(-\d+-\d+)?\.(wav|npy)\.tmp")
_SONGS_KEPT = 3  # one for each sound
_CUTS_KEPT = 2  # the app may still be loading the one before


class _Song(NamedTuple):
    key: str
    wav: Path
    mix: Path  # the mix's loudness, as the meter keeps it: one number per 100 ms
    frames: int


def _complete(wav: Path, mix: Path, frames: int, frame_bytes: int) -> bool:
    """Both files are there and complete."""
    try:
        np.load(mix)
        return sf.info(wav).frames == frames and wav.stat().st_size >= frames * frame_bytes
    except (OSError, ValueError, EOFError, sf.LibsndfileError):
        return False


def _whole(song: _Song) -> bool:
    return _complete(song.wav, song.mix, song.frames, 6)  # 24-bit stereo


def _song(project: Path, doc: dict[str, Any]) -> _Song:
    folder, frames = project / "cache/master", render_mix.song_frames(project, doc)
    key = gains_key(project, doc, effective(doc["master"]), SR, frames)
    return _Song(key, folder / f"{key}.wav", folder / f"{key}.npy", frames)


def _metered(params: dict[str, Any], meter: LoudnessMeter) -> dict[str, Any]:
    """`render_master`, with the mix measured on its way."""

    def heard(mix: Iterable[np.ndarray]) -> Iterator[np.ndarray]:
        for block in mix:
            meter.add(block)
            yield block

    return render_master(params, heard)


def _keep(song: _Song, meter: LoudnessMeter) -> None:
    """Makes `song`, whose audio is in place, the newest that the project keeps."""
    tmp = song.mix.with_name(song.mix.name + ".tmp")
    with tmp.open("wb") as file:
        np.save(file, meter.hops())
    os.replace(tmp, song.mix)
    _prune(song.wav.parent)


def _finished(project: Path, doc: dict[str, Any]) -> _Song:
    """The finished song of `doc` at 44.1 kHz; rendered when the project does not have it."""
    song = _song(project, doc)
    if _whole(song):
        os.utime(song.mix)  # used last
        return song
    folder = song.wav.parent
    folder.mkdir(parents=True, exist_ok=True)
    _remove(folder, _HALF)  # what a killed engine left
    params = {"doc": doc, "projectDir": str(project), "out": str(song.wav), "sampleRate": SR}
    song.wav.unlink(missing_ok=True)  # damaged
    meter = LoudnessMeter(SR)
    _metered(params, meter)
    _keep(song, meter)
    return song


def _clone(source: Path, target: Path) -> None:
    """A copy that takes no room until one of the two is written to; `OSError` where the disk has
    none. (`cp -c` would make a full copy then.)"""
    clonefile = getattr(ctypes.CDLL(None, use_errno=True), "clonefile", None)
    if clonefile is None:
        raise OSError("This system has no clonefile.")
    if clonefile(os.fsencode(source), os.fsencode(target), 0) != 0:
        raise OSError(ctypes.get_errno(), "The file could not be cloned.")


def render_export(params: dict[str, Any]) -> dict[str, Any]:
    """`render_master`. An export of the whole song at 44.1 kHz is the finished song, so a clone of
    it is kept: the preview after it has nothing to render."""
    if params["sampleRate"] != SR or params.get("range") is not None:
        return render_master(params)
    meter = LoudnessMeter(SR)
    result = _metered(params, meter)
    try:
        song = _song(Path(params["projectDir"]), render_mix.checked_document(params["doc"]))
        if not _whole(song):
            _remove(song.wav.parent, _HALF)
            tmp = song.wav.with_name(song.wav.name + ".tmp")
            _clone(Path(params["out"]), tmp)
            os.replace(tmp, song.wav)
            _keep(song, meter)
    except OSError:
        pass  # only a shortcut: without it the next preview renders
    return result


def _remove(folder: Path, names: re.Pattern[str], keep: Iterable[str] = ()) -> None:
    for path in folder.iterdir():
        if names.fullmatch(path.name) and path.name not in keep:
            path.unlink(missing_ok=True)


def _prune(folder: Path) -> None:
    """Leaves the songs and the cuts that were used last. The loudness of a cut's mix stays with it,
    so that it can be used without its song."""
    paths = sorted(folder.iterdir(), key=lambda p: p.stat().st_mtime_ns, reverse=True)
    songs = list(dict.fromkeys(p.stem for p in paths if _SONG.fullmatch(p.name)))[:_SONGS_KEPT]
    cuts = [p.name for p in paths if _CUT.fullmatch(p.name)][:_CUTS_KEPT]
    levels = {f"{key}.npy" for key in [*songs, *(name.split("-")[0] for name in cuts)]}
    _remove(folder, _SONG, keep={*levels, *(f"{key}.wav" for key in songs)})
    _remove(folder, _CUT, keep=cuts)


def _loudness(hops: np.ndarray) -> float | None:
    found = LoudnessMeter.of(SR, hops).integrated()
    return None if found is None else round(found, 2)


def render_finished(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, out }` -> `{ path, renderMs }`: the whole finished song at `out`,
    without a second copy of the audio where the disk allows it."""
    began = time.monotonic()
    doc, project = render_mix.checked_document(params["doc"]), Path(params["projectDir"])
    out = Path(params["out"])
    song = _finished(project, doc)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    try:
        os.link(song.wav, out)
    except OSError:  # a disk without links
        shutil.copyfile(song.wav, out)
    return {"path": str(out), "renderMs": round((time.monotonic() - began) * 1000)}


def render_preview(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, range }` -> `{ path, durationSec, lufsI, shortTermMaxLufs, truePeakDbtp,
    lra, mixLufsI, songMixLufsI, renderMs }`: the range of the finished song as 32-bit float, which
    holds every 24-bit sample exactly and is what the app's loader reads. Also what the master reads
    there, how loud the mix is there, and the mix as a whole."""
    began = time.monotonic()
    doc, project = render_mix.checked_document(params["doc"]), Path(params["projectDir"])
    start, end = render_mix.span(params["range"], render_mix.song_frames(project, doc))
    song = _song(project, doc)
    out = song.wav.with_name(f"{song.key}-{start}-{end}.wav")
    if _complete(out, song.mix, end - start, 8):
        os.utime(out)  # used last
    else:
        _finished(project, doc)
        with sf.SoundFile(song.wav) as file, WavWriter(out, 2, SR, "float32") as cut:
            file.seek(start)
            cut.write(file.read(end - start, dtype="float32", always_2d=True))
    _prune(out.parent)
    meters = metered(out)
    levels = meters.levels()
    hop = SR // 10
    hops = np.load(song.mix)
    return {
        "path": str(out),
        "durationSec": (end - start) / SR,
        "lufsI": levels["lufsI"],
        "shortTermMaxLufs": meters.short_term_max(),
        "truePeakDbtp": levels["truePeakDbtp"],
        "lra": levels["lra"],
        "mixLufsI": _loudness(hops[round(start / hop) : round(end / hop)]),
        "songMixLufsI": _loudness(hops),
        "renderMs": round((time.monotonic() - began) * 1000),
    }
