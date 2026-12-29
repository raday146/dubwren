"""Prep op -> ffmpeg filtergraph compiler (SPEC §4.8.6; golden-tested, pinned by Spike S5).

Pure string work, no numpy: the ops come from an already validated Prep Preset. Only filter names
from FILTERS and numbers formatted `%.6g` ever reach ffmpeg (I3). Bump COMPILER_VERSION whenever
the output for any op changes; it is part of the Prep Preset hash, so stale caches drop out.

Decisions (see engine/README.md, "Prep op compiler"):
- `saturate` oversamples 4x with an explicit `aresample` sandwich (the accurate variant, meets the
  -60 dB criterion with margin), because asoftclip's own `oversample` option is broken.
- 24 dB/oct slopes are two identical Q 0.707 stages, as the §4.8.6 table says.
"""

import math
from dataclasses import dataclass
from typing import Any, Literal

COMPILER_VERSION = "1"

Op = dict[str, Any]

# The closed table of filter names the compiler may emit (fuzz-tested against its own output).
FILTERS = frozenset({
    "aformat", "highpass", "lowpass", "lowshelf", "highshelf", "equalizer", "volume",
    "asplit", "aresample", "asoftclip", "amix", "pan", "extrastereo",
    "apad", "vibrato", "atrim", "asetpts",
})  # fmt: skip

# ffmpeg's biquads run in the negotiated sample format; with float32 input a 20 Hz highpass is only
# -58.6 dB from a float64 reference. Every biquad group is therefore preceded by this (S5).
_DOUBLE = "aformat=sample_fmts=dblp"
# `aresample` quality for the saturate sandwich: ffmpeg's defaults roll off at 20 kHz (S5).
_RESAMPLE = "filter_size=64:cutoff=0.99"
_VIBRATO_MS = 5  # vibrato's internal delay buffer


@dataclass(frozen=True)
class Compiled:
    """ffmpeg arguments for one chain: `-af ...`, `-filter_complex ... -map [aN]`, or nothing."""

    args: list[str]
    kind: Literal["copy", "af", "complex"]


def g(x: float) -> str:
    """`%.6g`, with no negative zero (`-0` would be a different token for the same number)."""
    return "%.6g" % (x + 0.0)


def _vibrato_geometry(sr: int) -> tuple[int, float]:
    """(mean-delay buffer in samples, peak delay swing per unit depth in samples) of vibrato.

    Measured at 44.1 kHz in Spike S5 (221 and 110); other rates follow vibrato's own
    `buf = sr * 0.005 + 0.5` and are NOT verified (the conformed source is always 44.1 kHz)."""
    buf = int(sr * _VIBRATO_MS / 1000 + 0.5)
    return buf, (buf - 1) / 2


def wobble_depth(cents: float, hz: float, sr: int) -> float:
    """vibrato `d` for a *peak* pitch deviation of `cents` at LFO `hz`.

    pitch ratio = 1 - d(delay)/dt, so cents = 1200*log2(1 + 2*pi*hz*d*swing/sr)."""
    _, swing = _vibrato_geometry(sr)
    return (2 ** (cents / 1200) - 1) / (2 * math.pi * hz * swing / sr)


def _wobble(op: Op, sr: int) -> list[str]:
    """vibrato delays the audio by 2.5-5 ms and cuts the tail. Pad the tail by that mean delay,
    run it, drop the head: timing and length are unchanged (I1)."""
    d = float(g(wobble_depth(op["wowCents"], op["wowHz"], sr)))  # the exact value ffmpeg sees
    buf, swing = _vibrato_geometry(sr)
    n = round(buf - swing * d)
    return [
        f"apad=pad_len={n}",
        f"vibrato=f={g(op['wowHz'])}:d={g(d)}",
        f"atrim=start_sample={n}",
        "asetpts=PTS-STARTPTS",
    ]


def _linear(op: Op, sr: int) -> list[str] | None:
    """Filters of a 1-in/1-out op, or None for `saturate` (the one op that needs a split)."""
    kind = op["op"]
    if kind in ("highpass", "lowpass"):
        # 24 dB/oct = two identical Q 0.707 stages (as §4.8.6 says; -6 dB at fc, Linkwitz-Riley)
        stage = f"{kind}=f={g(op['freqHz'])}:p=2"
        return [_DOUBLE] + [stage] * (2 if op["slope"] == 24 else 1)
    if kind == "shelf":
        return [_DOUBLE, f"{op['kind']}shelf=f={g(op['freqHz'])}:g={g(op['gainDb'])}"]
    if kind == "peq":
        side = {"both": "", "left": ":c=FL", "right": ":c=FR"}[op["channels"]]
        eq = f"equalizer=f={g(op['freqHz'])}:t=q:w={g(op['q'])}:g={g(op['gainDb'])}{side}"
        return [_DOUBLE, eq]
    if kind == "gain":
        return [f"volume={g(op['db'])}dB"]
    if kind == "monoBass":  # M=(L+R)/2, S=(L-R)/2; highpass S only; L=M+S, R=M-S
        return [
            _DOUBLE,
            "pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0-0.5*c1",
            f"highpass=f={g(op['belowHz'])}:p=2:c=FR",
            "pan=stereo|c0=c0+c1|c1=c0-c1",
        ]
    if kind == "width":
        return [f"extrastereo=m={g(op['pct'] / 100)}:c=false"]
    if kind == "tapeWobble":
        return _wobble(op, sr)
    return None


def _is_graph_op(op: Op) -> bool:
    """Ops that make the chain a `-filter_complex` (§4.8.6 graph assembly)."""
    return op["op"] in ("saturate", "monoBass") or (op["op"] == "peq" and op["channels"] != "both")


def _saturate(op: Op, sr: int, cur: str, n: int) -> list[str]:
    """dry/wet around tanh. asoftclip's own `oversample` option is broken in the bundled build
    (about -6 dB and a ~1 sample delay), so the 4x oversampling is an explicit aresample sandwich.
    amix must say normalize=0 (it defaults to dividing by the weight sum)."""
    drive, mix = op["driveDb"], op["mixPct"] / 100
    wet = (
        f"[w{n}]volume={g(drive)}dB,aresample={4 * sr}:{_RESAMPLE},asoftclip=type=tanh,"
        f"aresample={sr}:{_RESAMPLE},volume={g(0.0 - drive)}dB[s{n}]"
    )
    weights = f"'{g(1 - mix)} {g(mix)}'"
    return [
        f"[{cur}]asplit=2[d{n}][w{n}]",
        wet,
        f"[d{n}][s{n}]amix=inputs=2:weights={weights}:normalize=0:duration=longest[a{n}]",
    ]


def _graph(steps: list[Op], sr: int) -> tuple[list[str], str]:
    """`-filter_complex` segments and the final label; linear runs become `[in]f1,f2[aN]`."""
    parts: list[str] = []
    cur, n = "0:a", 0
    pending: list[str] = []

    def flush() -> None:
        nonlocal cur, n, pending
        if pending:
            parts.append(f"[{cur}]{','.join(pending)}[a{n}]")
            cur, n, pending = f"a{n}", n + 1, []

    for op in steps:
        linear = _linear(op, sr)
        if linear is not None:
            pending += linear
            continue
        flush()
        parts.extend(_saturate(op, sr, cur, n))
        cur, n = f"a{n}", n + 1
    flush()
    return parts, cur


def compile_chain(chain: list[Op], sr: int = 44_100) -> Compiled:
    """Compile a validated chain (disabled steps are skipped) for audio at sample rate `sr`.

    Chains of 1-in/1-out ops become `-af`; any graph op (saturate, monoBass, per-channel peq)
    makes the whole chain a `-filter_complex` with generated labels."""
    steps = [op for op in chain if op.get("enabled") is not False]
    if not steps:
        return Compiled([], "copy")
    if not any(_is_graph_op(op) for op in steps):
        filters = [f for op in steps for f in _linear(op, sr) or []]
        return Compiled(["-af", ",".join(filters)], "af")
    parts, last = _graph(steps, sr)
    return Compiled(["-filter_complex", ";".join(parts), "-map", f"[{last}]"], "complex")
