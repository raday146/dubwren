"""`layer.import` (SPEC §4.2, §4.4.4): a dropped loop or texture becomes an aux layer's file.

`layers/<id>.original.<ext>` is the untouched copy; `layers/<id>.wav` is float32 stereo at
44.1 kHz, which is what the mixer plays and the renderer reads (the same conform as the source's).
"""

import os
import shutil
from pathlib import Path
from typing import Any

import soundfile as sf

from dubwren_engine.errors import RpcError
from dubwren_engine.import_source import _conform, _decode_to_stereo_wav, _probe_audio


def import_layer(params: dict[str, Any]) -> dict[str, Any]:
    """`{ input, projectDir, id }` -> `{ name, file, durationSec, channels, sr, warnings }`."""
    src, layer_id = Path(params["input"]), params["id"]
    if not layer_id or layer_id != Path(layer_id).name or layer_id.startswith("."):
        raise RpcError(-32062, "The layer's id cannot name a file.", "E_LAYER_ID")
    probed = _probe_audio(src)
    layers = Path(params["projectDir"]) / "layers"
    layers.mkdir(parents=True, exist_ok=True)
    original = layers / f"{layer_id}.original{src.suffix}"
    decoded = layers / f".{layer_id}.decoded.wav"
    conformed = layers / f"{layer_id}.wav"
    try:
        shutil.copyfile(src, original)
        _decode_to_stereo_wav(src, decoded, probed["channels"])
        conformed.unlink(missing_ok=True)
        _conform(decoded, conformed)
    except BaseException:
        original.unlink(missing_ok=True)
        conformed.unlink(missing_ok=True)
        raise
    finally:
        decoded.unlink(missing_ok=True)
    warnings = []
    if probed["channels"] > 2:
        warnings.append(f"This file has {probed['channels']} channels; it was downmixed to stereo.")
    return {
        "name": src.stem,
        "file": os.fspath(conformed.relative_to(params["projectDir"])),
        "durationSec": round(sf.info(conformed).duration, 6),
        "channels": probed["channels"],
        "sr": probed["sr"],
        "warnings": warnings,
    }
