"""The room's generated impulse responses (SPEC §4.8.13, §9): `scripts/gen_ir.py` makes them, the
same bytes every run, and the committed copies (for the app, the engine and the interface) are
those bytes."""

import base64
import importlib.util
import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

ROOT = Path(__file__).parents[2]
SPEC = importlib.util.spec_from_file_location("gen_ir", ROOT / "scripts/gen_ir.py")
assert SPEC and SPEC.loader
gen_ir = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gen_ir)

IDS = ["small-room-a", "small-room-b", "booth"]


def test_the_generator_makes_exactly_the_three_irs_of_the_contract() -> None:
    assert sorted(gen_ir.IRS) == sorted(IDS)


@pytest.mark.parametrize("ir_id", IDS)
def test_an_ir_is_two_channels_of_0_3_to_0_6_seconds_at_44_1_khz(ir_id: str) -> None:
    ir = gen_ir.make_ir(ir_id)

    assert ir.dtype == np.float32 and ir.ndim == 2 and ir.shape[1] == 2
    assert 0.3 <= len(ir) / 44_100 <= 0.6


@pytest.mark.parametrize("ir_id", IDS)
def test_an_ir_is_pre_normalized_to_unit_energy_per_channel(ir_id: str) -> None:
    ir = gen_ir.make_ir(ir_id).astype("float64")

    np.testing.assert_allclose((ir**2).sum(axis=0), [1.0, 1.0], rtol=1e-6)


@pytest.mark.parametrize("ir_id", IDS)
def test_an_ir_has_early_reflections_a_decaying_tail_and_two_different_channels(
    ir_id: str,
) -> None:
    ir = gen_ir.make_ir(ir_id).astype("float64")
    energy = (ir**2).sum(axis=1)
    early, late = energy[: len(ir) // 4].sum(), energy[len(ir) // 2 :].sum()

    assert early > 10 * late  # it decays
    assert late > 0  # there is a tail
    assert not np.array_equal(ir[:, 0], ir[:, 1])  # decorrelated: the channel mapping matters
    assert np.abs(ir).max() < 1  # no sample is clipped


def test_the_irs_differ_from_each_other() -> None:
    a, b = gen_ir.make_ir("small-room-a"), gen_ir.make_ir("small-room-b")

    assert len(a) != len(b) or not np.array_equal(a, b)


def test_the_generator_is_deterministic(tmp_path: Path) -> None:
    first, second = tmp_path / "first", tmp_path / "second"
    gen_ir.write_all(first)
    gen_ir.write_all(second)

    names = sorted(p.name for p in first.iterdir())
    assert names == sorted([f"{i}.wav" for i in IDS] + ["roomIrs.ts"])
    for name in names:
        assert (first / name).read_bytes() == (second / name).read_bytes(), name


def test_the_committed_files_are_what_the_generator_makes(tmp_path: Path) -> None:
    gen_ir.write_all(tmp_path)

    for ir_id in IDS:
        made = (tmp_path / f"{ir_id}.wav").read_bytes()
        for where in ("resources/ir", "engine/src/dubwren_engine/ir"):
            assert (ROOT / where / f"{ir_id}.wav").read_bytes() == made, f"{where}/{ir_id}"
    assert (ROOT / "ui/src/mix/roomIrs.ts").read_bytes() == (tmp_path / "roomIrs.ts").read_bytes()


def test_the_wav_files_hold_the_samples_the_interface_embeds() -> None:
    text = (ROOT / "ui/src/mix/roomIrs.ts").read_text()
    for ir_id in IDS:
        samples, sr = sf.read(ROOT / f"resources/ir/{ir_id}.wav", dtype="float32", always_2d=True)
        match = json.loads(text.split(f'"{ir_id}": ', 1)[1].split("\n", 1)[0].rstrip(","))
        planar = np.frombuffer(base64.b64decode(match["data"]), dtype="<f4")
        assert sr == 44_100 and match["frames"] == len(samples)
        assert np.array_equal(planar.reshape(2, -1).T, samples)


def test_every_committed_ir_is_listed_in_about_licenses_as_generated_by_us() -> None:
    index = json.loads((ROOT / "resources/licenses/index.json").read_text())
    entry = next(c for c in index["components"] if "files" in c)
    listed = sorted(entry["files"])

    assert listed == sorted(f"resources/ir/{i}.wav" for i in IDS)
    assert "generated" in entry["note"].lower()
    for path in entry["licenseFiles"]:
        assert (ROOT / "resources/licenses" / path).is_file()
