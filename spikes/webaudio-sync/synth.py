"""Synthetic stems for the memory check: 8 tracks, raw and prep, each its own recording
(noise shaped by a beat, no two alike). argv: folder, seconds. Files of that length are kept."""

import sys
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44_100
TRACKS = ("drums", "bass", "vocals", "other", "guitar", "piano", "layer1", "layer2")

folder, seconds = Path(sys.argv[1]), int(sys.argv[2])
folder.mkdir(parents=True, exist_ok=True)
for seed, (side, name) in enumerate((s, t) for s in ("raw", "prep") for t in TRACKS):
    path = folder / f"{side}-{name}.wav"
    if path.exists() and sf.info(path).frames == seconds * SR:
        continue
    rng = np.random.default_rng(seed)
    beat = np.exp(-np.arange(SR) / SR * (3 + seed))[:, None]
    with sf.SoundFile(path, "w", SR, 2, "FLOAT") as out:
        for _ in range(seconds):
            out.write((0.2 * beat * rng.standard_normal((SR, 2))).astype("float32"))
