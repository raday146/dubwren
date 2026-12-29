"""analyze.bpm (SPEC §4.3, A.3), tested through the JSON-RPC handler on a labelled synthetic set."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from dubwren_engine.handlers import handle

SR = 44_100
TOLERANCE = 0.02  # a "correct" estimate is within 2 % of the label


def _burst(freq: float, decay_ms: float, length_ms: float = 150) -> np.ndarray:
    t = np.arange(int(SR * length_ms / 1000)) / SR
    return np.sin(2 * np.pi * freq * t) * np.exp(-t * 1000 / decay_ms)


def _noise_burst(decay_ms: float, rng: np.random.Generator) -> np.ndarray:
    t = np.arange(int(SR * 0.1)) / SR
    return rng.standard_normal(len(t)) * np.exp(-t * 1000 / decay_ms)


def _place(out: np.ndarray, hit: np.ndarray, at_sec: float, gain: float) -> None:
    i = int(round(at_sec * SR))
    n = min(len(hit), len(out) - i)
    if n > 0:
        out[i : i + n] += gain * hit[:n]


def click_track(bpm: float, seconds: float = 30) -> np.ndarray:
    """One short click per beat."""
    out = np.zeros(int(SR * seconds))
    click = _burst(1500, 8, 30)
    for k in range(int(seconds * bpm / 60)):
        _place(out, click, k * 60 / bpm, 0.8)
    return out


def beat_track(bpm: float, seconds: float = 30, seed: int = 0) -> np.ndarray:
    """Groove: kick on 1 and 3, snare on 2 and 4, hats on every 8th."""
    rng = np.random.default_rng(seed)
    out = np.zeros(int(SR * seconds))
    kick, snare, hat = _burst(55, 120), _noise_burst(60, rng), _noise_burst(12, rng)
    beat = 60 / bpm
    for k in range(int(seconds / beat * 2)):
        t = k * beat / 2
        if k % 2 == 0:
            _place(out, hat, t, 0.15)
            on_kick = (k // 2) % 2 == 0
            _place(out, kick if on_kick else snare, t, 0.8 if on_kick else 0.5)
        else:
            _place(out, hat, t, 0.1)
    return out


def estimate(path: Path, **params: Any) -> dict[str, Any]:
    response = handle(
        {"jsonrpc": "2.0", "id": 1, "method": "analyze.bpm", "params": {"wav": str(path), **params}}
    )
    assert response is not None
    assert "error" not in response, response
    result: dict[str, Any] = response["result"]
    return result


def _write(tmp_path: Path, name: str, mono: np.ndarray) -> Path:
    path = tmp_path / f"{name}.wav"
    sf.write(path, np.stack([mono, mono], axis=1).astype("float32"), SR, subtype="FLOAT")
    return path


def _near(value: float, label: float) -> bool:
    return abs(value - label) <= TOLERANCE * label


def test_returns_bpm_confidence_and_half_double_alternatives(tmp_path: Path) -> None:
    result = estimate(_write(tmp_path, "c", click_track(100)))

    assert _near(result["bpm"], 100)
    assert 0 < result["confidence"] <= 1
    assert result["alternatives"] == pytest.approx([result["bpm"] / 2, result["bpm"] * 2], abs=0.1)


# The labelled set: (kind, bpm). Click and beat tracks across the 60-200 BPM search range.
LABELLED = [
    (kind, bpm)
    for kind in ("click", "beat")
    for bpm in (62, 70, 78, 85, 90, 96, 104, 112, 120, 128, 140, 150, 160, 175, 190)
]


def test_accuracy_on_the_labelled_synthetic_set(tmp_path: Path) -> None:
    exact = within_octave = 0
    misses = []
    for kind, bpm in LABELLED:
        track = click_track(bpm) if kind == "click" else beat_track(bpm)
        result = estimate(_write(tmp_path, f"{kind}{bpm}", track))
        candidates = [result["bpm"], *result["alternatives"]]
        exact += _near(result["bpm"], bpm)
        within_octave += any(_near(c, bpm) for c in candidates)
        if not _near(result["bpm"], bpm):
            misses.append((kind, bpm, result["bpm"]))
    n = len(LABELLED)
    print(f"exact {exact}/{n}, label among estimate+alternatives {within_octave}/{n}: {misses}")
    # The label is always the estimate or its half/double.
    assert within_octave == n
    # The prior near 90 BPM puts tempos up to ~120 on the right octave; faster ones may be read
    # as half time (the user taps 2x), so every miss must be a half-time reading of a fast tempo.
    assert all(bpm > 120 and _near(est, bpm / 2) for _, bpm, est in misses)
    assert exact >= 18


def test_prior_is_configurable(tmp_path: Path) -> None:
    # A click every 0.5 s is 120 BPM, or 60 BPM read as half time. Both are inside the range.
    path = _write(tmp_path, "c120", click_track(120))
    assert _near(estimate(path, priorBpm=130)["bpm"], 120)
    assert _near(estimate(path, priorBpm=60, priorOctaves=0.3)["bpm"], 60)


def test_silence_is_an_error_not_a_guess(tmp_path: Path) -> None:
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "analyze.bpm",
            "params": {"wav": str(_write(tmp_path, "s", np.zeros(SR * 5)))},
        }
    )
    assert response is not None
    assert response["error"]["data"]["code"] == "E_BPM_NO_RHYTHM"


def test_a_file_shorter_than_the_local_mean_is_an_error_not_a_crash(tmp_path: Path) -> None:
    clip = np.random.default_rng(0).standard_normal(SR // 5) * 0.1  # 0.2 s: 18 envelope frames
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "analyze.bpm",
            "params": {"wav": str(_write(tmp_path, "tiny", clip))},
        }
    )
    assert response is not None
    assert response["error"]["data"]["code"] == "E_BPM_NO_RHYTHM"
