"""`analyze.bpm` (SPEC §4.3): spectral flux, autocorrelation and a log-normal tempo prior."""

from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from dubwren_engine.errors import RpcError

N_FFT = 2048
HOP = 512
MIN_BPM = 60.0
MAX_BPM = 200.0
DEFAULT_PRIOR_BPM = 90.0  # lo-fi bias (SPEC §4.3)
DEFAULT_PRIOR_OCTAVES = 1.0  # width of the log-normal prior, in octaves
_WINDOW_SEC = 300  # analyse the middle 5 minutes; one global tempo needs no more
_CHUNK_FRAMES = 1024  # STFT frames per block, bounds memory
_BPM_STEP = 0.1
_MIN_ENVELOPE_SEC = 4
_LOCAL_MEAN = 43  # frames, about 0.5 s


def _load_mono(wav: Path) -> tuple[np.ndarray, int]:
    info = sf.info(wav)
    window = int(_WINDOW_SEC * info.samplerate)
    start = max(0, (info.frames - window) // 2)
    data, sr = sf.read(wav, start=start, frames=window, dtype="float32", always_2d=True)
    return data.mean(axis=1), sr


def _onset_envelope(
    mono: np.ndarray, n_fft: int = N_FFT, hop: int = HOP, local_mean: int = _LOCAL_MEAN
) -> np.ndarray:
    """Log-compressed spectral flux: summed positive magnitude change between STFT frames.

    Frame `i` is centred on sample `i * hop` of `mono`. `local_mean` is the length, in frames, of
    the mean taken off (about 0.5 s at the defaults)."""
    pad = n_fft // 2
    x = np.pad(mono, (pad, pad))
    n_frames = 1 + (len(x) - n_fft) // hop
    window = np.hanning(n_fft).astype("float32")
    flux = np.zeros(n_frames, dtype="float64")
    prev: np.ndarray | None = None
    for first in range(0, n_frames, _CHUNK_FRAMES):
        last = min(first + _CHUNK_FRAMES, n_frames)
        idx = np.arange(first, last)[:, None] * hop + np.arange(n_fft)[None, :]
        mag = np.log1p(10 * np.abs(np.fft.rfft(x[idx] * window, axis=1)))
        full = mag if prev is None else np.vstack([prev, mag])
        diff = np.maximum(np.diff(full, axis=0), 0).sum(axis=1)
        flux[first:last] = diff if prev is not None else np.concatenate([[0.0], diff])
        prev = mag[-1:]
    # Subtract a ~0.5 s local mean so steady loudness does not swamp the peaks.
    # (A mean window longer than the flux would make `same` as long as the window.)
    local_mean = max(1, min(local_mean, len(flux)))
    local = np.convolve(flux, np.ones(local_mean) / local_mean, mode="same")
    return np.maximum(flux - local, 0)


def _autocorrelation(envelope: np.ndarray) -> np.ndarray:
    x = envelope - envelope.mean()
    n = 1 << (2 * len(x) - 1).bit_length()
    spec = np.fft.rfft(x, n)
    ac = np.fft.irfft(spec * np.conj(spec), n)[: len(x)]
    # Unbias: lag L has len - L terms.
    ac = ac / (len(x) - np.arange(len(x)))
    return ac / ac[0] if ac[0] > 0 else ac


def _score(ac: np.ndarray, lags: np.ndarray) -> np.ndarray:
    """Autocorrelation at a (fractional) lag plus half of it at twice the lag."""

    def at(lag: np.ndarray) -> np.ndarray:
        return np.interp(lag, np.arange(len(ac)), ac, right=0.0)

    return at(lags) + 0.5 * at(2 * lags)


def estimate_bpm(
    mono: np.ndarray,
    sr: int,
    prior_bpm: float = DEFAULT_PRIOR_BPM,
    prior_octaves: float = DEFAULT_PRIOR_OCTAVES,
) -> dict[str, Any]:
    envelope = _onset_envelope(mono)
    frame_rate = sr / HOP
    if len(envelope) < _MIN_ENVELOPE_SEC * frame_rate or not np.any(envelope > 1e-6):
        raise RpcError(-32020, "Could not find a steady beat in this file.", "E_BPM_NO_RHYTHM")
    bpms = np.arange(MIN_BPM, MAX_BPM + _BPM_STEP, _BPM_STEP)
    lags = 60 * frame_rate / bpms
    ac = _autocorrelation(envelope)
    prior = np.exp(-0.5 * (np.log2(bpms / prior_bpm) / prior_octaves) ** 2)
    score = _score(ac, lags) * prior
    best = int(np.argmax(score))
    bpm = round(float(bpms[best]), 1)
    confidence = float(np.clip(np.interp(lags[best], np.arange(len(ac)), ac), 0, 1))
    if confidence < 0.02:
        raise RpcError(-32020, "Could not find a steady beat in this file.", "E_BPM_NO_RHYTHM")
    return {
        "bpm": bpm,
        "confidence": round(confidence, 3),
        "alternatives": [round(bpm / 2, 1), round(bpm * 2, 1)],
    }


def analyze_bpm(params: dict[str, Any]) -> dict[str, Any]:
    mono, sr = _load_mono(Path(params["wav"]))
    return estimate_bpm(
        mono,
        sr,
        float(params.get("priorBpm", DEFAULT_PRIOR_BPM)),
        float(params.get("priorOctaves", DEFAULT_PRIOR_OCTAVES)),
    )
