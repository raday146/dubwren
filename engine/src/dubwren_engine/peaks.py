"""`peaks.build` (SPEC §4.4.5): per-channel min/max waveform summaries at fixed zoom levels.

File layout (little-endian Float32): for each channel in order, `ceil(frames / spp)` pairs of
`[min, max]`. The last pixel of a channel covers the remaining, possibly shorter, run of samples.
"""

import os
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from dubwren_engine.errors import RpcError

DEFAULT_LEVELS = (256, 1024, 4096)
_BLOCK = 4096 * 256  # frames per read; a multiple of every level so pixels never straddle blocks


def _min_max(block: np.ndarray, spp: int) -> np.ndarray:
    """`block` is (frames, channels); returns (channels, pixels, 2)."""
    full = len(block) // spp * spp
    parts = []
    if full:
        rows = block[:full].reshape(-1, spp, block.shape[1])
        parts.append(np.stack([rows.min(axis=1), rows.max(axis=1)], axis=-1))
    if full < len(block):
        tail = block[full:]
        parts.append(np.stack([tail.min(axis=0), tail.max(axis=0)], axis=-1)[None])
    return np.concatenate(parts).transpose(1, 0, 2)


def _file_for(out_dir: Path, wav: Path, spp: int) -> Path:
    return out_dir / f"{wav.stem}.{spp}.peaks"


def _expected_size(frames: int, channels: int, spp: int) -> int:
    return -(-frames // spp) * channels * 8


def _is_fresh(path: Path, wav: Path, size: int) -> bool:
    try:
        stat = path.stat()
    except OSError:
        return False
    return stat.st_size == size and stat.st_mtime_ns >= wav.stat().st_mtime_ns


def _write_atomic(path: Path, data: np.ndarray) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data.astype("<f4", copy=False).tobytes())
    os.replace(tmp, path)


def _summaries(wav: Path, levels: list[int], channels: int) -> dict[int, np.ndarray]:
    """One streaming pass; per level an array of shape (channels, pixels, 2)."""
    # An empty file has no blocks: start every level with zero pixels.
    chunks = {spp: [np.empty((channels, 0, 2), dtype="float32")] for spp in levels}
    for block in sf.blocks(wav, blocksize=_BLOCK, dtype="float32", always_2d=True):
        for spp in levels:
            chunks[spp].append(_min_max(block, spp))
    return {spp: np.concatenate(parts, axis=1) for spp, parts in chunks.items()}


def build_peaks(params: dict[str, Any]) -> dict[str, Any]:
    wav, out_dir = Path(params["wav"]), Path(params["outDir"])
    levels = [int(spp) for spp in params.get("levels", DEFAULT_LEVELS)]
    if not levels or any(_BLOCK % spp for spp in levels):
        raise RpcError(-32030, "Unsupported peak levels.", "E_PEAKS_LEVELS")
    try:
        info = sf.info(wav)
    except (RuntimeError, OSError) as exc:
        raise RpcError(-32031, f"Cannot read {wav.name} for its waveform.", "E_PEAKS_READ") from exc
    out_dir.mkdir(parents=True, exist_ok=True)
    files = {spp: _file_for(out_dir, wav, spp) for spp in levels}
    fresh = all(
        _is_fresh(files[spp], wav, _expected_size(info.frames, info.channels, spp))
        for spp in levels
    )
    if not fresh:
        for spp, summary in _summaries(wav, levels, info.channels).items():
            _write_atomic(files[spp], summary)
    return {
        "files": [str(files[spp]) for spp in levels],
        "channels": info.channels,
        "frames": info.frames,
        "sampleRate": info.samplerate,
    }
