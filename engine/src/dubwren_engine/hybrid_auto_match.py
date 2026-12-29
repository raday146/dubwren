"""`hybrid.autoMatch` (SPEC §4.8.13 Auto-Match, §4.8.14, `autoMatchVersion: 1`): the whole of
Auto-Match, as a patch of document values and the `AutoMatchRecord` that says what it was made from.

The engine only measures. The patch maps root-relative JSON Pointers (RFC 6901) to scalar values;
the caller applies it, creating the objects and arrays on the way (an integer token is an array
index), as one undo step. Nothing in the document is edited here.

Auto-Match reads the key track's file and the guide's file, never the document's own Auto-Match
settings, so a second run on unchanged inputs gives the same values (idempotence). A pointer in
`hybridBus.touched` is never written in `fill` mode; `reset` writes it too.
"""

import copy
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np

from dubwren_engine import auto_match as analysis
from dubwren_engine import hybrid_align, hybrid_bus, notify
from dubwren_engine.errors import RpcError
from dubwren_engine.loudness import integrated_lufs
from dubwren_engine.render_mix import (
    _duck_control,
    _is_loop,
    _loop_of,
    _strip,
    audible,
    checked_document,
    track_path,
)
from dubwren_engine.track_reader import read_track

VERSION = 1
SOURCE = "source/source.44k1.wav"  # the conformed source (§4.2)

# Step 6: defaults only, never analyzed.
_DUCK = {"depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120}
_ROOM_IR, _ROOM_SEND_DB = "small-room-a", -18

# Step 7 (glue)
SR = analysis.SR
LEVELS_SEC = 30  # how much of the repeating loop its tone and loudness are measured over
WINDOW_SEC = 30  # the loudest stretch of the source this long is what the bisect renders
_BLOCK = round(0.4 * SR)  # a 400 ms block
_SILENT_MEAN_SQUARE = 1e-7  # a block with a mean square below this (-70 dBFS) is silent
_WORKERS = 4  # threads for the measurements that do not depend on each other
_TARGET_DB, _TOLERANCE_DB, _MAX_ITERATIONS = 1.5, 0.1, 12
_GRID_DB, _GRID_DIGITS = 0.1, 1  # the threshold is written on this grid
_THRESHOLD_RANGE_DB = (-40.0, 0.0)
_MAKEUP_RANGE_DB = (0.0, 6.0)
_GAIN_LIMIT_DB = analysis._GAIN_LIMIT_DB  # autoGainDb's range, as in step 5


def _fail(code: str, message: str) -> RpcError:
    return RpcError(-32065, message, f"E_MATCH_{code}")


def pointer(*tokens: str) -> str:
    """A JSON Pointer to `tokens` (RFC 6901 escaping)."""
    return "".join("/" + t.replace("~", "~0").replace("/", "~1") for t in tokens)


def _index(node: list[Any], token: str) -> int:
    """Where `token` is in an array: the element with that `id` (`/tracks/<trackId>/...`, as in
    `touched`), else an integer index, which may be past the end."""
    for i, item in enumerate(node):
        if isinstance(item, dict) and item.get("id") == token:
            return i
    if token.isdigit():
        return int(token)
    raise KeyError(token)


def set_pointer(doc: dict[str, Any], path: str, value: Any) -> None:
    """Sets `path` in `doc`, creating the objects and arrays on the way (an integer token makes an
    array, a short array is padded with `None`; `None` at an array index drops that element and the
    ones after it). In an array of objects with an `id`, a token is
    that id: `/tracks/<trackId>/offsetSec`."""
    tokens = [t.replace("~1", "/").replace("~0", "~") for t in path.split("/")[1:]]
    node: Any = doc
    for i, token in enumerate(tokens):
        last = i == len(tokens) - 1
        if isinstance(node, list):
            key: Any = _index(node, token)
            if last and value is None:  # `null` at an index: the array ends before it
                del node[key:]
                return
            node.extend([None] * (key + 1 - len(node)))
        else:
            key = token
        if last:
            node[key] = value
            return
        if (node[key] if isinstance(node, list) else node.get(key)) is None:
            node[key] = [] if tokens[i + 1].isdigit() else {}
        node = node[key]


class _Patch:
    """What Auto-Match writes: pointer -> value, minus the pointers the user edited (`fill`)."""

    def __init__(self, blocked: set[str]) -> None:
        self.values: dict[str, Any] = {}
        self._blocked = blocked

    def put(self, path: str, value: Any) -> bool:
        if path in self._blocked:
            return False
        self.values[path] = value
        return True

    def blocked(self, path: str) -> bool:
        return path in self._blocked


def _setup(params: dict[str, Any]) -> dict[str, Any]:
    """The document, checked, and the tracks Auto-Match is about."""
    doc = checked_document(params["doc"])
    bus = doc["hybridBus"]
    if bus is None:
        raise _fail("NO_BUS", "This project has no Hybrid Bus to match.")
    tracks = {t["id"]: t for t in doc["tracks"]}
    key = tracks.get(bus["keyTrackId"])
    if key is None or key.get("drumLoop") is None:
        raise _fail("NO_KEY", "Load a drum loop first: the Hybrid Bus has no key track.")
    guide = tracks.get(key["drumLoop"]["guideTrackId"])
    if guide is None:
        raise _fail("GUIDE", "The drum loop's guide track is not in this project.")
    if doc["bpm"]["value"] is None:
        raise _fail("NO_TEMPO", "Set the project's tempo before matching a loop.")
    return {"doc": doc, "bus": bus, "key": key, "guide": guide}


def _timing(
    ctx: dict[str, Any], project: Path, patch: _Patch, mode: str
) -> tuple[float, list[float], list[str]]:
    """Step 1: `hybrid.align` against the guide, under the rules of §4.8.14. Returns the key
    track's placement afterwards, the lags found and the warnings.

    A lag with a confidence below 0.5 is not applied (the user picks one from the alternatives);
    a placement the user set by hand (`offsetSec` or `nudgeMs` in `touched`) stays, in `fill`."""
    key = ctx["key"]
    found = hybrid_align.align({"doc": ctx["doc"], "projectDir": project, "trackId": key["id"]})
    lag, confidence, alternatives = found["lagSec"], found["confidence"], found["alternatives"]
    track, drum = pointer("tracks", key["id"]), pointer("tracks", key["id"], "drumLoop")
    warnings = []
    confident = confidence >= hybrid_align.CONFIDENT
    if not confident:
        warnings.append("alignment-uncertain")
    placement = key["offsetSec"]
    if mode == "fill" and any(patch.blocked(p) for p in (f"{track}/offsetSec", f"{drum}/nudgeMs")):
        return placement, alternatives, warnings  # the placement is the user's
    align = f"{drum}/align"
    if confident:
        patch.put(f"{align}/lagSec", lag)
        patch.put(f"{align}/method", "auto")
        patch.put(f"{drum}/nudgeMs", 0)
        placement = lag
        patch.put(f"{track}/offsetSec", placement)
    else:
        # Keep the run for the user to pick from; `offsetSec` does not move.
        if key["drumLoop"]["align"] is None:
            patch.put(f"{align}/lagSec", 0)
            patch.put(f"{align}/method", "auto")
    patch.put(f"{align}/confidence", confidence)
    # Always `ALTERNATIVES` pointers: a `null` for each lag this run did not find ends the array
    # there, so a shorter run does not leave the last run's lags behind.
    for i in range(hybrid_align.ALTERNATIVES):
        patch.put(f"{align}/alternatives/{i}", alternatives[i] if i < len(alternatives) else None)
    return placement, alternatives, warnings


def _tempo_warning(ctx: dict[str, Any]) -> list[str]:
    """`tempo-mismatch` when the loop's own tempo (measured on load) is more than 1 % off the
    project's, which loading refuses but a changed project tempo can bring about."""
    loop_bpm, bpm = ctx["key"]["drumLoop"].get("loopBpm"), ctx["doc"]["bpm"]["value"]
    if loop_bpm and abs(loop_bpm / bpm - 1) > hybrid_align.TEMPO_TOLERANCE:
        return ["tempo-mismatch"]
    return []


def _source(project: Path) -> Path:
    source = project / SOURCE
    if not source.is_file():
        raise _fail("NO_SOURCE", "The project's conformed source is missing.")
    return source


def _audio(project: Path, ctx: dict[str, Any]) -> dict[str, np.ndarray]:
    """The conformed source, the guide as its variant selects it (its fader and mute are
    ignored: read at file level), and one period of the key track's seam-treated loop."""
    loop = Path(_loop_of(project, ctx["key"], project / "cache/loops")["loopFile"])
    return {
        "source": read_track(_source(project)),
        "guide": read_track(track_path(project, ctx["guide"])),
        "loop": read_track(loop),
    }


def _effective(doc: dict[str, Any], key_id: str) -> tuple[float | None, float, float]:
    """The key track's low-pass frequency (`None` when off) and shelf gains, as the bus will have
    them: Auto-Match's values and, where the user edited them, theirs."""
    insert = doc["hybridBus"]["inserts"].get(key_id, {})
    bandwidth, tone = insert.get("bandwidth"), insert.get("tone")
    freq = bandwidth.get("freqHz") if bandwidth and bandwidth.get("enabled") else None
    low, high = (tone["lowGainDb"], tone["highGainDb"]) if tone and tone["enabled"] else (0.0, 0.0)
    return freq, low, high


def _put_tone(patch: _Patch, insert: str, low: float, high: float) -> None:
    patch.put(f"{insert}/tone/enabled", True)
    patch.put(f"{insert}/tone/lowGainDb", low)
    patch.put(f"{insert}/tone/highGainDb", high)


def _analysis(
    ctx: dict[str, Any],
    audio: dict[str, np.ndarray],
    placement: float,
    cliff_hz: float | None,
    patch: _Patch,
    pool: ThreadPoolExecutor,
) -> tuple[dict[str, Any], list[str], float | None]:
    """Steps 2-5: swing, bandwidth (`cliff_hz`, measured by the caller), tone and loudness. The
    measurements that do not depend on each other run on `pool`. Returns the swing, the warnings
    and the guide's loudness (`None` when there is no overlap or it is silent)."""
    doc, key = ctx["doc"], ctx["key"]
    insert = pointer("hybridBus", "inserts", key["id"])
    region, placed, start = analysis.overlap(audio["guide"], audio["loop"], placement)
    warnings: list[str] = []
    patch.put(f"{insert}/bandwidth/enabled", True)
    patch.put(f"{insert}/bandwidth/freqHz", cliff_hz)
    patch.put(f"{insert}/bandwidth/slope", 24)
    if len(region) == 0 or len(audio["loop"]) == 0:
        warnings.append("no-overlap")
        swing: dict[str, Any] = {"grid": None, "guidePct": None, "loopPct": None}
        gain, guide_level = 0.0, None
        _put_tone(patch, insert, 0.0, 0.0)
    else:
        # The loop repeats exactly, so its spectrum and loudness are those of a few dozen
        # repeats: whole periods covering `LEVELS_SEC`, not all four minutes of them.
        period = len(audio["loop"])
        levels = placed[: -(-LEVELS_SEC * SR // period) * period]
        bpm = doc["bpm"]
        found = pool.submit(
            analysis.swing, region, placed, bpm["value"], bpm["firstBeatSec"], start / SR
        )
        guide_lufs = pool.submit(integrated_lufs, region, SR)
        guide_level = guide_lufs.result()
        _put_tone(patch, insert, *analysis.tone(region, levels))
        # Step 5 sees the loop after steps 3-4 as the bus will have them, the user's edits included.
        measured = analysis.auto_gain_db(
            region, levels, *_effective(_with(doc, patch), key["id"]), guide_level
        )
        if measured is None:
            warnings.append("loudness-unavailable")
        gain = 0.0 if measured is None else measured
        result = found.result()
        warnings += result["warnings"]
        swing = {k: result[k] for k in ("grid", "guidePct", "loopPct")}
    patch.put(f"{insert}/autoGainDb", gain)
    return swing, warnings, guide_level


def _defaults(ctx: dict[str, Any], patch: _Patch) -> None:
    """Step 6: ducking and room at their defaults; the room sends are for the key track and the
    duck targets."""
    duck, room = pointer("hybridBus", "duck"), pointer("hybridBus", "room")
    for name, value in _DUCK.items():
        patch.put(f"{duck}/{name}", value)
    patch.put(f"{duck}/enabled", True)
    patch.put(f"{room}/enabled", True)
    patch.put(f"{room}/irId", _ROOM_IR)
    for track_id in [ctx["key"]["id"], *ctx["bus"]["duckTargetIds"]]:
        patch.put(pointer("hybridBus", "room", "sends", track_id), _ROOM_SEND_DB)


def _with(doc: dict[str, Any], patch: _Patch) -> dict[str, Any]:
    """`doc` with the patch applied."""
    out = copy.deepcopy(doc)
    for path, value in patch.values.items():
        set_pointer(out, path, value)
    # A `freqHz` the user touched is not in the patch; where the document has no value for it,
    # the low-pass has no frequency (off), not a missing field.
    for insert in out["hybridBus"]["inserts"].values():
        if insert.get("bandwidth") is not None:
            insert["bandwidth"].setdefault("freqHz", None)
    return out


class GlueFit(NamedTuple):
    """What the bisect found: the threshold (0.1 dB steps), the mean gain reduction there, how many
    steps it took, and whether the reduction is within the tolerance of the target."""

    thresholdDb: float
    reductionDb: float
    iterations: int
    reached: bool


def loudest_window(source: np.ndarray) -> int:
    """The first frame of the loudest `WINDOW_SEC` of `source` (mean square, a 1 s hop; the
    earliest one when several are as loud); 0 for a source that is no longer than that."""
    size = WINDOW_SEC * SR
    if len(source) <= size:
        return 0
    energy = np.concatenate([[0.0], np.cumsum(np.mean(source.astype("float64") ** 2, axis=1))])
    starts = np.arange(0, len(source) - size + 1, SR)
    return int(starts[np.argmax(energy[starts + size] - energy[starts])])


def _block_mean_square(x: np.ndarray) -> np.ndarray:
    """The mean square of each whole 400 ms block of `x` (all channels together)."""
    blocks = len(x) // _BLOCK
    shape = (blocks, _BLOCK, x.shape[1])
    return (x[: blocks * _BLOCK].astype("float64").reshape(shape) ** 2).mean(axis=(1, 2))


def reduction_db(bus_sum: np.ndarray, glue: dict[str, Any], threshold_db: float) -> float:
    """The mean gain reduction of the glue compressor at `threshold_db` over the non-silent 400 ms
    blocks of `bus_sum`: the compressor on its own (no makeup, no parallel mix), the level of each
    block before against after. 0 when no block is loud enough."""
    wet = hybrid_bus.glue(
        bus_sum, {**glue, "thresholdDb": threshold_db, "makeupDb": 0.0, "mixPct": 100.0}
    )
    dry, wet_out = _block_mean_square(bus_sum), _block_mean_square(wet)
    loud = dry > _SILENT_MEAN_SQUARE
    return float(np.mean(10 * np.log10(dry[loud] / wet_out[loud]))) if loud.any() else 0.0


def glue_fit(
    bus_sum: np.ndarray,
    glue: dict[str, Any],
    bracket: tuple[float, float] = _THRESHOLD_RANGE_DB,
) -> GlueFit:
    """Step 7: bisect `thresholdDb` in [-40, 0] (on a 0.1 dB grid, so that what is written is what
    was measured) until the mean gain reduction is 1.5 dB, give or take 0.1, in at most 12 steps. A
    step's threshold is measured together with the two that the next step may want, which run at the
    same time (the kernel works without the GIL). A lower threshold reduces more. When the target
    cannot be reached (the material is too quiet to be compressed even at -40 dB) the closest
    threshold tried comes back with `reached` false."""
    low, high = bracket
    best = GlueFit(low, 0.0, 0, False)
    best_error = np.inf
    measured: dict[float, float] = {}

    def middle(a: float, b: float) -> float:
        return round((a + b) / 2, _GRID_DIGITS)

    with ThreadPoolExecutor(max_workers=3) as pool:
        for i in range(1, _MAX_ITERATIONS + 1):
            threshold = middle(low, high)
            if threshold not in measured:
                batch = [threshold, middle(low, threshold), middle(threshold, high)]
                found = pool.map(lambda t: reduction_db(bus_sum, glue, t), batch)
                measured.update(zip(batch, found, strict=True))
            reduction = measured[threshold]
            error = abs(reduction - _TARGET_DB)
            if error <= best_error:
                best_error, best = error, GlueFit(threshold, reduction, i, error <= _TOLERANCE_DB)
            if error <= _TOLERANCE_DB or high - low <= _GRID_DB:
                break
            low, high = (threshold, high) if reduction > _TARGET_DB else (low, threshold)
    return best._replace(iterations=i)


def _window(audio: np.ndarray, offset: int, start: int, frames: int, loop: bool) -> np.ndarray:
    """`frames` frames from `start` of a track whose `audio` begins `offset` frames in (a loop
    repeating), as `track_reader.Placed` reads it."""
    out = np.zeros((frames, audio.shape[1]))
    at = np.arange(start, start + frames) - offset
    there = at >= 0 if loop else (at >= 0) & (at < len(audio))
    out[there] = audio[at[there] % len(audio)]
    return out


def _members(
    project: Path,
    doc: dict[str, Any],
    start: int,
    frames: int,
    key_id: str,
    only: str | None = None,
) -> dict[str, np.ndarray]:
    """The output of each audible member (or of `only` that one) over `frames` from `start`, as
    `render.mix` makes it: through its inserts, the duck and the sat slot. The bus counts as on
    and the key track as audible, whatever the document says (the user may switch either on after
    matching, and `inputsHash` has neither)."""
    bus = {**doc["hybridBus"], "enabled": True}
    soloing = any(t["solo"] for t in doc["tracks"] if t["id"] != key_id)
    tracks = [
        {**t, "mute": False, "solo": soloing} if t["id"] == key_id else t for t in doc["tracks"]
    ]
    control = _duck_control(project, {**doc, "tracks": tracks, "hybridBus": bus}, start + frames)
    control = None if control is None else control[start:]

    def output(track: dict[str, Any]) -> np.ndarray:
        loop = _is_loop(track)
        path = (
            Path(_loop_of(project, track, project / "cache/loops")["loopFile"])
            if loop
            else track_path(project, track)
        )
        placed = _window(read_track(path), round(track["offsetSec"] * SR), start, frames, loop)
        return hybrid_bus.member(_strip(placed, track), bus, track["id"], control)

    wanted = [t for t in audible(tracks) if t["id"] in bus["members"] and only in (None, t["id"])]
    with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        return dict(zip([t["id"] for t in wanted], pool.map(output, wanted), strict=True))


class _BusSum(NamedTuple):
    """The bus's sum just before the glue, and the key track's own part of it."""

    total: np.ndarray
    key: np.ndarray


def _bus_sum(
    outputs: dict[str, np.ndarray], bus: dict[str, Any], frames: int, key_id: str
) -> _BusSum:
    """The sum of the members' `outputs` with the room's return added, just before the glue.
    `key` is the part of it that comes of the key track: its output and its own room return."""
    bus = {**bus, "enabled": True}
    total = np.zeros((frames + hybrid_bus.LATENCY_D, 2), dtype="float32")
    room_in = np.zeros_like(total)
    for track_id, out in outputs.items():
        total += out
        room_in += hybrid_bus.room_send(out, bus, track_id)
    key = outputs.get(key_id, np.zeros_like(total))
    key = key + hybrid_bus.room_return(hybrid_bus.room_send(key, bus, key_id), bus)
    total += hybrid_bus.room_return(room_in, bus)
    return _BusSum(total[hybrid_bus.LATENCY_D :], key[hybrid_bus.LATENCY_D :])


def _window_of(audio: dict[str, np.ndarray]) -> tuple[int, int]:
    """Where the glue is fitted: the first frame and the length of the loudest stretch."""
    start = loudest_window(audio["source"])
    return start, min(WINDOW_SEC * SR, len(audio["source"]) - start)


def _fit_glue(
    patch: _Patch, work: dict[str, Any], summed: np.ndarray, near: float | None = None
) -> list[str]:
    """Step 7: the threshold and makeup that give `summed` 1.5 dB of gain reduction. Returns the
    warnings. `near` is a threshold to try first, when the bus has only moved a little since the
    last fit: the bisect starts in a 2 dB bracket around it, and in the whole range only if that
    does not reach the target."""
    glue = work["hybridBus"]["glue"]
    if not (_block_mean_square(summed) > _SILENT_MEAN_SQUARE).any():
        return ["glue-unavailable"]
    warnings = []
    at = pointer("hybridBus", "glue")
    if patch.blocked(f"{at}/thresholdDb"):
        threshold = glue["thresholdDb"]  # the user's: the makeup follows it
        reduction = reduction_db(summed, glue, threshold)
    else:
        fit = None
        if near is not None:
            low, high = _THRESHOLD_RANGE_DB
            fit = glue_fit(summed, glue, (max(low, near - 1), min(high, near + 1)))
        if fit is None or not fit.reached:
            fit = glue_fit(summed, glue)
        threshold, reduction = fit.thresholdDb, fit.reductionDb
        if not fit.reached:
            warnings.append("glue-target-missed")
    patch.put(f"{at}/enabled", True)
    patch.put(f"{at}/thresholdDb", threshold)
    makeup = float(np.clip(round(reduction, 1), *_MAKEUP_RANGE_DB))
    patch.put(f"{at}/makeupDb", makeup + 0.0)  # `+ 0.0`: clip keeps -0.0, which JSON would write
    return warnings


def _trim_to_guide(
    patch: _Patch, work: dict[str, Any], summed: _BusSum, key_id: str, guide_level: float | None
) -> float:
    """Step 5b: step 5 reads the key track at file level, but the bus also colours its level (the
    sat slot, the room's return, and a glue that acts on the key track alone more than on the mix
    it was fitted to). Once the glue is fitted, the key track on its own is measured through the
    whole bus once, and `autoGainDb` takes up the difference to the guide, within the same limit.
    `work` is the document with the patch applied. Returns the dB it moved by (0 when it did
    not)."""
    at = pointer("hybridBus", "inserts", key_id, "autoGainDb")
    if guide_level is None or at not in patch.values or patch.blocked(at):
        return 0.0
    bus = {**work["hybridBus"], "enabled": True}
    level = integrated_lufs(hybrid_bus.master_sum(summed.key, bus), SR)
    if level is None:
        return 0.0
    gain = round(
        float(np.clip(patch.values[at] + guide_level - level, -_GAIN_LIMIT_DB, _GAIN_LIMIT_DB)), 1
    )
    moved = gain + 0.0 - patch.values[at]
    patch.put(at, gain + 0.0)
    return moved


def _glued(
    project: Path,
    ctx: dict[str, Any],
    audio: dict[str, np.ndarray],
    patch: _Patch,
    guide_level: float | None,
) -> list[str]:
    """Steps 7 and 5b: the glue fitted over the loudest stretch of the source, with steps 1-6
    applied; then the key track's gain trimmed to the guide through the whole bus, and the glue
    fitted again. Returns the warnings."""
    key_id = ctx["key"]["id"]
    start, frames = _window_of(audio)
    work = _with(ctx["doc"], patch)
    outputs = _members(project, work, start, frames, key_id)
    summed = _bus_sum(outputs, work["hybridBus"], frames, key_id)
    warnings = _fit_glue(patch, work, summed.total)
    work = _with(ctx["doc"], patch)
    moved = _trim_to_guide(patch, work, summed, key_id, guide_level)
    if not moved:
        return warnings
    # The key track's gain moved the sum, and the threshold with it, about as far.
    near = patch.values.get(pointer("hybridBus", "glue", "thresholdDb"))
    work = _with(ctx["doc"], patch)
    if (work["hybridBus"]["inserts"].get(key_id, {}).get("sat") or {}).get("enabled"):
        # A sat is not linear, so the key track is rendered again; the others have not changed.
        outputs |= _members(project, work, start, frames, key_id, only=key_id)
        total = _bus_sum(outputs, work["hybridBus"], frames, key_id).total
    else:
        total = summed.total + (10 ** (moved / 20) - 1) * summed.key
    return _fit_glue(patch, work, total, None if near is None else near + moved)


def _digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _file_digests(project: Path, ctx: dict[str, Any]) -> dict[str, Any]:
    """The files the match is made from: their paths and sha256."""
    guide, loop = track_path(project, ctx["guide"]), track_path(project, ctx["key"])
    return {
        "source": _digest(_source(project)),
        "guide": {"path": str(guide.relative_to(project)), "sha256": _digest(guide)},
        "loop": {"path": str(loop.relative_to(project)), "sha256": _digest(loop)},
    }


def _inputs_hash(files: dict[str, Any], ctx: dict[str, Any], placement: float) -> str:
    """sha256 of what the match is made from (§4.8.13): the conformed source, the guide file's
    path and content, the loop file (and the region that plays), the key track's placement after
    the match, the tempo and the first-beat marker. Anything else may change without the match
    going out of date."""

    def number(x: float | None) -> float | None:
        # The UI writes 90.0 as 90, and a JSON round trip may move a number's last bit.
        return None if x is None else round(float(x), 9)

    bpm, region = ctx["doc"]["bpm"], ctx["key"]["loop"]
    inputs = {
        **files,
        "region": [number(region.get("startSec")), number(region.get("endSec"))],
        "placementSec": number(placement),
        "bpm": number(bpm["value"]),
        "firstBeatSec": number(bpm["firstBeatSec"]),
    }
    return hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()


def inputs_hash(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir }` -> `{ inputsHash }`: what a match of the document as it is now would
    record, with the key track where it is. Different from `autoMatch.inputsHash` means that the
    inputs changed since the last match."""
    ctx = _setup(params)
    files = _file_digests(Path(params["projectDir"]), ctx)
    return {"inputsHash": _inputs_hash(files, ctx, ctx["key"]["offsetSec"])}


def auto_match(params: dict[str, Any]) -> dict[str, Any]:
    """`{ doc, projectDir, mode }` -> `{ patch, record }`. Progress goes to core as `aligning`,
    `analyzing` and `glue` (a fraction of the whole)."""
    if params.get("mode") not in ("fill", "reset"):
        raise _fail("MODE", "Auto-Match runs in `fill` or `reset` mode.")
    ctx = _setup(params)
    project, mode = Path(params["projectDir"]), params["mode"]
    patch = _Patch(set() if mode == "reset" else set(ctx["bus"]["touched"]))
    audio = _audio(project, ctx)
    # The checks of the conformed source and of the files do not wait for the alignment.
    with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        cliff = pool.submit(analysis.bandwidth, audio["source"])
        files = pool.submit(_file_digests, project, ctx)
        notify.progress("aligning", 0.05)
        placement, alternatives, warnings = _timing(ctx, project, patch, mode)
        warnings += _tempo_warning(ctx)
        notify.progress("analyzing", 0.2)
        swing, found, guide_level = _analysis(ctx, audio, placement, cliff.result(), patch, pool)
        warnings += found
        _defaults(ctx, patch)
        notify.progress("glue", 0.5)
        warnings += _glued(project, ctx, audio, patch, guide_level)
        record = {
            "version": VERSION,
            "ranAt": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "inputsHash": _inputs_hash(files.result(), ctx, placement),
            "values": copy.deepcopy(patch.values),
            "alignment": {"offsetSec": placement, "alternatives": alternatives},
            "swing": swing,
            "warnings": warnings,
        }
    return {"patch": patch.values, "record": record}
