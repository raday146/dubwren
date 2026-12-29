"""A minimal project on disk and its `ProjectDocument`, for the render and loop tests."""

import tracemalloc
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from scipy.signal import butter, lfilter

from dubwren_engine.handlers import handle

SR = 44_100


def track(track_id: str, file: str, **over: Any) -> dict[str, Any]:
    return {
        "id": track_id,
        "kind": "stem",
        "name": track_id,
        "file": file,
        "variant": "raw",
        "color": "stem.drums",
        "trimDb": 0,
        "faderDb": 0,
        "pan": 0,
        "hpf": {"enabled": False, "freqHz": 20},
        "lpf": {"enabled": False, "freqHz": 20000},
        "mute": False,
        "solo": False,
        "offsetSec": 0,
        "loop": {"enabled": False},
        **over,
    }


def document(tracks: list[dict[str, Any]], duration_sec: float = 1.0) -> dict[str, Any]:
    return {
        "schemaVersion": 7,
        "id": "mix-a1b2c3",
        "name": "Mix",
        "sampleRate": SR,
        "bpm": {"value": None, "source": "estimated", "firstBeatSec": 0},
        "source": {
            "path": "source/original.wav",
            "sha256": "ab",
            "durationSec": duration_sec,
            "lufsI": None,
        },
        "separation": None,
        "prep": None,
        "hybridBus": None,
        "sections": [],
        "view": {"grid": {"mode": "bars", "bars": 8, "seconds": 10}, "showLoudnessLane": False},
        "tracks": tracks,
        "master": None,
        "export": {"title": "", "artist": ""},
        "updatedAt": "2026-12-15T10:00:00.000Z",
    }


def write(project: Path, name: str, data: np.ndarray, sr: int = SR) -> str:
    path = project / name
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(path, data, sr, subtype="FLOAT")
    return name


def noise(seed: int, frames: int = SR, channels: int = 2) -> np.ndarray:
    data = np.random.default_rng(seed).uniform(-0.5, 0.5, (frames, channels))
    return data.astype("float32")


def call(method: str, **params: Any) -> dict[str, Any]:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    assert response is not None
    return response


def render(project: Path, doc: dict[str, Any], **params: Any) -> np.ndarray:
    out = project / "renders/previews/mix.wav"
    response = call("render.mix", doc=doc, projectDir=str(project), out=str(out), **params)
    assert "result" in response, response
    assert response["result"]["path"] == str(out)
    data, sr = sf.read(out, dtype="float32", always_2d=True)
    assert sr == SR and response["result"]["durationSec"] == len(data) / SR
    return data


def biquad(x: np.ndarray, btype: str, freq: float) -> np.ndarray:
    """The §4.6 filters: an RBJ biquad at Q = 0.7071 is the 2nd-order Butterworth."""
    b, a = butter(2, freq, btype, fs=SR)
    return lfilter(b, a, x, axis=0)


def bypassed(x: np.ndarray) -> np.ndarray:
    """A strip at defaults: §4.4.2 "bypasses" the high-pass at 10 Hz, which is still a filter."""
    return biquad(x.astype("float64"), "highpass", 10)


def peak_mb(work: Callable[[], object]) -> float:
    """numpy reports its arrays to tracemalloc, so this is the render's own memory."""
    tracemalloc.start()
    try:
        work()
        return tracemalloc.get_traced_memory()[1] / 1e6
    finally:
        tracemalloc.stop()
