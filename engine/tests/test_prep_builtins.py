"""Built-in Prep Presets (SPEC §4.8.10) and the plan -> derive -> apply flow over JSON-RPC."""

import json
import math
import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from prep_fixtures import validate
from prep_reference import SR, make_signal

from dubwren_engine import prep_run
from dubwren_engine.handlers import handle

REPO = Path(__file__).resolve().parents[2]
PRESETS = REPO / "engine/src/dubwren_engine/presets"
STEMS = ["drums", "bass", "vocals", "other"]


def load(name: str) -> dict[str, Any]:
    return json.loads((PRESETS / f"{name}.json").read_text())


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    found = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))
    assert found, "ffmpeg sidecar missing: run `just fetch-sidecars`"
    monkeypatch.setenv("DUBWREN_FFMPEG", str(found[0]))


def rpc(method: str, **params: Any) -> Any:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    assert response is not None and "result" in response, response
    return response["result"]


@pytest.fixture
def project(tmp_path: Path) -> Path:
    """An imported source and a finished 4-stem separation (import, then separation)."""
    (tmp_path / "source").mkdir()
    sf.write(tmp_path / "source/source.44k1.wav", make_signal(3.0, seed=1), SR, subtype="FLOAT")
    (tmp_path / "source/source.json").write_text(json.dumps({"sha256": "abc", "durationSec": 3}))
    d = tmp_path / "stems/htdemucs-0badf00d"
    d.mkdir(parents=True)
    for i, name in enumerate(STEMS):
        sf.write(d / f"{name}.wav", make_signal(3.0, seed=30 + i) * 0.6, SR, subtype="FLOAT")
    record = {"key": "abc|htdemucs|4.1.0|f", "model": "htdemucs", "stems": STEMS, "durationSec": 3}
    (d / "separation.json").write_text(json.dumps(record))
    return tmp_path


def read64(path: Path | str) -> np.ndarray:
    return sf.read(path, dtype="float32", always_2d=True)[0].astype(np.float64)


def test_the_built_ins_ship_and_pass_validation() -> None:
    names = ["drum-replace-prep", "lofi-tape-prep", "raw"]
    assert sorted(p.stem for p in PRESETS.glob("*.json")) == names
    for name in names:
        preset = load(name)
        assert validate(preset) == {"ok": True}
        assert preset["builtIn"] is True and preset["id"] == name and preset["version"] == "1.0.0"


def test_raw_stems_is_four_pass_through_outputs_without_linking() -> None:
    raw = load("raw")
    assert raw["separation"] == {"model": "htdemucs", "needs": STEMS}
    assert [(o["stem"], o["role"], o["chain"]) for o in raw["outputs"]] == [
        (s, "main", []) for s in STEMS
    ]
    assert raw["stemLink"]["enabled"] is False and "derive" not in raw


def add_separation(project: Path, model: str, stems: list[str]) -> None:
    d = project / "stems" / f"{model}-6s6s6s6s"
    d.mkdir(parents=True)
    for name in stems:
        sf.write(d / f"{name}.wav", make_signal(1.0, seed=7) * 0.5, SR, subtype="FLOAT")
    record = {"key": f"abc|{model}|4.1.0|f", "model": model, "stems": stems, "durationSec": 3}
    (d / "separation.json").write_text(json.dumps(record))


MODELS = ["htdemucs", "htdemucs_ft"]


def plan_for(project: Path, preset: str, quality: str = "standard") -> dict[str, Any]:
    return rpc(
        "prep.plan",
        projectDir=str(project),
        preset=load(preset),
        params={},
        quality=quality,
        models=MODELS,
    )


def test_raw_with_only_a_six_stem_separation_runs_four_stem_demucs(tmp_path: Path) -> None:
    (tmp_path / "source").mkdir()
    (tmp_path / "source/source.json").write_text(json.dumps({"sha256": "abc", "durationSec": 3}))
    add_separation(tmp_path, "htdemucs_6s", [*STEMS, "guitar", "piano"])
    assert plan_for(tmp_path, "raw")["separation"]["action"] == "run"


def test_drum_replacement_prep_matches_the_spec_defaults() -> None:
    p = load("drum-replace-prep")
    assert p["separation"] == {"model": "htdemucs", "needs": ["drums"]}
    assert p["derive"] == [{"name": "no_drums", "method": "minus"}]
    ops = [s["op"] for s in p["outputs"][0]["chain"]]
    assert ops == ["highpass", "peq", "monoBass", "saturate"]
    assert (p["outputs"][1]["stem"], p["outputs"][1]["role"]) == ("drums", "guide")
    assert p["stemLink"] == {"enabled": True, "maxPeakDbfs": -0.3}
    assert {k: v["default"] for k, v in p["params"].items()} == {
        "method": "minus", "kickRoom": -2.0, "monoBelow": 120, "warmth": 20,
    }  # fmt: skip


def test_drum_replacement_prep_end_to_end(project: Path) -> None:
    preset = load("drum-replace-prep")
    plan = rpc(
        "prep.plan",
        projectDir=str(project),
        preset=preset,
        params={},
        quality="standard",
        models=MODELS,
    )
    assert plan["separation"]["action"] == "reuse"
    assert [o["cached"] for o in plan["outputs"]] == [False, False]
    stems_dir = Path(plan["separation"]["stemsDir"])

    derived = rpc(
        "prep.derive",
        stemsDir=str(stems_dir),
        conformedWav=str(project / "source/source.44k1.wav"),
        derive=[{k: d[k] for k in ("name", "method")} for d in plan["derive"]],
    )["files"]
    residual = (
        read64(stems_dir / "drums.wav")
        + read64(derived[0])
        - read64(project / "source/source.44k1.wav")
    )
    assert 20 * math.log10(np.abs(residual).max()) <= -100

    result = rpc(
        "prep.apply",
        preset=preset,
        params={},
        stemsDir=str(stems_dir),
        outDir=str(stems_dir / "prep"),
    )
    assert sorted(Path(f).name for f in result["files"]) == ["drums.guide.wav", "no_drums.wav"]
    assert result["presetHash"] == plan["presetHash"]
    assert set(result["compiled"]) == {"no_drums", "drums.guide"}
    for f in result["files"]:
        src = derived[0] if Path(f).name == "no_drums.wav" else stems_dir / "drums.wav"
        assert sf.info(f).frames == sf.info(src).frames
    assert sf.info(project / "source/source.44k1.wav").frames == sf.info(derived[0]).frames

    again = rpc(
        "prep.plan",
        projectDir=str(project),
        preset=preset,
        params={},
        quality="standard",
        models=MODELS,
    )
    assert [o["cached"] for o in again["outputs"]] == [True, True]


def test_the_add_knob_derives_from_the_other_stems(project: Path) -> None:
    preset = load("drum-replace-prep")
    plan = rpc(
        "prep.plan", projectDir=str(project), preset=preset, params={"method": "add"},
        quality="standard", models=MODELS,
    )  # fmt: skip
    assert plan["derive"] == [{"name": "no_drums", "method": "add", "cached": False}]
    assert plan["separation"]["action"] == "reuse"  # a knob never re-runs Demucs


def test_changing_the_ffmpeg_version_invalidates_cached_outputs(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    preset = load("raw")
    stems_dir = project / "stems/htdemucs-0badf00d"
    rpc(
        "prep.apply",
        preset=preset,
        params={},
        stemsDir=str(stems_dir),
        outDir=str(stems_dir / "prep"),
    )
    args = {
        "projectDir": str(project),
        "preset": preset,
        "params": {},
        "quality": "standard",
        "models": MODELS,
    }
    assert all(o["cached"] for o in rpc("prep.plan", **args)["outputs"])
    monkeypatch.setattr(prep_run, "ffmpeg_version", lambda: "9.0.3-newer")
    assert not any(o["cached"] for o in rpc("prep.plan", **args)["outputs"])


def test_raw_stems_come_out_bit_identical(project: Path) -> None:
    stems_dir = project / "stems/htdemucs-0badf00d"
    result = rpc(
        "prep.apply",
        preset=load("raw"),
        params={},
        stemsDir=str(stems_dir),
        outDir=str(stems_dir / "prep"),
    )
    assert result["linkedGainDb"] == 0.0
    for f in result["files"]:
        assert np.array_equal(read64(f), read64(stems_dir / Path(f).name))


def test_missing_params_are_invalid_params_not_a_crash() -> None:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": "prep.plan", "params": {}})
    assert response is not None and response["error"]["code"] == -32602


def test_the_engine_still_starts_without_numpy_pydantic_or_scipy() -> None:
    code = (
        "import sys, dubwren_engine.handlers as h;"
        "h.handle({'jsonrpc':'2.0','id':1,'method':'engine.hello'});"
        "bad = [m for m in ('numpy','scipy','pydantic','soundfile') if m in sys.modules];"
        "sys.exit(1 if bad else 0)"
    )
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0


def test_list_presets_returns_the_built_ins_raw_first() -> None:
    presets = rpc("prep.listPresets")
    ids = ["raw", "drum-replace-prep", "lofi-tape-prep"]
    assert [p["id"] for p in presets] == ids
    assert presets == [load(i) for i in ids]
    assert all(validate(p)["ok"] for p in presets)
