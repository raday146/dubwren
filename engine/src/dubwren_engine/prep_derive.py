"""`prep.derive` (SPEC §4.8.2, §4.8.5): composite stems made in the engine, never by Demucs.

`minus` = conformed source - stem; sums back to the source to float32 rounding (about -144 dBFS).
`add` = sum of every other stem of the separation. Maths is float64, written as float32 WAV to
`<stemsDir>/derived/<name>.<method>.wav` through a temp file and an atomic rename. The raw stems
next to it are only read (I4). numpy is imported here, never in the always-loaded handler module.
"""

import json
import os
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_plan import STEMS_4

Derive = dict[str, Any]


def _read(path: Path, frames: int, sr: int) -> np.ndarray:
    """float64 stereo, trimmed or zero-padded to `frames` (Demucs may be off by one sample)."""
    if not path.is_file():
        raise RpcError(-32043, f"Missing {path.name}.", "E_PREP_NO_STEMS")
    data, rate = sf.read(path, dtype="float32", always_2d=True)
    if rate != sr or data.shape[1] != 2:
        raise RpcError(-32031, f"{path.name} is not 44.1 kHz stereo.", "E_PREP_BAD_INPUT")
    data = data[:frames].astype(np.float64)
    if len(data) < frames:
        data = np.pad(data, ((0, frames - len(data)), (0, 0)))
    return data


def _separation_stems(stems_dir: Path) -> list[str]:
    try:
        stems = json.loads((stems_dir / "separation.json").read_text())["stems"]
        return [str(s) for s in stems]
    except (OSError, ValueError, KeyError, TypeError):
        return list(STEMS_4)


def _derived(stems_dir: Path, source: Path, d: Derive, frames: int, sr: int) -> np.ndarray:
    gone = str(d["name"]).removeprefix("no_")
    if d["method"] == "minus":
        return _read(source, frames, sr) - _read(stems_dir / f"{gone}.wav", frames, sr)
    others = [s for s in _separation_stems(stems_dir) if s != gone]
    return sum((_read(stems_dir / f"{s}.wav", frames, sr) for s in others), np.zeros((frames, 2)))


def derive(stems_dir: Path, conformed_wav: Path, derives: list[Derive]) -> list[str]:
    """Write each derived stem (skipping complete ones); return the file paths in order."""
    try:
        info = sf.info(conformed_wav)
    except sf.LibsndfileError as exc:
        raise RpcError(-32031, f"Could not read the source: {exc}", "E_PREP_BAD_INPUT") from exc
    out_dir = stems_dir / "derived"
    out_dir.mkdir(exist_ok=True)
    files = []
    for d in derives:
        final = out_dir / f"{d['name']}.{d['method']}.wav"
        if not final.is_file():
            samples = _derived(stems_dir, conformed_wav, d, info.frames, info.samplerate)
            tmp = out_dir / f".tmp-{final.name}"
            try:
                sf.write(tmp, samples.astype(np.float32), info.samplerate, subtype="FLOAT")
                os.replace(tmp, final)
            finally:
                tmp.unlink(missing_ok=True)
        files.append(str(final))
    return files
