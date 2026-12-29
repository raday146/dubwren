"""`prep.plan` (SPEC §4.8.5): a pure function of project state, preset, params and quality."""

import json
from pathlib import Path
from typing import Any

import pytest
from prep_fixtures import valid_preset

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_params import resolve_preset
from dubwren_engine.prep_plan import folder_name, plan
from dubwren_engine.prep_preset import preset_hash

FF = "9.0.2"
MODELS = ["htdemucs", "htdemucs_ft"]
STEMS_4 = ["drums", "bass", "vocals", "other"]
STEMS_6 = [*STEMS_4, "guitar", "piano"]


def add_separation(project: Path, model: str) -> Path:
    stems = STEMS_6 if model == "htdemucs_6s" else STEMS_4
    d = project / "stems" / f"{model}-0badf00d"
    d.mkdir(parents=True)
    for s in stems:
        (d / f"{s}.wav").touch()
    record = {"key": f"abc|{model}|4.1.0|flags", "model": model, "stems": stems}
    (d / "separation.json").write_text(json.dumps({**record, "durationSec": 240.0}))
    return d


@pytest.fixture
def project(tmp_path: Path) -> Path:
    (tmp_path / "source").mkdir()
    (tmp_path / "source/source.json").write_text(json.dumps({"sha256": "abc", "durationSec": 240}))
    return tmp_path


def preset_for(model: str = "htdemucs", needs: list[str] | None = None) -> dict[str, Any]:
    p = valid_preset()
    p["separation"] = {"model": model, "needs": needs or ["drums"]}
    return p


def run(project: Path, preset: dict[str, Any], quality: str = "standard", **kw: Any) -> Any:
    return plan(
        project,
        preset,
        kw.pop("params", {}),
        quality,
        kw.pop("ffmpeg_version", FF),
        kw.pop("models", MODELS),
        **kw,
    )


def test_no_separation_means_run_with_the_presets_model(project: Path) -> None:
    sep = run(project, preset_for())["separation"]
    assert sep == {"action": "run", "model": "htdemucs", "stemCount": 4, "stemsKey": None}


def test_a_four_stem_preset_with_guitar_needs_is_rejected(project: Path) -> None:
    with pytest.raises(RpcError) as err:
        run(project, preset_for("htdemucs", ["drums", "guitar"]))
    assert err.value.error_code == "E_PREP_BAD_PRESET"


@pytest.mark.parametrize("have", ["htdemucs", "htdemucs_ft"])
def test_standard_request_reuses_htdemucs_or_ft_stems(project: Path, have: str) -> None:
    d = add_separation(project, have)
    sep = run(project, preset_for())["separation"]
    assert sep["action"] == "reuse" and sep["model"] == have
    assert sep["stemsKey"] == f"abc|{have}|4.1.0|flags" and sep["stemsDir"] == str(d)


def test_high_request_never_reuses_htdemucs(project: Path) -> None:
    add_separation(project, "htdemucs")
    sep = run(project, preset_for(), "high")["separation"]
    assert sep["action"] == "run" and sep["model"] == "htdemucs_ft"


def test_high_request_reuses_ft_stems(project: Path) -> None:
    add_separation(project, "htdemucs")
    add_separation(project, "htdemucs_ft")
    sep = run(project, preset_for(), "high")["separation"]
    assert (sep["action"], sep["model"]) == ("reuse", "htdemucs_ft")


def test_four_stem_request_never_reuses_a_six_stem_separation(project: Path) -> None:
    add_separation(project, "htdemucs_6s")
    assert run(project, preset_for())["separation"]["action"] == "run"


def test_an_incomplete_or_foreign_separation_is_not_reused(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    (d / "drums.wav").unlink()
    assert run(project, preset_for())["separation"]["action"] == "run"
    (d / "drums.wav").touch()
    (project / "source/source.json").write_text(json.dumps({"sha256": "other", "durationSec": 1}))
    assert run(project, preset_for())["separation"]["action"] == "run"


def test_derive_and_output_cache_state(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    p = run(project, preset_for())
    assert p["derive"] == [{"name": "no_drums", "method": "minus", "cached": False}]
    assert p["outputs"] == [
        {"stem": "no_drums", "role": "main", "cached": False},
        {"stem": "drums", "role": "guide", "cached": False},
    ]
    (d / "derived").mkdir()
    (d / "derived/no_drums.minus.wav").touch()
    assert run(project, preset_for())["derive"][0]["cached"] is True
    # the `add` file is a different one, so the minus file does not satisfy it
    add = preset_for()
    add["derive"][0]["method"] = "add"
    assert run(project, add)["derive"][0]["cached"] is False


def test_a_run_separation_has_nothing_cached(project: Path) -> None:
    p = run(project, preset_for())
    assert not p["derive"][0]["cached"] and not any(o["cached"] for o in p["outputs"])


def fake_prepped(stems_dir: Path, preset: dict[str, Any], ff: str, compiler: str) -> Path:
    resolved = resolve_preset(preset, {})
    h = preset_hash(resolved, compiler, ff)
    out = stems_dir / "prep" / folder_name(resolved, h)
    out.mkdir(parents=True)
    names = ["no_drums.wav", "drums.guide.wav"]
    for n in names:
        (out / n).touch()
    meta = {"presetHash": h, "compilerVersion": compiler, "ffmpegVersion": ff, "files": names}
    (out / "prep.json").write_text(json.dumps(meta))
    return out


def cached(plan_result: dict[str, Any]) -> list[bool]:
    return [o["cached"] for o in plan_result["outputs"]]


def test_complete_prepped_outputs_are_cached(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    fake_prepped(d, preset_for(), FF, "1")
    p = run(project, preset_for(), compiler_version="1")
    assert cached(p) == [True, True]
    assert p["presetHash"] == preset_hash(resolve_preset(preset_for(), {}), "1", FF)


def test_changing_the_ffmpeg_or_compiler_version_invalidates_the_cache(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    fake_prepped(d, preset_for(), FF, "1")
    assert cached(run(project, preset_for(), ffmpeg_version="9.0.3", compiler_version="1")) == [
        False,
        False,
    ]
    assert cached(run(project, preset_for(), compiler_version="2")) == [False, False]


def test_a_folder_without_a_valid_prep_json_or_a_file_is_not_cached(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    out = fake_prepped(d, preset_for(), FF, "1")
    (out / "drums.guide.wav").unlink()
    assert cached(run(project, preset_for(), compiler_version="1")) == [False, False]
    (out / "drums.guide.wav").touch()
    (out / "prep.json").write_text("{not json")
    assert cached(run(project, preset_for(), compiler_version="1")) == [False, False]


def test_a_knob_changes_the_hash_but_never_the_separation_action(project: Path) -> None:
    add_separation(project, "htdemucs")
    a = run(project, preset_for())
    b = run(project, preset_for(), params={"warmth": 5})
    assert a["presetHash"] != b["presetHash"]
    assert a["separation"] == b["separation"] and b["separation"]["action"] == "reuse"


def test_plan_writes_nothing(project: Path) -> None:
    add_separation(project, "htdemucs")
    before = sorted(str(p) for p in project.rglob("*"))
    run(project, preset_for())
    assert sorted(str(p) for p in project.rglob("*")) == before


def test_estimated_seconds_vanish_when_everything_is_cached(project: Path) -> None:
    d = add_separation(project, "htdemucs")
    assert run(project, preset_for())["estimatedSec"] > 0
    fake_prepped(d, preset_for(), FF, "1")
    assert run(project, preset_for(), compiler_version="1")["estimatedSec"] == 0


def add_flagged(project: Path, folder: str, overlap: float, shifts: int) -> Path:
    d = project / "stems" / folder
    d.mkdir(parents=True)
    for s in STEMS_4:
        (d / f"{s}.wav").touch()
    flags = f"float32 clip-mode=none overlap={overlap} shifts={shifts} segment=default"
    record = {"key": f"abc|htdemucs|4.1.0|{flags}", "model": "htdemucs", "flags": flags}
    (d / "separation.json").write_text(json.dumps({**record, "stems": STEMS_4}))
    return d


def in_use(project: Path, stems_dir: Path) -> None:
    raw = f"stems/{stems_dir.name}/drums.wav"
    state = {"outputs": [{"stem": "drums", "role": "main", "raw": raw}]}
    (project / "prep-state.json").write_text(json.dumps(state))


def in_document(project: Path, stems_dir: Path) -> None:
    track = {"kind": "stem", "file": f"stems/{stems_dir.name}/drums.wav"}
    (project / "project.json").write_text(json.dumps({"schemaVersion": 3, "tracks": [track]}))


def test_speed_controls_that_differ_from_the_stems_separate_again(project: Path) -> None:
    add_flagged(project, "htdemucs-aaaa", 0.25, 0)
    for advanced in ({"overlap": 0.5}, {"shifts": 2}):
        sep = run(project, preset_for(), advanced=advanced)["separation"]
        assert sep["action"] == "run"
        assert sep["current"] == {"overlap": 0.25, "shifts": 0}


def test_speed_controls_that_match_the_stems_reuse_them(project: Path) -> None:
    add_flagged(project, "htdemucs-aaaa", 0.15, 0)
    for advanced in (None, {}, {"overlap": 0.15000000000000002, "shifts": 0, "segment": 7}):
        assert run(project, preset_for(), advanced=advanced)["separation"]["action"] == "reuse"


def test_the_stems_the_document_uses_are_the_current_ones(project: Path) -> None:
    add_flagged(project, "htdemucs-aaaa", 0.25, 0)
    newer = add_flagged(project, "htdemucs-bbbb", 0.5, 2)
    in_document(project, newer)
    sep = run(project, preset_for())["separation"]
    assert sep["stemsDir"] == str(newer)
    assert sep["current"] == {"overlap": 0.5, "shifts": 2}
    # Asking for the first one's values goes back to it, without separating.
    back = run(project, preset_for(), advanced={"overlap": 0.25, "shifts": 0})["separation"]
    assert (back["action"], back["stemsDir"]) == ("reuse", str(project / "stems/htdemucs-aaaa"))
    assert back["current"] == {"overlap": 0.5, "shifts": 2}


def test_the_stems_the_project_uses_are_the_current_ones(project: Path) -> None:
    add_flagged(project, "htdemucs-aaaa", 0.25, 0)
    newer = add_flagged(project, "htdemucs-bbbb", 0.5, 2)
    in_use(project, newer)
    sep = run(project, preset_for())["separation"]
    assert sep["stemsDir"] == str(newer)
    assert sep["current"] == {"overlap": 0.5, "shifts": 2}
    # Asking for the first one's values goes back to it, without separating.
    back = run(project, preset_for(), advanced={"overlap": 0.25, "shifts": 0})["separation"]
    assert (back["action"], back["stemsDir"]) == ("reuse", str(project / "stems/htdemucs-aaaa"))
    assert back["current"] == {"overlap": 0.5, "shifts": 2}
