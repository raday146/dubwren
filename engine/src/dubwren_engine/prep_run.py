"""Run a compiled prep chain through the bundled ffmpeg (SPEC §4.8.6 "ffmpeg invocation").

Arguments are always an array. Output is float32 PCM with no metadata (`-map_metadata -1`,
bitexact flags), written to `.tmp-<stem>.wav`, length-checked against the input (I1), and only
then renamed over `<stem>.wav` atomically, so a half-written file is never taken for a result.
"""

import functools
import os
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import soundfile as sf

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_compile import compile_chain

Op = dict[str, Any]
ProgressFn = Callable[[float], None]

_SAMPLE_RATE = 44_100  # the conformed source, hence every stem (§4.3)


def _ffmpeg() -> str:
    """The bundled ffmpeg; core passes its path in the environment (SPEC §2.6)."""
    path = os.environ.get("DUBWREN_FFMPEG")
    if not path:
        raise RpcError(-32030, "ffmpeg sidecar path is not configured", "E_PREP_NO_SIDECAR")
    return path


@functools.cache
def _version_of(ffmpeg: str) -> str:
    out = subprocess.run([ffmpeg, "-version"], capture_output=True, text=True, check=False)
    words = out.stdout.split("\n", 1)[0].split()  # "ffmpeg version 9.0.2 Copyright ..."
    if out.returncode != 0 or len(words) < 3 or words[:2] != ["ffmpeg", "version"]:
        raise RpcError(-32034, "Could not read the ffmpeg version.", "E_PREP_FFMPEG")
    return words[2]


def ffmpeg_version() -> str:
    """The bundled ffmpeg's version string; part of the Prep Preset hash (§4.8.4)."""
    return _version_of(_ffmpeg())


def build_command(ffmpeg: str, src: Path, tmp: Path, chain: list[Op]) -> list[str]:
    """The exact ffmpeg argument array for one stem."""
    return [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-progress", "pipe:1",
        "-i", str(src), *compile_chain(chain, _SAMPLE_RATE).args,
        "-c:a", "pcm_f32le", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact",
        "-y", str(tmp),
    ]  # fmt: skip


def _input_info(src: Path) -> tuple[int, float]:
    """(frames, seconds) of a readable stereo input."""
    try:
        info = sf.info(src)
    except sf.LibsndfileError as exc:
        raise RpcError(-32031, f"Could not read {src.name}: {exc}", "E_PREP_BAD_INPUT") from exc
    if info.channels != 2:  # per-channel peq, monoBass and width are stereo ops
        raise RpcError(-32031, f"{src.name} is not stereo", "E_PREP_BAD_INPUT")
    return info.frames, info.duration


def _read_progress(proc: subprocess.Popen[str], duration: float, on_progress: ProgressFn) -> None:
    """`-progress pipe:1` prints key=value blocks; out_time_us is the output position."""
    assert proc.stdout is not None
    for line in proc.stdout:
        key, _, value = line.strip().partition("=")
        if key == "out_time_us" and value.lstrip("-").isdigit() and duration > 0:
            on_progress(min(max(int(value) / 1e6 / duration, 0.0), 0.999))


def _run(cmd: list[str], duration: float, on_progress: ProgressFn) -> None:
    with tempfile.TemporaryFile(mode="w+") as errors:
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errors, text=True) as proc:
            _read_progress(proc, duration, on_progress)
        if proc.returncode != 0:
            errors.seek(0)
            message = f"ffmpeg failed: {errors.read().strip()}"
            raise RpcError(-32032, message, "E_PREP_FFMPEG")


def run_chain(
    src: Path,
    out_dir: Path,
    stem: str,
    chain: list[Op],
    on_progress: ProgressFn | None = None,
) -> Path:
    """Apply `chain` to `src`, return `<out_dir>/<stem>.wav`. `on_progress` gets 0..1, 1.0 last."""
    frames, duration = _input_info(src)
    tmp, final = out_dir / f".tmp-{stem}.wav", out_dir / f"{stem}.wav"
    cmd = build_command(_ffmpeg(), src, tmp, chain)
    try:
        _run(cmd, duration, on_progress or (lambda _p: None))
        written = sf.info(tmp).frames
        if written != frames:
            raise RpcError(
                -32033,
                f"Prep changed the length of {stem} ({frames} -> {written} samples).",
                "E_PREP_LENGTH",
            )
        os.replace(tmp, final)
    finally:
        tmp.unlink(missing_ok=True)
    if on_progress:
        on_progress(1.0)
    return final
