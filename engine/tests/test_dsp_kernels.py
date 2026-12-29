"""The `dsp-kernels` PyO3 extension (SPEC §4.8.13) and its equality with the WASM build.

The WASM side runs the same Rust source the AudioWorklet loads, under wasmtime. Build it first:
`just build-wasm` (`just test-engine` does).
"""

import math
from pathlib import Path

import dsp_kernels
import numpy as np
import pytest
from wasmtime import Instance, Module, Store

SR = 44_100.0
QUANTUM = 128
WASM = (
    Path(__file__).parents[2] / "target/wasm32-unknown-unknown/release/dsp_kernels.wasm"
)  # the repo's target dir


def f32(values: np.ndarray) -> bytes:
    return np.asarray(values, dtype="<f4").tobytes()


def from_f32(data: bytes) -> np.ndarray:
    return np.frombuffer(data, dtype="<f4")


def db(x: float) -> float:
    return 20 * math.log10(x)


def test_follower_reaches_63_percent_after_one_attack_time_constant() -> None:
    follower = dsp_kernels.Follower(48_000.0, 2.0, 120.0)

    env = from_f32(follower.process(f32(np.ones(96))))  # 2 ms at 48 kHz

    assert env[-1] == pytest.approx(1 - math.exp(-1), abs=1e-6)  # float32 output


def test_follower_keeps_its_state_between_calls() -> None:
    whole = dsp_kernels.Follower(SR, 2.0, 120.0).process(f32(np.ones(1000)))
    follower = dsp_kernels.Follower(SR, 2.0, 120.0)
    halves = follower.process(f32(np.ones(300))) + follower.process(f32(np.ones(700)))

    assert halves == whole


def test_glue_applies_the_static_gain_curve() -> None:
    # Threshold -20 dB, ratio 2, knee 6 dB, settled: -40 dB in the clear, 0 dB is 10 dB down.
    for level_db, reduction_db in [(-40.0, 0.0), (-20.0, 0.375), (0.0, 10.0)]:
        level = 10 ** (level_db / 20)
        glue = dsp_kernels.Glue(SR)
        samples = f32(np.full(200_000, level))
        left, _ = glue.process(samples, samples)
        out = float(from_f32(left)[-1])
        assert db(out / level) == pytest.approx(-reduction_db, abs=1e-4)


def test_glue_takes_its_parameters_and_is_stereo_linked() -> None:
    glue = dsp_kernels.Glue(SR, threshold_db=-20.0, ratio=4.0, makeup_db=2.0)
    loud, quiet = f32(np.full(200_000, 1.0)), f32(np.full(200_000, 0.01))

    left, right = glue.process(loud, quiet)

    # Reduction at 0 dB with ratio 4 is 15 dB; makeup 2 dB; the quiet side gets the same gain.
    assert db(float(from_f32(left)[-1])) == pytest.approx(-13.0, abs=1e-3)
    assert db(float(from_f32(right)[-1]) / 0.01) == pytest.approx(-13.0, abs=1e-3)


def test_audio_that_is_not_float32_is_refused() -> None:
    with pytest.raises(ValueError, match="multiple of 4"):
        dsp_kernels.Follower(SR, 2.0, 120.0).process(b"\x00\x00\x00")
    with pytest.raises(ValueError, match="length"):
        dsp_kernels.Glue(SR).process(f32(np.zeros(4)), f32(np.zeros(5)))


class Wasm:
    """The `dsp_kernels.wasm` exports, driven in 128-frame quanta like an AudioWorklet."""

    def __init__(self) -> None:
        assert WASM.is_file(), f"{WASM} is missing: run `just build-wasm`"
        self.store = Store()
        instance = Instance(self.store, Module.from_file(self.store.engine, str(WASM)), [])
        self.x = instance.exports(self.store)

    def call(self, name: str, *args: float) -> int:
        return self.x[name](self.store, *args)

    def quanta(
        self, process: str, handle: int, planes: int, read: int, channels: list[np.ndarray]
    ) -> list[bytes]:
        """Calls `process` once per 128-frame quantum, writing `channels` to the planes at `planes`
        and reading them back (or the plane `read` frames on) after each call."""
        frames = len(channels[0])
        out = [bytearray() for _ in channels]
        for start in range(0, frames, QUANTUM):
            n = min(QUANTUM, frames - start)
            for i, channel in enumerate(channels):
                self.write(planes + 4 * QUANTUM * i, channel[start : start + n])
            self.call(process, handle, n)
            for i in range(len(channels)):
                at = planes + 4 * QUANTUM * (i + read)
                out[i] += self.x["memory"].read(self.store, at, at + 4 * n)
        return [bytes(o) for o in out]

    def write(self, at: int, values: np.ndarray) -> None:
        self.x["memory"].write(self.store, f32(values), at)

    def glue(self, left: np.ndarray, right: np.ndarray) -> list[bytes]:
        h = self.call("glue_new", SR, -20.0, 2.0, 6.0, 20.0, 200.0, 0.0, QUANTUM)
        return self.quanta("glue_process", h, self.call("glue_planes", h), 0, [left, right])

    def wow(self, left: np.ndarray, right: np.ndarray) -> list[bytes]:
        h = self.call("wow_new", SR, 5.0, 0.4, 1.5, 7.0, 0.35, 1, QUANTUM)
        return self.quanta("wow_process", h, self.call("wow_planes", h), 0, [left, right])

    def follower(self, audio: np.ndarray) -> bytes:
        h = self.call("follower_new", SR, 2.0, 120.0, QUANTUM)
        # The envelope is the plane after the input.
        return self.quanta("follower_process", h, self.call("follower_planes", h), 1, [audio])[0]


def fixture(frames: int) -> tuple[np.ndarray, np.ndarray]:
    """Synthetic stereo: kick-like bursts every half second over hiss, from a seeded generator."""
    rng = np.random.default_rng(79)
    t = np.arange(frames)
    kick = 0.9 * np.exp(-(t % 22_050) / 3_000.0) * np.sin(2 * np.pi * 60 * (t % 22_050) / SR)
    return tuple(  # type: ignore[return-value]
        (kick * scale + 0.02 * rng.standard_normal(frames)).astype("<f4") for scale in (1.0, 0.7)
    )


def test_wasm_and_pyo3_give_the_same_bits_on_a_fixed_fixture() -> None:
    left, right = fixture(10 * 44_100 + 77)  # not a whole number of quanta
    wasm = Wasm()

    wasm_l, wasm_r = wasm.glue(left, right)
    py_l, py_r = dsp_kernels.Glue(SR).process(f32(left), f32(right))
    assert wasm_l == py_l
    assert wasm_r == py_r
    assert from_f32(py_l).tolist() != left.tolist()  # the compressor did something

    py_wow = dsp_kernels.WowFlutter(SR, 5.0, 0.4, 1.5, 7.0, 0.35, 1).process(f32(left), f32(right))
    assert wasm.wow(left, right) == list(py_wow)  # the live preview's wow is the engine's

    py_env = dsp_kernels.Follower(SR, 2.0, 120.0).process(f32(left))
    assert wasm.follower(left) == py_env
    assert float(from_f32(py_env).max()) > 0.1  # not silence


def test_non_finite_samples_are_silence_in_both_builds() -> None:
    left, right = fixture(2_000)
    left, right = left.copy(), right.copy()
    left[[10, 500, 501]] = [np.nan, np.inf, -np.inf]
    right[500] = np.nan
    silenced_l, silenced_r = left.copy(), right.copy()
    silenced_l[~np.isfinite(silenced_l)] = 0
    silenced_r[~np.isfinite(silenced_r)] = 0

    py_l, py_r = dsp_kernels.Glue(SR).process(f32(left), f32(right))
    assert (py_l, py_r) == dsp_kernels.Glue(SR).process(f32(silenced_l), f32(silenced_r))
    assert np.isfinite(from_f32(py_l)).all()
    wasm = Wasm()
    assert wasm.glue(left, right) == [py_l, py_r]

    env = dsp_kernels.Follower(SR, 2.0, 120.0).process(f32(left))
    assert env == dsp_kernels.Follower(SR, 2.0, 120.0).process(f32(silenced_l))
    assert wasm.follower(left) == env


def test_bad_constructor_parameters_do_not_break_either_build() -> None:
    audio = f32(np.ones(300))
    env = from_f32(dsp_kernels.Follower(0.0, -1.0, 0.0).process(audio))
    left, _ = dsp_kernels.Glue(-1.0, attack_ms=0.0, release_ms=-5.0).process(audio, audio)
    assert np.isfinite(env).all() and np.isfinite(from_f32(left)).all()

    wasm = Wasm()  # max_frames 0 is one frame, not a dangling plane
    glue = wasm.call("glue_new", SR, -20.0, 2.0, 6.0, 0.0, 0.0, 0.0, 0)
    wasm.call("glue_process", glue, QUANTUM)
    follower = wasm.call("follower_new", 0.0, 0.0, -1.0, 0)
    wasm.call("follower_process", follower, QUANTUM)
