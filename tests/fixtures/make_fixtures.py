"""Generate small synthetic audio fixtures (SPEC.md §7). Nothing is committed; run per test.

    uv run --project engine python tests/fixtures/make_fixtures.py <out_dir>
"""

import sys
from pathlib import Path

import numpy as np
import soundfile as sf

FREQ_HZ = 997.0


def tone(sr: int, seconds: float, amp: float = 0.5, channels: int = 2) -> np.ndarray:
    """A 997 Hz sine, identical in every channel. Shape (frames, channels), float32."""
    t = np.arange(round(sr * seconds)) / sr
    return np.tile((amp * np.sin(2 * np.pi * FREQ_HZ * t))[:, None], (1, channels)).astype("f4")


def generate(out: Path) -> dict[str, Path]:
    """Write every fixture into `out` and return them by name."""
    out.mkdir(parents=True, exist_ok=True)
    files = {
        "stereo_48k": (tone(48_000, 2.0), 48_000, "FLOAT"),
        "stereo_44k1": (tone(44_100, 2.0), 44_100, "FLOAT"),
        "mono_44k1": (tone(44_100, 1.0, channels=1), 44_100, "PCM_16"),
        "six_channel": (tone(44_100, 0.5, channels=6), 44_100, "FLOAT"),
        "silence": (np.zeros((44_100, 2), dtype="f4"), 44_100, "FLOAT"),
        # 30 min + 1 s at 1 kHz, 8-bit: over the limit yet only ~1.8 MB.
        "too_long": (np.zeros((1801 * 1000, 1), dtype="f4"), 1000, "PCM_U8"),
    }
    paths = {}
    for name, (data, sr, subtype) in files.items():
        paths[name] = out / f"{name}.wav"
        sf.write(paths[name], data, sr, subtype=subtype)
    paths["not_audio"] = out / "not_audio.mp3"
    paths["not_audio"].write_text("this is not audio\n")
    return paths


if __name__ == "__main__":
    for name, path in generate(Path(sys.argv[1])).items():
        print(f"{name}\t{path}")
