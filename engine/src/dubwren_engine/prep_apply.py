"""`prep.apply` (SPEC §4.8.2, §4.8.7): run a Prep Preset's chains and cache the result.

Every output goes through ffmpeg (two at a time) into a scratch folder inside `outDir`. Then the
linked gain (one common attenuation so the loudest main peak fits `maxPeakDbfs`) is applied to
every output and guide, `prep.json` is written (with the integrated loudness of every output and
of its raw input, for the matched-loudness A/B of §4.8.8), and the folder is renamed atomically to
`<presetId>@<version>-<hash8>` (§4.8.3). Raw stems are only read (I4). A folder that already holds
a valid `prep.json` for the same hash is returned untouched; the hash covers compilerVersion and
the ffmpeg version, so a change to either makes a new folder.
"""

import json
import math
import os
import shutil
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import soundfile as sf

from dubwren_engine.errors import RpcError
from dubwren_engine.loudness import integrated_lufs
from dubwren_engine.prep_compile import COMPILER_VERSION, compile_chain
from dubwren_engine.prep_params import resolve_preset
from dubwren_engine.prep_plan import cached_prep_dir, folder_name, listed_file, output_file
from dubwren_engine.prep_preset import preset_hash
from dubwren_engine.prep_run import ffmpeg_version as bundled_ffmpeg_version
from dubwren_engine.prep_run import run_chain

_WORKERS = 2
_PEAK_BLOCK = 1 << 20
_FIRST_PASS_SHARE = 0.85  # of one output's work; the linked-gain pass takes the rest

ProgressFn = Callable[[float], None]


class _Tally:
    """Overall progress = mean of every output's own progress; never reports a step back.

    Called from the two worker threads, so updates are serialised.
    """

    def __init__(self, count: int, emit: ProgressFn) -> None:
        self._parts = [0.0] * count
        self._emit = emit
        self._last = 0.0
        self._lock = threading.Lock()

    def set(self, index: int, value: float) -> None:
        with self._lock:
            self._parts[index] = max(self._parts[index], min(value, 1.0))
            total = sum(self._parts) / len(self._parts)
            if total > self._last:
                self._last = total
                self._emit(total)


def _input_for(stems_dir: Path, resolved: dict[str, Any], stem: str) -> Path:
    derived = {d["name"]: d["method"] for d in resolved.get("derive") or []}
    if stem in derived:
        path = stems_dir / "derived" / f"{stem}.{derived[stem]}.wav"
        if not path.is_file():
            raise RpcError(
                -32044, f"{path.name} is missing: run prep.derive first.", "E_PREP_NO_DERIVED"
            )
        return path
    path = stems_dir / f"{stem}.wav"
    if not path.is_file():
        raise RpcError(-32043, f"Missing {path.name}.", "E_PREP_NO_STEMS")
    return path


def _sample_peak(path: Path) -> float:
    peak = 0.0
    for block in sf.blocks(path, blocksize=_PEAK_BLOCK, dtype="float32"):
        peak = max(peak, float(abs(block).max()))
    return peak


def _graph_text(chain: list[dict[str, Any]]) -> str:
    """The compiled filtergraph (`""` for a pass-through copy), as recorded in prep.json."""
    args = compile_chain(chain).args
    return args[1] if args else ""


def _linked_gain_db(peaks: list[float], link: dict[str, Any]) -> float:
    """0 when linking is off or the loudest main already fits; else the attenuation (dB)."""
    peak = max(peaks, default=0.0)
    if not link["enabled"] or peak <= 0:
        return 0.0
    over = 20 * math.log10(peak) - link["maxPeakDbfs"]
    return float("%.6g" % -over) if over > 0 else 0.0  # as ffmpeg will see it (I3)


def _finish(job: dict[str, Any], pre: Path, out: Path, gain_db: float, tally: _Tally) -> float:
    """Move one output from the scratch pass into place, applying the linked gain."""
    started = time.perf_counter()
    name = job["name"]

    def report(fraction: float) -> None:
        tally.set(job["index"], _FIRST_PASS_SHARE + (1 - _FIRST_PASS_SHARE) * fraction)

    if gain_db == 0.0:
        os.replace(pre / f"{name}.wav", out / f"{name}.wav")
        report(1.0)
    else:
        run_chain(pre / f"{name}.wav", out, name, [{"op": "gain", "db": gain_db}], report)
    return time.perf_counter() - started


def _first_pass(job: dict[str, Any], pre: Path, tally: _Tally) -> dict[str, Any]:
    started = time.perf_counter()

    def report(fraction: float) -> None:
        tally.set(job["index"], _FIRST_PASS_SHARE * fraction)

    run_chain(job["input"], pre, job["name"], job["chain"], report)
    peak = _sample_peak(pre / f"{job['name']}.wav") if job["role"] == "main" else None
    return {"peak": peak, "sec": time.perf_counter() - started}


def _jobs(stems_dir: Path, resolved: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "index": i, "stem": o["stem"], "role": o["role"], "chain": o["chain"],
            "name": output_file(o["stem"], o["role"]).removesuffix(".wav"),
            "input": _input_for(stems_dir, resolved, o["stem"]),
        }
        for i, o in enumerate(resolved["outputs"])
    ]  # fmt: skip


def _lufs(path: Path) -> float | None:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    return integrated_lufs(data, sr)


def _file_entry(job: dict[str, Any], folder: Path, stems_dir: Path) -> dict[str, Any]:
    """One `files` entry of prep.json; `raw.file` is relative to the stems folder."""
    name = f"{job['name']}.wav"
    raw = job["input"].relative_to(stems_dir).as_posix()
    return {
        "file": name,
        "lufsI": _lufs(folder / name),
        "raw": {"file": raw, "lufsI": _lufs(job["input"])},
    }


def _add_loudness(folder: Path, meta: dict[str, Any], stems_dir: Path) -> dict[str, Any]:
    """Fill in a cached prep.json written before it held loudness (schemaVersion 1)."""
    jobs = _jobs(stems_dir, meta["preset"])
    meta = {**meta, "schemaVersion": 2, "files": [_file_entry(j, folder, stems_dir) for j in jobs]}
    tmp = folder / ".prep.json.tmp"
    tmp.write_text(json.dumps(meta, indent=2))
    os.replace(tmp, folder / "prep.json")
    return meta


def _result(folder: Path, meta: dict[str, Any], cached: bool) -> dict[str, Any]:
    return {
        "files": [str(folder / listed_file(f)) for f in meta["files"]],
        "linkedGainDb": meta["linkedGainDb"],
        "presetHash": meta["presetHash"],
        "compiled": meta["compiled"],
        "cached": cached,
    }


def apply(
    preset: dict[str, Any],
    params: dict[str, Any],
    stems_dir: Path,
    out_dir: Path,
    ffmpeg_version: str | None = None,
    compiler_version: str = COMPILER_VERSION,
    on_progress: ProgressFn | None = None,
) -> dict[str, Any]:
    """Prep every output of `preset`; `out_dir` is the stems folder's `prep/` directory.

    `on_progress` gets the overall fraction (0..1, never decreasing, 1.0 last) from worker threads.
    """
    started = time.perf_counter()
    resolved = resolve_preset(preset, params)
    ffmpeg_v = ffmpeg_version or bundled_ffmpeg_version()
    hash_hex = preset_hash(resolved, compiler_version, ffmpeg_v)
    done = cached_prep_dir(out_dir, resolved, hash_hex)
    emit = on_progress or (lambda _fraction: None)
    if done is not None:
        meta = json.loads((done / "prep.json").read_text())
        if meta.get("schemaVersion") == 1:
            meta = _add_loudness(done, meta, stems_dir)
        emit(1.0)
        return _result(done, meta, cached=True)

    jobs = _jobs(stems_dir, resolved)  # fails before anything is written
    tally = _Tally(len(jobs), emit)
    final = out_dir / folder_name(resolved, hash_hex)
    scratch = out_dir / f".tmp-{hash_hex[:8]}-{os.getpid()}"
    pre = scratch / "pre"
    shutil.rmtree(scratch, ignore_errors=True)
    pre.mkdir(parents=True)
    try:
        with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
            passes = list(pool.map(lambda j: _first_pass(j, pre, tally), jobs))
            gain_db = _linked_gain_db(
                [p["peak"] for p in passes if p["peak"] is not None], resolved["stemLink"]
            )
            gain_secs = list(pool.map(lambda j: _finish(j, pre, scratch, gain_db, tally), jobs))
            files = list(pool.map(lambda j: _file_entry(j, scratch, stems_dir), jobs))
        shutil.rmtree(pre)
        meta = {
            "schemaVersion": 2,
            "presetHash": hash_hex,
            "compilerVersion": compiler_version,
            "ffmpegVersion": ffmpeg_v,
            "preset": resolved,
            "params": {k: params[k] for k in sorted(params)},
            "files": files,
            "compiled": {j["name"]: _graph_text(j["chain"]) for j in jobs},
            "linkedGainDb": gain_db,
            "timings": {
                "totalSec": round(time.perf_counter() - started, 3),
                "outputsSec": {
                    j["name"]: round(p["sec"], 3) for j, p in zip(jobs, passes, strict=True)
                },
                "linkedGainSec": round(sum(gain_secs), 3),
            },
        }
        (scratch / "prep.json").write_text(json.dumps(meta, indent=2))
        shutil.rmtree(final, ignore_errors=True)  # an incomplete folder of the same name
        os.replace(scratch, final)
        emit(1.0)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    return _result(final, meta, cached=False)
