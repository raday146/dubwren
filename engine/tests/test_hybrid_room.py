"""The Hybrid Bus room in `render.mix` (SPEC §4.8.13, ADR-0017, ADR-0020): per-member sends taken
after each member's sat slot, per-channel convolution (L⊛IR_L, R⊛IR_R) with a generated IR, and a
return into the bus sum. Each case against a direct (not FFT) convolution of what the same render
makes without the room; synthetic audio only."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from mix_project import SR, document, noise, render, track, write
from test_hybrid_bus import DB_120, bus, impulse_at

ROOT = Path(__file__).parents[2]
IRS = ("small-room-a", "small-room-b", "booth")
SAT = {"enabled": True, "driveDb": 6, "mixPct": 60}


def ir_of(ir_id: str) -> np.ndarray:
    """The IR the app ships, as a float64 `(frames, 2)`."""
    data, sr = sf.read(ROOT / f"resources/ir/{ir_id}.wav", dtype="float64", always_2d=True)
    assert sr == SR and data.shape[1] == 2
    return data


def first_tap(ir_id: str) -> int:
    return int(np.flatnonzero(np.abs(ir_of(ir_id)[:, 0]) > 0)[0])


def room(
    sends: dict[str, float | None], ir_id: str = "small-room-a", **over: Any
) -> dict[str, Any]:
    return {"enabled": True, "irId": ir_id, "sends": sends, "returnDb": 0, **over}


def gain(db: float | None) -> float:
    return 0.0 if db is None else 10 ** (db / 20)


def convolved(x: np.ndarray, ir_id: str) -> np.ndarray:
    """L⊛IR_L and R⊛IR_R, by direct summation, cut to the length of `x`."""
    ir = ir_of(ir_id)
    return np.stack([np.convolve(x[:, c], ir[:, c])[: len(x)] for c in (0, 1)], axis=1)


def rendered(
    project: Path,
    members: list[str],
    inserts: dict[str, Any] | None = None,
    present: tuple[str, ...] = ("a", "b"),
    **over: Any,
) -> np.ndarray:
    tracks = [track(t, f"stems/{t}.wav") for t in present if (project / f"stems/{t}.wav").exists()]
    doc = {**document(tracks), "hybridBus": bus(members, inserts, **over)}
    return render(project, doc).astype("float64")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    write(tmp_path, "stems/a.wav", noise(1) * 0.1)  # small, so that the sum never clips
    write(tmp_path, "stems/b.wav", noise(2) * 0.1)
    return tmp_path


@pytest.mark.parametrize("ir_id", IRS)
@pytest.mark.parametrize(("send_db", "return_db"), [(0, 0), (-18, 0), (-6, -6), (-12, 3)])
def test_the_return_is_the_dry_path_convolved_with_the_ir_at_the_sends_and_the_return(
    project: Path, ir_id: str, send_db: float, return_db: float
) -> None:
    inserts = {"a": {"autoGainDb": 2}}
    dry = rendered(project, ["a", "b"], inserts)
    sends = {"a": send_db, "b": send_db}

    wet = rendered(project, ["a", "b"], inserts, room=room(sends, ir_id, returnDb=return_db))

    expected = dry + gain(send_db) * gain(return_db) * convolved(dry, ir_id)
    np.testing.assert_allclose(wet, expected, atol=2e-6, rtol=0)
    assert np.abs(wet - dry).max() > 1e-3  # the room is heard: not comparing two copies


def test_sends_are_taken_after_the_sat_slot(project: Path) -> None:
    """The room hears what sat made of the member. Its linear-phase filters ring a few samples
    before the render's first sample (D, trimmed), and the room hears that too, so the reference
    from the trimmed render is only close: to 5e-4, while a send before sat would miss by more."""
    with_sat, without = {"a": {"sat": SAT}}, {"a": {"sat": {**SAT, "enabled": False}}}
    dry = rendered(project, ["a"], with_sat, present=("a",))
    plain = rendered(project, ["a"], without, present=("a",))

    wet = rendered(project, ["a"], with_sat, present=("a",), room=room({"a": 0}))

    added = wet - dry
    assert np.abs(added - convolved(dry, "small-room-a")).max() < 5e-4
    assert np.abs(added - convolved(plain, "small-room-a")).max() > 2e-3  # the sat is in it


def test_sends_are_per_member_and_a_non_member_never_sends(project: Path) -> None:
    dry_a = rendered(project, ["a"], present=("a",))
    dry_b = rendered(project, ["b"], present=("b",))
    dry = rendered(project, ["a", "b"])

    wet = rendered(project, ["a", "b"], room=room({"a": -6, "b": -12}))
    outside = rendered(project, ["a"], room=room({"b": 0}))  # b is not a member: ignored

    # Linear: the members' sends add before the IR.
    sent = gain(-6) * dry_a + gain(-12) * dry_b
    np.testing.assert_allclose(wet, dry + convolved(sent, "small-room-a"), atol=2e-6, rtol=0)
    np.testing.assert_array_equal(outside, rendered(project, ["a"]))


@pytest.mark.parametrize("sends", [{"a": None}, {}, {"b": -6}], ids=["null", "absent", "other"])
def test_a_null_or_missing_send_contributes_exactly_nothing(
    project: Path, sends: dict[str, float | None]
) -> None:
    dry = rendered(project, ["a"])

    wet = rendered(project, ["a"], room=room(sends, returnDb=6))

    np.testing.assert_array_equal(wet, dry)


@pytest.mark.parametrize(
    ("enabled", "bus_enabled"), [(False, True), (True, False)], ids=["room off", "bus off"]
)
def test_a_disabled_room_gives_exact_bypass_after_the_trim(
    project: Path, enabled: bool, bus_enabled: bool
) -> None:
    inserts = {"a": {"sat": SAT}}
    at_rest = rendered(project, ["a"], inserts, enabled=bus_enabled)

    wet = rendered(
        project,
        ["a"],
        inserts,
        enabled=bus_enabled,
        room=room({"a": 0}, returnDb=6, enabled=enabled),
    )

    assert wet.shape == (SR, 2)
    assert np.abs(wet - at_rest).max() <= DB_120


def test_an_impulse_through_a_send_returns_the_ir_from_the_same_sample_as_the_dry_path(
    project: Path,
) -> None:
    frame, amp = 12_345, 0.25
    write(project, "stems/a.wav", impulse_at(frame, amp))
    (project / "stems/b.wav").unlink()

    dry = rendered(project, ["a"])
    added = rendered(project, ["a"], room=room({"a": -6})) - dry

    # The dry impulse is on its own sample (D trimmed); the IR starts there, tap for tap.
    assert np.argmax(np.abs(dry[:, 0])) == frame
    start = frame + first_tap("small-room-a")
    assert np.flatnonzero(np.abs(added[:, 0]) > 1e-9)[0] == start
    assert np.flatnonzero(np.abs(added[:, 1]) > 1e-9)[0] == start
    np.testing.assert_allclose(added, gain(-6) * convolved(dry, "small-room-a"), atol=2e-6, rtol=0)


def test_the_channels_are_convolved_each_with_its_own_ir_channel(project: Path) -> None:
    """The mapping the browser's ConvolverNode must reproduce: a left-only input comes back on the
    left only, through IR_L, and a right-only input on the right only, through IR_R."""
    ir = ir_of("small-room-a")
    assert not np.array_equal(ir[:, 0], ir[:, 1])
    assert len(ir) < SR
    (project / "stems/b.wav").unlink()
    for channel in (0, 1):
        x = np.zeros((SR, 2), dtype="float32")
        x[1000, channel] = 0.5
        write(project, "stems/a.wav", x)

        dry = rendered(project, ["a"])
        added = rendered(project, ["a"], room=room({"a": 0})) - dry

        assert np.abs(added[:, 1 - channel]).max() < 1e-12  # no cross-talk (FFT noise floor)
        np.testing.assert_allclose(added, convolved(dry, "small-room-a"), atol=2e-6, rtol=0)
        assert np.abs(added[:, channel]).max() > 0.05


def test_the_tail_past_the_end_of_the_song_is_cut_and_nothing_wraps(project: Path) -> None:
    write(project, "stems/a.wav", impulse_at(SR - 10, 0.5))
    (project / "stems/b.wav").unlink()

    added = rendered(project, ["a"], room=room({"a": 0})) - rendered(project, ["a"])

    assert added.shape == (SR, 2)
    assert np.abs(added[: SR - 10]).max() <= 1e-9  # nothing before the impulse: no wrap-around


def test_the_ir_files_are_where_the_frozen_engine_reads_them() -> None:
    import dubwren_engine

    for ir_id in IRS:
        packaged = Path(dubwren_engine.__file__).parent / "ir" / f"{ir_id}.wav"
        assert packaged.read_bytes() == (ROOT / f"resources/ir/{ir_id}.wav").read_bytes()
