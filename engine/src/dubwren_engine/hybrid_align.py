"""`hybrid.align` and `hybrid.checkLoop` (SPEC §4.8.11 steps 2-4, §4.8.14): where a drop-in drum
loop sits against the guide, and whether it fits the project's tempo and bar grid at all.

Alignment is a normalized cross-correlation of onset envelopes, the loop's tiled to 8 bars against
the guide's, over every lag within one beat of the first-beat marker. Its peaks are scored by the
alias and confidence rules of §4.8.14. Nothing here edits the document: core applies the result.
"""

import math
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np
from scipy.signal import correlate

from dubwren_engine.bpm import _autocorrelation, _onset_envelope
from dubwren_engine.errors import RpcError
from dubwren_engine.loop_seam import _region
from dubwren_engine.render_mix import checked_document, track_path
from dubwren_engine.track_reader import TrackReader, read_track

SR = 44_100
N_FFT, HOP = 1024, 64  # 1.45 ms between envelope frames; the peak is refined below that
LOCAL_FRAMES = round(0.5 * SR / HOP)  # the 0.5 s local mean the §4.3 envelope subtracts
MARGIN = 16_384  # samples of context around what is compared (a multiple of HOP)
TILE_BARS = 8
ALIAS_BEATS = 1 / 16  # a peak this close to a whole number of beats from the best one is an alias
SEPARATE_BEATS = 1 / 8  # the runner-up for confidence is at least this far from the best peak
CONFIDENT = 0.5
ALTERNATIVES = 3

TEMPO_TOLERANCE = 0.01  # §4.8.11 step 2
BAR_TOLERANCE = 0.02  # §4.8.11 step 3
_TEMPO_HOP = 128
_TEMPO_MIN_SEC = 30  # a short loop is tiled to this before its tempo is estimated
_TEMPO_LOCAL_FRAMES = round(0.5 * SR / _TEMPO_HOP)  # the 0.5 s local mean, at this hop
_SEAM_SKIP_BARS = 1.9  # from this length the multiples near the loop's own length are skipped
_SEAM_SKIP_BEATS = 0.12  # ...those within this many beats of it
_TEMPO_SPAN = (0.9, 1.1)  # searched, as a ratio of the project's tempo: no octave or 3:2 to mistake
_TEMPO_STEP = 0.0005
_TEMPO_BEATS = 8  # autocorrelation is read at this many multiples of the beat lag


def _fail(code: str, message: str) -> RpcError:
    return RpcError(-32063, message, f"E_ALIGN_{code}")


def _mono(path: Path) -> np.ndarray:
    return read_track(path).mean(axis=1).astype("float32")


def _envelope(mono: np.ndarray) -> np.ndarray:
    return _onset_envelope(mono, N_FFT, HOP, LOCAL_FRAMES)


def _loop_envelope(loop: np.ndarray, frames: int) -> np.ndarray:
    """The loop's envelope for its first `frames` frames, repeated end to start (no seam
    onset), frame `i` at `i * HOP` samples after the loop's start."""
    lead = MARGIN
    idx = (np.arange(lead + frames * HOP + MARGIN) - lead) % len(loop)
    first = lead // HOP
    return _envelope(loop[idx])[first : first + frames]


def _correlation(guide: np.ndarray, loop_env: np.ndarray, first: int, lags: int) -> np.ndarray:
    """Normalized cross-correlation of `loop_env` with the guide's samples from sample
    `first * HOP`, at `lags` lags a frame apart."""
    k = len(loop_env)
    start = first * HOP - MARGIN
    need = (lags - 1 + k) * HOP + 2 * MARGIN
    excerpt = np.zeros(need, dtype="float32")
    lo, hi = max(start, 0), min(start + need, len(guide))
    if hi > lo:
        excerpt[lo - start : hi - start] = guide[lo:hi]
    env = _envelope(excerpt)[MARGIN // HOP : MARGIN // HOP + lags - 1 + k]
    numerator = correlate(env, loop_env, mode="valid", method="fft")
    energy = np.concatenate([[0.0], np.cumsum(env.astype("float64") ** 2)])
    guide_norm = np.sqrt(np.maximum(energy[k:] - energy[:-k], 0.0))[:lags]
    denominator = guide_norm * math.sqrt(float(np.sum(loop_env.astype("float64") ** 2)))
    return np.divide(numerator, denominator, out=np.zeros(lags), where=denominator > 0)


def _peaks(ncc: np.ndarray) -> list[tuple[int, float, float]]:
    """`(index, refined index, value)` of each local maximum above zero, highest first."""
    found = []
    for i in range(len(ncc)):
        left = ncc[i - 1] if i > 0 else -np.inf
        right = ncc[i + 1] if i + 1 < len(ncc) else -np.inf
        if ncc[i] > 0 and ncc[i] >= left and ncc[i] > right:
            bend = left - 2 * ncc[i] + right
            shift = 0.5 * (left - right) / bend if np.isfinite(bend) and bend < 0 else 0.0
            found.append((i, i + float(np.clip(shift, -0.5, 0.5)), float(ncc[i])))
    return sorted(found, key=lambda p: -p[2])


def choose(
    peaks: list[tuple[float, float]], beat: float, first_beat: float, tie: float
) -> dict[str, Any]:
    """§4.8.14 on `(lagSec, value)` peaks, highest first: the alias winner, the confidence and
    the top-3 lags. `tie` is how close two distances to a bar line must be to count as equal."""
    best_lag, best_value = peaks[0]

    def is_alias(lag: float) -> bool:
        # The best peak itself counts; a ripple right next to it (under half a beat) does not.
        beats = abs(lag - best_lag) / beat
        return lag == best_lag or (round(beats) >= 1 and abs(beats - round(beats)) <= ALIAS_BEATS)

    def bar_distance(lag: float) -> float:
        bar = 4 * beat
        return abs((lag - first_beat + bar / 2) % bar - bar / 2)

    # Ripples beside an alias's own peak are within 1/16 beat of it too: only the highest peak
    # of each whole-beat distance stands for it.
    by_beats: dict[int, tuple[float, float]] = {}
    for lag, value in peaks:
        if is_alias(lag):
            n = round((lag - best_lag) / beat)
            by_beats[n] = max(by_beats.get(n, (value, lag)), (value, lag))
    aliases = sorted(lag for _, lag in by_beats.values())
    winner = aliases[0]
    for lag in aliases[1:]:
        if bar_distance(lag) < bar_distance(winner) - tie:
            winner = lag
    runner_up = max(
        (
            v
            for lag, v in peaks
            if not is_alias(lag) and abs(lag - best_lag) >= SEPARATE_BEATS * beat
        ),
        default=0.0,
    )
    confidence = min(max(1 - runner_up / best_value, 0.0), 1.0)
    top = [winner]
    for lag, _ in peaks:
        if len(top) < ALTERNATIVES and all(abs(lag - t) >= ALIAS_BEATS * beat for t in top):
            top.append(lag)
    return {"lag": winner, "confidence": confidence, "alternatives": top}


def _drum_loop_and_guide(
    doc: dict[str, Any], track_id: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    tracks = {t["id"]: t for t in doc["tracks"]}
    loop = tracks.get(track_id)
    if loop is None or loop.get("drumLoop") is None:
        raise _fail("TRACK", "That track is not the drum loop.")
    guide = tracks.get(loop["drumLoop"]["guideTrackId"])
    if guide is None:
        raise _fail("GUIDE", "The drum loop's guide track is not in this project.")
    return loop, guide


class Residual(NamedTuple):
    """How far a loop is from the guide in ms (positive: late), how well the two match there (the
    normalized cross-correlation, 0 to 1), and the stretch that was compared, in seconds."""

    ms: float
    match: float
    compared: tuple[float, float]


def residual(
    project: Path, loop_track: dict[str, Any], guide_track: dict[str, Any], bpm: float
) -> Residual | None:
    """The loop, where it is placed, against the guide, by the comparison `align` makes: its first
    8 bars against the guide's, at lags up to half a beat away. `None` when one of them has no
    onsets."""
    beat, placed = 60 / bpm, loop_track["offsetSec"]
    frames = round(TILE_BARS * 4 * beat * SR / HOP)
    first = math.ceil((placed - beat / 2) * SR / HOP)
    last = math.floor((placed + beat / 2) * SR / HOP)
    loop = _mono(track_path(project, loop_track))
    start, end = _region(loop_track["loop"], len(loop))
    loop_env = _loop_envelope(loop[start:end], frames)
    with TrackReader(track_path(project, guide_track)) as guide:
        # The rest of the song is not compared, so it is not read.
        read = guide.read(0, min((last + frames) * HOP + 2 * MARGIN, guide.frames))
    if not np.any(loop_env > 0):
        return None
    peaks = _peaks(_correlation(read.mean(axis=1), loop_env, first, last - first + 1))
    if not peaks:
        return None
    _, refined, match = peaks[0]
    lag = (first + refined) * HOP / SR
    return Residual((placed - lag) * 1000, match, (placed, placed + TILE_BARS * 4 * beat))


def align(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, trackId }` -> `{ lagSec, confidence, alternatives }`."""
    doc = checked_document(params["doc"])
    project = Path(params["projectDir"])
    loop_track, guide_track = _drum_loop_and_guide(doc, params["trackId"])
    bpm = doc["bpm"]["value"]
    if bpm is None:
        raise _fail("NO_TEMPO", "Set the project's tempo before aligning a loop.")
    beat, first_beat = 60 / bpm, doc["bpm"]["firstBeatSec"]
    loop, guide = _mono(track_path(project, loop_track)), _mono(track_path(project, guide_track))
    # The loop plays its region (`drum_loop_load` cuts it to whole bars), so that is what repeats.
    start, end = _region(loop_track["loop"], len(loop))
    loop = loop[start:end]
    # An offset cannot be negative (§4.5), so the window starts no earlier than the song.
    first = math.ceil(max(0.0, first_beat - beat) * SR / HOP)
    last = math.floor((first_beat + beat) * SR / HOP)
    frames = round(TILE_BARS * 4 * beat * SR / HOP)
    loop_env = _loop_envelope(loop, frames)
    if not np.any(loop_env > 0):
        raise _fail("SILENT", "Couldn't find any onsets in the loop.")
    ncc = _correlation(guide, loop_env, first, last - first + 1)
    peaks = _peaks(ncc)
    if not peaks:
        raise _fail("SILENT", "Couldn't find any onsets in the guide.")
    lags = [((first + refined) * HOP / SR, value) for _, refined, value in peaks]
    picked = choose(lags, beat, first_beat, tie=HOP / SR)
    return {
        "lagSec": round(picked["lag"], 6),
        "confidence": round(picked["confidence"], 3),
        "alternatives": [round(lag, 6) for lag in picked["alternatives"]],
    }


def _loop_bpm(mono: np.ndarray, project_bpm: float) -> float | None:
    """The loop's tempo near the project's: the beat lag whose first few multiples all line up in
    the envelope's autocorrelation. Finer than `analyze.bpm`, which a 1 % call needs."""
    fps = SR / _TEMPO_HOP
    beat_frames = 60 * fps / project_bpm
    if len(mono) / _TEMPO_HOP < 2 * beat_frames * _TEMPO_SPAN[0]:
        return None  # under two beats: not enough to tell a tempo
    reps = math.ceil(_TEMPO_MIN_SEC * SR / len(mono))
    envelope = _onset_envelope(np.tile(mono, reps), N_FFT, _TEMPO_HOP, _TEMPO_LOCAL_FRAMES)
    if not np.any(envelope > 1e-6):
        return None
    ac = _autocorrelation(envelope)
    bpms = project_bpm * np.arange(_TEMPO_SPAN[0], _TEMPO_SPAN[1], _TEMPO_STEP)
    multiples = np.arange(1, _TEMPO_BEATS + 1)[:, None]
    lags = 60 * fps / bpms[None, :] * multiples
    score = np.interp(lags, np.arange(len(ac)), ac, right=0.0)
    if len(mono) / _TEMPO_HOP >= _SEAM_SKIP_BARS * 4 * beat_frames:
        # A loop that is not a whole number of beats long repeats with a seam, and the
        # autocorrelation peaks at the loop's length: skip the multiples that land near it, they
        # read the seam. A shorter loop has only its length to go on, so there they stay.
        period = len(mono) / _TEMPO_HOP
        near = np.abs(lags - np.maximum(np.round(lags / period), 1) * period) <= (
            _SEAM_SKIP_BEATS * beat_frames
        )
        score = np.where(near, 0.0, score)
    return float(bpms[int(np.argmax(score.sum(axis=0)))])


def check_loop(params: dict[str, Any]) -> dict[str, Any]:
    """`{ wav, bpm }` -> `{ loopBpm, bpmOffPct, blocked, message, bars, lengthSec, warnings }`."""
    project_bpm = float(params["bpm"])
    mono = _mono(Path(params["wav"]))
    bar = 4 * 60 / project_bpm
    length = len(mono) / SR
    bars = max(1, round(length / bar))
    warnings = []
    if (off := abs(length - bars * bar) / bar) > BAR_TOLERANCE:
        warnings.append(
            f"This loop is {off:.0%} of a bar away from {bars} whole "
            f"bar{'s' if bars > 1 else ''} at {project_bpm:g} BPM."
        )
    loop_bpm = _loop_bpm(mono, project_bpm)
    result: dict[str, Any] = {
        "loopBpm": None,
        "bpmOffPct": None,
        "blocked": False,
        "message": None,
        "bars": bars,
        "lengthSec": round(length, 6),
        "warnings": warnings,
    }
    if loop_bpm is None:
        warnings.append(
            "Couldn't estimate this loop's tempo, so it was not checked against the project's."
        )
        return result
    off = loop_bpm / project_bpm - 1
    result.update(loopBpm=round(loop_bpm, 2), bpmOffPct=round(100 * off, 2))
    if abs(off) > TEMPO_TOLERANCE:
        result["blocked"] = True
        # The search stops at the edge of its span, so a number there would be a guess.
        how = (
            f"about {loop_bpm:.1f} BPM, {abs(off):.1%} {'faster' if off > 0 else 'slower'}"
            if abs(off) < _TEMPO_SPAN[1] - 1 - 0.005
            else f"not near {project_bpm:g} BPM"
        )
        result["message"] = (
            f"This loop is {how}, and the project is {project_bpm:g} BPM. Loops can't be "
            "stretched yet, so use one at the project's tempo."
        )
    return result
