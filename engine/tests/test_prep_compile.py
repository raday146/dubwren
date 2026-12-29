"""Op compiler (SPEC §4.8.6): golden tests vs numpy references, length invariant, fuzz, assembly."""

import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from prep_reference import SR, make_signal, reference, residual_db
from scipy.signal import hilbert

from dubwren_engine.prep_compile import compile_chain

REPO = Path(__file__).resolve().parents[2]
LIMIT_DB = -60.0
Op = dict[str, Any]


@pytest.fixture(scope="module")
def ffmpeg() -> str:
    """The pinned sidecar from `just fetch-sidecars`, never Homebrew's."""
    found = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))
    assert found, "ffmpeg sidecar missing: run `just fetch-sidecars`"
    return str(found[0])


def apply(ffmpeg: str, x: np.ndarray, chain: list[Op], tmp: Path) -> np.ndarray:
    """Compile `chain` and run it with the §4.8.6 output arguments."""
    src, dst = tmp / "in.wav", tmp / "out.wav"
    sf.write(src, x, SR, subtype="FLOAT")
    compiled = compile_chain(chain, SR)
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-i", str(src), *compiled.args,
        "-c:a", "pcm_f32le", "-map_metadata", "-1", "-fflags", "+bitexact",
        "-flags:a", "+bitexact", "-y", str(dst),
    ]  # fmt: skip
    subprocess.run(cmd, check=True)
    out, sr = sf.read(dst, dtype="float32", always_2d=True)
    assert sr == SR
    return out


@pytest.fixture(scope="module")
def music() -> np.ndarray:
    return make_signal(8.0)


@pytest.fixture(scope="module")
def music_bl() -> np.ndarray:
    """Band-limited to 20 kHz, for the oversampled saturate."""
    return make_signal(8.0, band_limit_hz=20000)


GOLDEN: list[Op] = [
    {"op": "gain", "db": -2.5},
    {"op": "gain", "db": 6},
    {"op": "gain", "db": -24},
    *({"op": "highpass", "freqHz": f, "slope": sl} for f in (20, 30, 120, 1000) for sl in (12, 24)),
    *({"op": "lowpass", "freqHz": f, "slope": sl} for f in (1000, 9000, 20000) for sl in (12, 24)),
    {"op": "shelf", "kind": "low", "freqHz": 100, "gainDb": -6},
    {"op": "shelf", "kind": "low", "freqHz": 20, "gainDb": 6},
    {"op": "shelf", "kind": "high", "freqHz": 6000, "gainDb": -1.5},
    {"op": "shelf", "kind": "high", "freqHz": 16000, "gainDb": 6},
    {"op": "peq", "freqHz": 70, "q": 1, "gainDb": -2, "channels": "both"},
    {"op": "peq", "freqHz": 20, "q": 0.3, "gainDb": 6, "channels": "both"},
    {"op": "peq", "freqHz": 16000, "q": 4, "gainDb": -6, "channels": "both"},
    {"op": "peq", "freqHz": 80, "q": 1, "gainDb": 6, "channels": "left"},
    {"op": "peq", "freqHz": 80, "q": 1, "gainDb": 6, "channels": "right"},
    *({"op": "width", "pct": p} for p in (0, 50, 100, 150)),
    *({"op": "monoBass", "belowHz": f} for f in (60, 120, 200)),
    *(
        {"op": "saturate", "driveDb": d, "mixPct": m}
        for d, m in ((0, 100), (1.5, 50), (6, 100), (9, 100), (9, 0))
    ),
    {"op": "tapeWobble", "wowCents": 6, "wowHz": 1.0},
    {"op": "tapeWobble", "wowCents": 6, "wowHz": 0.3},
    {"op": "tapeWobble", "wowCents": 3, "wowHz": 0.5},
    {"op": "tapeWobble", "wowCents": 0, "wowHz": 0.5},
]


@pytest.mark.parametrize("op", GOLDEN, ids=lambda o: f"{o['op']}-{list(o.values())[1:]}")
def test_golden(
    ffmpeg: str, music: np.ndarray, music_bl: np.ndarray, op: Op, tmp_path: Path
) -> None:
    x = music_bl if op["op"] == "saturate" else music
    out = apply(ffmpeg, x, [op], tmp_path)
    assert len(out) == len(x)
    residual = residual_db(out, reference(x, op))
    print(f"residual {residual:8.1f} dB  {op}")  # visible with `pytest -s`
    assert residual < LIMIT_DB


# ---------------------------------------------------------------- length invariant (I1)

LENGTHS = [1, 100, 221, 1000, 44_117, 133_321]


def _one_of_each_op() -> list[Op]:
    first: dict[str, Op] = {}
    for op in GOLDEN:
        first.setdefault(op["op"], op)
    return list(first.values())


@pytest.mark.parametrize("n", LENGTHS)
def test_every_op_keeps_the_length_to_the_sample(ffmpeg: str, n: int, tmp_path: Path) -> None:
    """Output length - input length == 0 samples, for each op alone and all of them chained."""
    x = (np.random.default_rng(n).standard_normal((n, 2)) * 0.1).astype(np.float32)
    ops = _one_of_each_op()
    for chain in [*([op] for op in ops), ops]:
        out = apply(ffmpeg, x, chain, tmp_path)
        assert len(out) - len(x) == 0, f"{[o['op'] for o in chain]} at {n} samples"


# ---------------------------------------------------------------- behaviour beyond the residual


def test_per_channel_peq_leaves_the_other_channel_bit_identical(
    ffmpeg: str, music: np.ndarray, tmp_path: Path
) -> None:
    op: Op = {"op": "peq", "freqHz": 80, "q": 1, "gainDb": 6, "channels": "left"}
    out = apply(ffmpeg, music, [op], tmp_path)
    assert np.array_equal(out[:, 1], music[:, 1])
    assert not np.allclose(out[:, 0], music[:, 0])


def _tone(hz: float, seconds: float) -> np.ndarray:
    t = np.arange(int(SR * seconds)) / SR
    return np.repeat((0.5 * np.sin(2 * np.pi * hz * t))[:, None], 2, axis=1).astype(np.float32)


def test_tape_wobble_peak_deviation_is_the_requested_cents(ffmpeg: str, tmp_path: Path) -> None:
    out = apply(
        ffmpeg, _tone(1000, 8), [{"op": "tapeWobble", "wowCents": 6, "wowHz": 1.0}], tmp_path
    )
    phase = np.unwrap(np.angle(hilbert(out[:, 0].astype(np.float64))))
    freq = np.diff(phase) * SR / (2 * np.pi)
    freq = np.convolve(freq, np.ones(2205) / 2205, mode="valid")  # 50 ms mean; the LFO is 1 Hz
    freq = freq[SR:-SR]  # drop the edges
    assert 1200 * np.log2(freq.max() / 1000) == pytest.approx(6, rel=0.05)


def test_saturate_oversampling_keeps_a_bright_sine_from_aliasing(
    ffmpeg: str, tmp_path: Path
) -> None:
    """+9 dB of tanh on 10 kHz: plain asoftclip aliases to -19 dB against the ideal 4x reference."""
    sine = _tone(10_000, 2)
    op: Op = {"op": "saturate", "driveDb": 9, "mixPct": 100}
    assert residual_db(apply(ffmpeg, sine, [op], tmp_path), reference(sine, op)) < LIMIT_DB


# ---------------------------------------------------------------- graph assembly (§4.8.6)

CHAIN_FULL: list[Op] = [
    {"op": "highpass", "freqHz": 30, "slope": 24},
    {"op": "peq", "freqHz": 300, "q": 1, "gainDb": 2, "channels": "both"},
    {"op": "monoBass", "belowHz": 120},
    {"op": "saturate", "driveDb": 3, "mixPct": 25},
    {"op": "width", "pct": 110},
    {"op": "tapeWobble", "wowCents": 2, "wowHz": 0.5},
    {"op": "saturate", "driveDb": 1, "mixPct": 40},
]


def test_empty_or_all_disabled_chain_is_a_plain_copy() -> None:
    assert compile_chain([]).args == []
    assert compile_chain([{"op": "gain", "db": -1, "enabled": False}]).kind == "copy"


def test_single_in_single_out_ops_become_an_af_chain() -> None:
    chain: list[Op] = [
        {"op": "highpass", "freqHz": 30, "slope": 12},
        {"op": "peq", "freqHz": 300, "q": 1, "gainDb": 2, "channels": "both"},
        {"op": "gain", "db": -3},
        {"op": "width", "pct": 100},
        {"op": "tapeWobble", "wowCents": 2, "wowHz": 0.5},
    ]
    compiled = compile_chain(chain)
    assert compiled.kind == "af"
    assert compiled.args[0] == "-af" and len(compiled.args) == 2


@pytest.mark.parametrize(
    "graph_op",
    [
        {"op": "saturate", "driveDb": 3, "mixPct": 25},
        {"op": "monoBass", "belowHz": 120},
        {"op": "peq", "freqHz": 80, "q": 1, "gainDb": 3, "channels": "right"},
    ],
    ids=["saturate", "monoBass", "peq-per-channel"],
)
def test_any_graph_op_makes_the_chain_a_filter_complex(graph_op: Op) -> None:
    compiled = compile_chain([{"op": "gain", "db": -1}, graph_op, {"op": "gain", "db": 1}])
    assert compiled.kind == "complex"
    assert compiled.args[0] == "-filter_complex" and compiled.args[2] == "-map"
    assert "-af" not in compiled.args


def test_disabled_steps_are_omitted() -> None:
    off: Op = {"op": "saturate", "driveDb": 3, "mixPct": 25, "enabled": False}
    assert compile_chain([off, {"op": "gain", "db": -1}]).args == ["-af", "volume=-1dB"]


def test_the_saturate_amix_does_not_normalize() -> None:
    graph = compile_chain([{"op": "saturate", "driveDb": 3, "mixPct": 25}]).args[1]
    assert "normalize=0" in graph and "weights='0.75 0.25'" in graph
    assert "oversample" not in graph  # asoftclip's own option is broken in the bundled build


def test_mixed_chain_matches_the_reference_chain(
    ffmpeg: str, music_bl: np.ndarray, tmp_path: Path
) -> None:
    out = apply(ffmpeg, music_bl, CHAIN_FULL, tmp_path)
    ref = music_bl
    for op in CHAIN_FULL:
        ref = reference(ref, op).astype(np.float32)
    assert len(out) == len(music_bl)
    assert residual_db(out, ref) < LIMIT_DB
