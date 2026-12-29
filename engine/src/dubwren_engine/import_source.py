"""`analyze.importSource` (SPEC §4.3): original copy, canonical WAV, conformed 44.1 kHz WAV."""

import hashlib
import json
import math
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

from dubwren_engine.errors import RpcError
from dubwren_engine.loudness import integrated_lufs
from dubwren_engine.wav_writer import resample

CONFORMED_SR = 44_100
MAX_DURATION_SEC = 30 * 60
_TP_OVERSAMPLE = 4
_TP_BLOCK = 44_100 * 10
_TP_PAD = 512


def _tool(name: str) -> str:
    """The bundled ffmpeg/ffprobe; core passes their paths in the environment (SPEC §2.6)."""
    path = os.environ.get(f"DUBWREN_{name.upper()}")
    if not path:
        raise RpcError(-32010, f"{name} sidecar path is not configured", "E_IMPORT_NO_SIDECAR")
    return path


def _probe_audio(src: Path) -> dict[str, Any]:
    """First audio stream's fields, plus the duration; rejects what we cannot import."""
    probe = subprocess.run(
        [_tool("ffprobe"), "-v", "error", "-show_streams", "-show_format", "-of", "json", str(src)],
        capture_output=True,
        text=True,
    )
    streams = json.loads(probe.stdout or "{}").get("streams", []) if probe.returncode == 0 else []
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    if not audio:
        raise RpcError(-32011, "This file has no audio stream.", "E_IMPORT_NO_AUDIO")
    fmt = json.loads(probe.stdout).get("format", {})
    duration = float(fmt.get("duration") or audio[0].get("duration") or 0)
    if duration > MAX_DURATION_SEC:
        minutes = duration / 60
        raise RpcError(
            -32012,
            f"This file is {minutes:.0f} minutes long. The longest import is 30 minutes.",
            "E_IMPORT_TOO_LONG",
        )
    return {"sr": int(audio[0]["sample_rate"]), "channels": int(audio[0]["channels"])}


def _copy_and_hash(src: Path, dst: Path) -> str:
    digest = hashlib.sha256()
    with src.open("rb") as fin, dst.open("wb") as fout:
        while chunk := fin.read(1 << 20):
            digest.update(chunk)
            fout.write(chunk)
    return digest.hexdigest()


def _decode_to_stereo_wav(src: Path, dst: Path, channels: int) -> None:
    """float32 stereo at the original rate. Mono is copied to both sides (`-ac 2` would drop it
    by 3 dB); more than two channels use ffmpeg's standard downmix."""
    cmd = [_tool("ffmpeg"), "-nostdin", "-v", "error", "-y", "-i", str(src), "-vn", "-map", "0:a:0"]
    cmd += ["-af", "pan=stereo|c0=c0|c1=c0"] if channels == 1 else ["-ac", "2"]
    cmd += ["-c:a", "pcm_f32le", str(dst)]
    run = subprocess.run(cmd, capture_output=True, text=True)
    if run.returncode != 0:
        raise RpcError(
            -32013, f"Could not decode this file: {run.stderr.strip()}", "E_IMPORT_DECODE"
        )


def _conform(source_wav: Path, conformed_wav: Path) -> None:
    """Polyphase-resample to 44.1 kHz, or hard-link when the source already is."""
    data, sr = sf.read(source_wav, dtype="float32", always_2d=True)
    if sr == CONFORMED_SR:
        try:
            os.link(source_wav, conformed_wav)
        except OSError:  # filesystem without hard links
            shutil.copyfile(source_wav, conformed_wav)
        return
    sf.write(conformed_wav, resample(data, sr, CONFORMED_SR), CONFORMED_SR, subtype="FLOAT")


def _true_peak_dbtp(data: np.ndarray) -> float:
    """Peak of the 4x-oversampled signal (BS.1770 Annex 2), in blocks to bound memory."""
    peak = 0.0
    for start in range(0, len(data), _TP_BLOCK):
        lo = max(0, start - _TP_PAD)
        hi = min(len(data), start + _TP_BLOCK + _TP_PAD)
        up = resample_poly(data[lo:hi], _TP_OVERSAMPLE, 1, axis=0)
        keep = up[(start - lo) * _TP_OVERSAMPLE : (min(start + _TP_BLOCK, len(data)) - lo) * 4]
        peak = max(peak, float(np.max(np.abs(keep))))
    return 20 * math.log10(peak) if peak > 0 else -math.inf


def _finite(value: float) -> float | None:
    """JSON cannot carry -inf (silence) or NaN."""
    return round(value, 2) if math.isfinite(value) else None


def _measure(conformed_wav: Path) -> tuple[float | None, float | None]:
    # ponytail: whole file in memory (~1.2 GB float64 at 30 min); stream K-weighting if it bites.
    data, sr = sf.read(conformed_wav, dtype="float32", always_2d=True)
    return integrated_lufs(data, sr), _finite(_true_peak_dbtp(data))


def import_source(params: dict[str, Any]) -> dict[str, Any]:
    src = Path(params["input"])
    source_dir = Path(params["projectDir"]) / "source"
    probed = _probe_audio(src)
    source_dir.mkdir(parents=True, exist_ok=True)

    sha256 = _copy_and_hash(src, source_dir / f"original{src.suffix}")
    source_wav = source_dir / "source.wav"
    conformed_wav = source_dir / "source.44k1.wav"
    _decode_to_stereo_wav(src, source_wav, probed["channels"])
    conformed_wav.unlink(missing_ok=True)
    _conform(source_wav, conformed_wav)
    lufs, true_peak = _measure(conformed_wav)

    warnings = []
    if probed["channels"] > 2:
        warnings.append(f"This file has {probed['channels']} channels; it was downmixed to stereo.")
    result = {
        "name": src.stem,
        "sourceWav": str(source_wav),
        "conformedWav": str(conformed_wav),
        "sha256": sha256,
        "sr": probed["sr"],
        "channels": probed["channels"],
        "durationSec": round(sf.info(source_wav).duration, 6),
        "lufsI": lufs,
        "truePeakDbtp": true_peak,
        "warnings": warnings,
    }
    (source_dir / "source.json").write_text(json.dumps(result, indent=2))
    return result
