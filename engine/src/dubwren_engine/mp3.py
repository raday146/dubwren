"""`render.mp3` (SPEC §4.7.5): the MP3 of a finished song, made from its WAV with the bundled
ffmpeg, and measured as it decodes: the encoder can raise the peaks above what the WAV has."""

import subprocess
import tempfile
from pathlib import Path
from typing import Any

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_run import _ffmpeg
from dubwren_engine.render_master import loudness_of
from dubwren_engine.render_mix import Steps
from dubwren_engine.wav_writer import filled_tags

# What ffmpeg calls the details whose names it does not share with `ProjectDocument`.
_NAMES = {"year": "date"}
# Nothing of the input's, and no stamp of ffmpeg's own (§4.7.5).
_CLEAN = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact"]


def _run(*args: str) -> None:
    cmd = [_ffmpeg(), "-nostdin", "-v", "error", "-y", *args]
    run = subprocess.run(cmd, capture_output=True, text=True, errors="replace", check=False)
    if run.returncode == 0:
        return
    if "Unknown encoder" in run.stderr:
        message = "This ffmpeg cannot write MP3: it has no MP3 encoder."
    else:
        message = f"The MP3 could not be written: {run.stderr.strip()[-300:]}"
    raise RpcError(-32060, message, "E_EXPORT_MP3")


def render_mp3(params: dict[str, Any]) -> dict[str, Any]:
    """`{ wav, out, tags? }` -> `{ path, lufsI, truePeakDbtp, lra }`: 320 kbps at the WAV's rate,
    with the filled song details as ID3v2.3. The levels are those of the decoded MP3."""
    wav, out = Path(params["wav"]), Path(params["out"])
    progress = Steps("render.mp3")
    details = []
    for key, text in filled_tags(params.get("tags") or {}).items():
        details += ["-metadata", f"{_NAMES.get(key, key)}={text}"]
    _run(
        "-i", str(wav), "-map", "0:a:0", *_CLEAN, "-c:a", "libmp3lame", "-b:a", "320k",
        "-id3v2_version", "3", *details, "-f", "mp3", str(out),
    )  # fmt: skip
    progress.at(0.5)
    with tempfile.TemporaryDirectory(dir=out.parent) as scratch:
        decoded = Path(scratch) / "decoded.wav"
        _run("-i", str(out), "-c:a", "pcm_f32le", str(decoded))
        levels = loudness_of(decoded)
    progress.at(1.0)
    return {"path": str(out), **levels}
