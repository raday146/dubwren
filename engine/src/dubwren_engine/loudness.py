"""BS.1770 loudness: integrated (`lufsI`, §4.3, §4.8.8) and the short-term curve of
`analyze.loudnessCurve` (§4.4.7)."""

import math
import os
from pathlib import Path
from typing import Any

import numpy as np
import pyloudnorm
import soundfile as sf
from scipy.signal import lfilter

HOP_MS = 100
WINDOW_MS = 3000


def integrated_lufs(data: np.ndarray, sr: int) -> float | None:
    """Gated loudness of `(frames, channels)` audio; `None` when there is none to report (silence,
    or shorter than one 400 ms gating block), since JSON cannot carry -inf."""
    try:
        value = float(pyloudnorm.Meter(sr).integrated_loudness(data))
    except ValueError:
        return None
    return round(value, 2) if math.isfinite(value) else None


def _short_term(data: np.ndarray, sr: int) -> np.ndarray:
    """One value per 100 ms: value i is the ungated loudness of the 3 s starting at i x 100 ms."""
    hop, window = sr * HOP_MS // 1000, sr * WINDOW_MS // 1000
    if len(data) < window:
        return np.zeros(0)
    # "DeMan" reproduces the coefficients of the BS.1770 K-weighting; pyloudnorm's default does not.
    for stage in pyloudnorm.Meter(sr, filter_class="DeMan")._filters.values():
        data = lfilter(stage.b, stage.a, data, axis=0)
    energy = np.concatenate([[0.0], np.cumsum(np.sum(data**2, axis=1))])
    starts = np.arange((len(data) - window) // hop + 1) * hop
    mean_square = np.maximum(energy[starts + window] - energy[starts], 0.0) / window
    with np.errstate(divide="ignore"):  # silence is -inf
        return -0.691 + 10 * np.log10(mean_square)


def loudness_curve(wav: Path, out_dir: Path) -> dict[str, Any]:
    """Write `<outDir>/<wav stem>.loudness.f32` (little-endian float32 LUFS)."""
    # ponytail: whole file in memory, as import measures it; stream the filters if it bites.
    data, sr = sf.read(wav, dtype="float64", always_2d=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{wav.stem}.loudness.f32"
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(_short_term(data, sr).astype("<f4").tobytes())
    os.replace(tmp, path)
    return {"file": str(path), "hopMs": HOP_MS, "windowMs": WINDOW_MS}
