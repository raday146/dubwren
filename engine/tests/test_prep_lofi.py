"""Lo-Fi Tape Prep (SPEC §4.8.10) and the length guarantee over every built-in Prep Preset."""

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from prep_fixtures import validate
from prep_reference import SR, make_signal

from dubwren_engine.handlers import handle
from dubwren_engine.prep_builtins import built_in_presets
from dubwren_engine.prep_params import resolve_preset

REPO = Path(__file__).resolve().parents[2]
LOFI = json.loads((REPO / "engine/src/dubwren_engine/presets/lofi-tape-prep.json").read_text())
STEMS = ["drums", "bass", "vocals", "other", "guitar", "piano"]
DRUMS, BASS, OTHER, VOCALS = 0, 1, 2, 3  # output indexes in the SPEC §4.8.10 table order


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    found = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))
    assert found, "ffmpeg sidecar missing: run `just fetch-sidecars`"
    monkeypatch.setenv("DUBWREN_FFMPEG", str(found[0]))


def rpc(method: str, **params: Any) -> Any:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    assert response is not None and "result" in response, response
    return response["result"]


def make_stems(root: Path, gain: float, seconds: float = 3.0) -> tuple[Path, Path]:
    """A stems folder (all six names) plus the conformed source; odd length on purpose."""
    stems_dir = root / "stems/htdemucs-0badf00d"
    stems_dir.mkdir(parents=True)
    for i, name in enumerate(STEMS):
        x = make_signal(seconds, seed=30 + i) * gain
        sf.write(stems_dir / f"{name}.wav", x[:-137], SR, subtype="FLOAT")
    source = root / "source.44k1.wav"
    sf.write(source, make_signal(seconds, seed=1)[:-137], SR, subtype="FLOAT")
    return stems_dir, source


def read32(path: Path | str) -> np.ndarray:
    return sf.read(path, dtype="float32", always_2d=True)[0]


def chain(resolved: dict[str, Any], index: int) -> list[dict[str, Any]]:
    return resolved["outputs"][index]["chain"]  # type: ignore[no-any-return]


def test_it_ships_as_a_valid_built_in_after_raw() -> None:
    assert validate(LOFI) == {"ok": True}
    assert (LOFI["id"], LOFI["version"], LOFI["builtIn"]) == ("lofi-tape-prep", "1.0.0", True)
    assert LOFI["separation"] == {"model": "htdemucs", "needs": STEMS[:4]}
    assert [p["id"] for p in built_in_presets()][0] == "raw"
    assert "lofi-tape-prep" in [p["id"] for p in rpc("prep.listPresets")]


def test_default_chains_follow_the_spec_table() -> None:
    p = resolve_preset(LOFI, {})
    assert [(o["stem"], o["role"]) for o in p["outputs"]] == [
        ("drums", "main"), ("bass", "main"), ("other", "main"), ("vocals", "main"),
    ]  # fmt: skip
    assert chain(p, DRUMS) == [
        {"op": "lowpass", "freqHz": pytest.approx(12000, abs=40), "slope": 12, "enabled": False},
        {"op": "saturate", "driveDb": 2, "mixPct": 30, "enabled": False},
    ]
    assert chain(p, BASS) == [
        {"op": "highpass", "freqHz": 30, "slope": 24},
        {"op": "saturate", "driveDb": 1.5, "mixPct": 20},
    ]
    assert chain(p, OTHER) == [
        {"op": "lowpass", "freqHz": 9000, "slope": 12},
        {"op": "shelf", "kind": "high", "freqHz": 6000, "gainDb": -1.5},
        {"op": "saturate", "driveDb": 1.5, "mixPct": 25},
    ]
    assert chain(p, VOCALS) == [
        {"op": "lowpass", "freqHz": pytest.approx(11000, abs=40), "slope": 12, "enabled": False},
    ]
    assert p["stemLink"] == {"enabled": True, "maxPeakDbfs": -0.3}


def test_there_is_no_tape_wobble_anywhere() -> None:
    assert not [s for o in LOFI["outputs"] for s in o["chain"] if s["op"] == "tapeWobble"]
    assert set(LOFI["params"]) == {"rolloff", "warmth", "drumTape", "vocalsRolloff"}


def test_rolloff_sets_other_directly_drums_x1_33_vocals_x1_22() -> None:
    p = resolve_preset(LOFI, {"rolloff": 6000, "vocalsRolloff": True, "drumTape": True})
    assert chain(p, OTHER)[0]["freqHz"] == 6000
    assert chain(p, DRUMS)[0]["freqHz"] == pytest.approx(7980)
    assert chain(p, VOCALS)[0]["freqHz"] == pytest.approx(7320)
    knob = LOFI["params"]["rolloff"]
    assert (knob["min"], knob["max"], knob["unit"], knob["default"]) == (6000, 15000, "Hz", 9000)
    top = resolve_preset(LOFI, {"rolloff": 15000})
    assert chain(top, DRUMS)[0]["freqHz"] == pytest.approx(19950)  # inside the 20 kHz op range


def test_warmth_sets_the_saturation_mix() -> None:
    p = resolve_preset(LOFI, {"warmth": 50})
    assert chain(p, OTHER)[2]["mixPct"] == 50
    assert chain(p, BASS)[1]["mixPct"] == pytest.approx(40)
    assert chain(p, DRUMS)[1]["mixPct"] == pytest.approx(60)
    assert resolve_preset(LOFI, {"warmth": 0})["outputs"][OTHER]["chain"][2]["mixPct"] == 0


def test_drum_tape_character_is_off_and_switches_both_drum_steps_together() -> None:
    assert LOFI["params"]["drumTape"]["default"] is False
    off, on = resolve_preset(LOFI, {}), resolve_preset(LOFI, {"drumTape": True})
    assert [s["enabled"] for s in chain(off, DRUMS)] == [False, False]
    assert [s["enabled"] for s in chain(on, DRUMS)] == [True, True]
    assert chain(on, VOCALS)[0]["enabled"] is False  # touches nothing else


def test_include_vocals_toggles_only_the_vocals_lowpass() -> None:
    assert LOFI["params"]["vocalsRolloff"]["default"] is False
    on = resolve_preset(LOFI, {"vocalsRolloff": True})
    assert chain(on, VOCALS)[0]["enabled"] is True
    assert [s["enabled"] for s in chain(on, DRUMS)] == [False, False]
    off = resolve_preset(LOFI, {})
    assert on["outputs"][:VOCALS] == off["outputs"][:VOCALS]


def apply_lofi(root: Path, stems_dir: Path, **params: Any) -> dict[str, Any]:
    return rpc(
        "prep.apply", preset=LOFI, params=params, stemsDir=str(stems_dir), outDir=str(root / "prep")
    )  # type: ignore[no-any-return]


def test_default_drums_file_is_bit_identical_to_the_raw_stem(tmp_path: Path) -> None:
    stems_dir, _ = make_stems(tmp_path, gain=0.4)  # quiet: no linked gain needed
    result = apply_lofi(tmp_path, stems_dir)
    assert result["linkedGainDb"] == 0.0
    drums = next(f for f in result["files"] if Path(f).name == "drums.wav")
    assert np.array_equal(read32(drums), read32(stems_dir / "drums.wav"))
    assert result["compiled"]["drums"] == ""
    bass = next(f for f in result["files"] if Path(f).name == "bass.wav")
    # the other stems are prepped
    assert not np.array_equal(read32(bass), read32(stems_dir / "bass.wav"))


def test_with_a_linked_gain_drums_differ_from_raw_by_that_gain_only(tmp_path: Path) -> None:
    stems_dir, _ = make_stems(tmp_path, gain=2.5)  # hot: the linked gain must attenuate
    result = apply_lofi(tmp_path, stems_dir)
    gain_db = result["linkedGainDb"]
    assert gain_db < 0
    drums = next(f for f in result["files"] if Path(f).name == "drums.wav")
    expected = read32(stems_dir / "drums.wav") * np.float32(10 ** (gain_db / 20))
    assert np.abs(read32(drums) - expected).max() <= 2e-7 * np.abs(expected).max()


def derive_inputs(preset: dict[str, Any], stems_dir: Path, source: Path) -> dict[str, Path]:
    """Derived stem name -> its file, via prep.derive (empty for presets that derive nothing)."""
    wanted = [{"name": d["name"], "method": d["method"]} for d in preset.get("derive") or []]
    if not wanted:
        return {}
    files = rpc("prep.derive", stemsDir=str(stems_dir), conformedWav=str(source), derive=wanted)
    return {w["name"]: Path(f) for w, f in zip(wanted, files["files"], strict=True)}


@pytest.mark.parametrize("everything_on", [False, True])
def test_every_prepped_file_of_every_built_in_has_its_inputs_length(
    tmp_path: Path, everything_on: bool
) -> None:
    stems_dir, source = make_stems(tmp_path, gain=0.6)
    presets = built_in_presets()
    assert {"raw", "drum-replace-prep", "lofi-tape-prep"} <= {p["id"] for p in presets}
    for preset in presets:
        knobs = preset.get("params") or {}
        params = {k: True for k, v in knobs.items() if v["kind"] == "boolean"}
        derived = derive_inputs(preset, stems_dir, source)
        result = rpc(
            "prep.apply", preset=preset, params=params if everything_on else {},
            stemsDir=str(stems_dir), outDir=str(tmp_path / "prep" / preset["id"]),
        )  # fmt: skip
        assert len(result["files"]) == len(preset["outputs"])
        for out, file in zip(preset["outputs"], result["files"], strict=True):
            src = derived.get(out["stem"]) or stems_dir / f"{out['stem']}.wav"
            assert sf.info(file).frames == sf.info(src).frames, (preset["id"], out["stem"])
