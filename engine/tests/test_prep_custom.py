"""Custom Prep Presets (SPEC §4.8.12): save, reload, overwrite, rename, delete, load-time checks.

Everything goes through the JSON-RPC methods the core calls. The presets folder is a temp dir
(`DUBWREN_PRESETS_DIR`); the real app data folder is never touched.
"""

import copy
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from dubwren_engine.handlers import handle
from dubwren_engine.prep_builtins import built_in_presets
from dubwren_engine.prep_params import resolve_preset
from dubwren_engine.prep_plan import folder_name
from dubwren_engine.prep_preset import preset_hash

PARENT = "drum-replace-prep"
BUILT_INS = [p["id"] for p in built_in_presets()]  # however many ship
HP_FREQ = "/outputs/0/chain/0/freqHz"
KICK_ROOM_FIELD = "/outputs/0/chain/1/gainDb"


@pytest.fixture
def presets_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    d = tmp_path / "presets"
    monkeypatch.setenv("DUBWREN_PRESETS_DIR", str(d))
    return d


def call(method: str, **params: Any) -> dict[str, Any]:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    assert response is not None
    return response


def rpc(method: str, **params: Any) -> Any:
    response = call(method, **params)
    assert "result" in response, response
    return response["result"]


def save(name: str = "My Prep", values: dict[str, Any] | None = None, **extra: Any) -> Any:
    values = values if values is not None else {"params": {}, "steps": {}}
    return rpc("prep.saveCustom", basePresetId=PARENT, name=name, values=values, **extra)


def listed(preset_id: str) -> dict[str, Any]:
    return next(p for p in rpc("prep.listPresets") if p["id"] == preset_id)


def test_saving_writes_a_full_pretty_snapshot_that_lists_beside_the_built_ins(
    presets_dir: Path,
) -> None:
    saved = save("My Prep", {"params": {"kickRoom": -4}, "steps": {HP_FREQ: 40}})

    assert saved["id"] == "custom-my-prep" and saved["version"] == "1.0.0"
    assert saved["builtIn"] is False and saved["name"] == "My Prep"
    assert saved["basedOn"] == {"id": PARENT, "version": "1.0.0"}
    assert saved["outputs"][0]["chain"][0]["freqHz"] == 40
    assert saved["outputs"][0]["chain"][1]["gainDb"] == -4
    assert saved["params"]["kickRoom"]["default"] == -4  # the current values become the defaults

    file = presets_dir / "custom-my-prep.json"
    text = file.read_text()
    assert json.loads(text) == saved
    assert text.startswith("{\n  ") and text.endswith("\n")  # pretty-printed
    assert [p.name for p in presets_dir.iterdir()] == ["custom-my-prep.json"]  # no temp left over

    ids = [p["id"] for p in rpc("prep.listPresets")]
    assert ids == [*BUILT_INS, "custom-my-prep"]


def test_a_saved_preset_reloads_after_restart_with_identical_values_and_hash(
    presets_dir: Path,
) -> None:
    saved = save("Warm", {"params": {"kickRoom": -3.5, "warmth": 35}, "steps": {HP_FREQ: 45}})
    hash_before = preset_hash(resolve_preset(saved, {}), "1", "8.0.1")

    code = "import json, sys; from dubwren_engine.handlers import handle;" + (
        "r = handle({'jsonrpc':'2.0','id':1,'method':'prep.listPresets'});"
        "print(json.dumps(r['result']))"
    )
    out = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=True,
        env={**os.environ, "DUBWREN_PRESETS_DIR": str(presets_dir)},
    ).stdout
    reloaded = next(p for p in json.loads(out) if p["id"] == "custom-warm")

    assert reloaded == saved
    assert preset_hash(resolve_preset(reloaded, {}), "1", "8.0.1") == hash_before


def test_a_step_on_a_knob_field_moves_the_knob_default_so_values_stay_identical(
    presets_dir: Path,
) -> None:
    saved = save("Direct", {"params": {}, "steps": {KICK_ROOM_FIELD: -5.5}})
    assert saved["params"]["kickRoom"]["default"] == -5.5
    assert resolve_preset(saved, {}) == saved


def test_a_knob_that_cannot_hold_a_step_value_is_dropped_not_left_to_overwrite_it(
    presets_dir: Path,
) -> None:
    # kickRoom allows -6..0; the step range allows +6, so the knob cannot represent +2.
    saved = save("Loud", {"params": {}, "steps": {KICK_ROOM_FIELD: 2}})
    assert "kickRoom" not in saved["params"]
    assert saved["outputs"][0]["chain"][1]["gainDb"] == 2
    assert resolve_preset(saved, {}) == saved


def test_saving_over_a_name_needs_confirmation_then_bumps_the_patch_version(
    presets_dir: Path,
) -> None:
    first = save("My Prep")
    refused = call(
        "prep.saveCustom", basePresetId=PARENT, name="My Prep", values={"params": {}, "steps": {}}
    )
    assert refused["error"]["data"]["code"] == "E_PREP_EXISTS"

    second = save("My Prep", {"params": {}, "steps": {HP_FREQ: 50}}, overwrite=True)
    assert second["id"] == first["id"] and second["version"] == "1.0.1"
    assert [p["id"] for p in rpc("prep.listPresets")].count("custom-my-prep") == 1
    h = [preset_hash(resolve_preset(p, {}), "1", "8.0.1") for p in (first, second)]
    assert h[0] != h[1]
    assert folder_name(second, h[1]) != folder_name(first, h[0])  # a new cache folder
    assert save("My Prep", overwrite=True)["version"] == "1.0.2"


def test_a_different_name_with_the_same_slug_gets_a_numeric_suffix(presets_dir: Path) -> None:
    assert save("Warm!")["id"] == "custom-warm"
    assert save("warm?")["id"] == "custom-warm-2"


def test_saving_from_a_custom_preset_keeps_the_built_in_as_the_parent(presets_dir: Path) -> None:
    save("One", {"params": {}, "steps": {HP_FREQ: 40}})
    two = rpc(
        "prep.saveCustom",
        basePresetId="custom-one",
        name="Two",
        values={"params": {}, "steps": {}},
    )
    assert two["basedOn"] == {"id": PARENT, "version": "1.0.0"}
    assert two["outputs"][0]["chain"][0]["freqHz"] == 40


@pytest.mark.parametrize(
    ("values", "path"),
    [
        ({"params": {}, "steps": {HP_FREQ: 5000}}, HP_FREQ),  # out of the schema range
        ({"params": {}, "steps": {"/outputs/0/chain/0/slope": 18}}, "slope"),  # not 12 or 24
        ({"params": {}, "steps": {"/outputs/0/chain/9/freqHz": 40}}, "/outputs/0/chain/9"),
        ({"params": {}, "steps": {"/separation/model": "htdemucs_6s"}}, "/separation/model"),
        ({"params": {}, "steps": {"/outputs/0/chain/0/op": "lowpass"}}, "/outputs/0/chain/0/op"),
        ({"params": {}, "steps": {"/outputs/0/chain/0/bogus": 1}}, "bogus"),
        ({"params": {"nope": 1}, "steps": {}}, "nope"),
    ],
)
def test_bad_values_are_rejected_with_the_path_and_write_nothing(
    presets_dir: Path, values: dict[str, Any], path: str
) -> None:
    response = call("prep.saveCustom", basePresetId=PARENT, name="X", values=values)
    assert path in response["error"]["message"]
    assert not presets_dir.exists() or list(presets_dir.iterdir()) == []


def test_an_empty_name_is_rejected(presets_dir: Path) -> None:
    response = call(
        "prep.saveCustom", basePresetId=PARENT, name="  !! ", values={"params": {}, "steps": {}}
    )
    assert "name" in response["error"]["message"].lower()


def _edit(presets_dir: Path, preset_id: str, change: Any) -> None:
    file = presets_dir / f"{preset_id}.json"
    doc = json.loads(file.read_text())
    change(doc)
    file.write_text(json.dumps(doc, indent=2))


def _add_step(doc: dict[str, Any]) -> None:
    doc["outputs"][0]["chain"].append({"op": "gain", "db": -1})


def _remove_step(doc: dict[str, Any]) -> None:
    doc["outputs"][0]["chain"].pop()


def _reorder(doc: dict[str, Any]) -> None:
    chain = doc["outputs"][0]["chain"]
    chain[0], chain[1] = chain[1], chain[0]


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (_add_step, "cannot be added or removed"),
        (_remove_step, "cannot be added or removed"),
        (_reorder, "order is locked"),
    ],
)
def test_a_hand_edited_file_that_changes_the_steps_is_rejected_with_the_i6_reason(
    presets_dir: Path, change: Any, reason: str
) -> None:
    save("Edited")
    save("Fine")
    _edit(presets_dir, "custom-edited", change)

    ids = [p["id"] for p in rpc("prep.listPresets")]
    assert "custom-edited" not in ids and "custom-fine" in ids
    [failure] = rpc("prep.customFailures")
    assert failure["file"] == "custom-edited.json"
    assert failure["path"] == str(presets_dir / "custom-edited.json")
    assert reason in failure["reason"] and "/outputs/0/chain" in failure["reason"]


@pytest.mark.parametrize(
    "change",
    [
        lambda d: d["outputs"][0].update(stem="no_bass"),
        lambda d: d["separation"].update(model="htdemucs_6s"),
        lambda d: d["derive"].pop(),
        lambda d: d["outputs"][0]["chain"][0].update(freqHz=99999),
        lambda d: d.update(id="custom-other"),
        lambda d: d.update(builtIn=True),
        lambda d: d.pop("basedOn"),
        lambda d: d["basedOn"].update(id="no-such-preset"),
        lambda d: d["params"]["kickRoom"]["targets"][0].update(pointer="/outputs/9/nope"),
    ],
)
def test_other_hand_edits_are_rejected_too(presets_dir: Path, change: Any) -> None:
    save("Edited")
    _edit(presets_dir, "custom-edited", change)
    assert "custom-edited" not in [p["id"] for p in rpc("prep.listPresets")]
    assert len(rpc("prep.customFailures")) == 1


def test_unparseable_and_foreign_files_are_listed_or_ignored_not_crashes(
    presets_dir: Path,
) -> None:
    save("Fine")
    (presets_dir / "broken.json").write_text("{ not json")
    (presets_dir / "notes.txt").write_text("hi")
    (presets_dir / ".custom-tmp.json.partial").write_text("x")
    [failure] = rpc("prep.customFailures")
    assert failure["file"] == "broken.json" and failure["reason"]
    assert "custom-fine" in [p["id"] for p in rpc("prep.listPresets")]


def test_saving_re_validates_every_file_and_a_bad_one_does_not_block_it(
    presets_dir: Path,
) -> None:
    save("Edited")
    _edit(presets_dir, "custom-edited", _add_step)
    save("Fresh")  # still works; the bad file stays listed as a failure
    assert [f["file"] for f in rpc("prep.customFailures")] == ["custom-edited.json"]


def test_rename_changes_only_the_display_name(presets_dir: Path) -> None:
    before = save("Old")
    rpc("prep.renameCustom", id="custom-old", name="New name")
    after = listed("custom-old")
    assert after == {**before, "name": "New name"}
    assert json.loads((presets_dir / "custom-old.json").read_text()) == after


def test_rename_refuses_a_name_another_custom_preset_has_but_allows_a_recase(
    presets_dir: Path,
) -> None:
    save("Alpha")
    save("Beta")
    clash = call("prep.renameCustom", id="custom-beta", name="ALPHA")
    assert clash["error"]["data"]["code"] == "E_PREP_EXISTS"
    assert listed("custom-beta")["name"] == "Beta"
    rpc("prep.renameCustom", id="custom-beta", name="BETA")  # its own name, other case
    assert listed("custom-beta")["name"] == "BETA"


def test_delete_removes_only_the_preset_file_never_prepped_files(
    presets_dir: Path, tmp_path: Path
) -> None:
    prepped = tmp_path / "project/stems/htdemucs-1/prep/custom-gone@1.0.0-abcd1234/no_drums.wav"
    prepped.parent.mkdir(parents=True)
    prepped.write_bytes(b"audio")
    save("Gone")
    save("Stays")
    rpc("prep.deleteCustom", id="custom-gone")
    assert [p["id"] for p in rpc("prep.listPresets")] == [*BUILT_INS, "custom-stays"]
    assert prepped.read_bytes() == b"audio"


@pytest.mark.parametrize("method", ["prep.renameCustom", "prep.deleteCustom"])
@pytest.mark.parametrize("bad_id", [PARENT, "raw", "../escape", "custom-missing"])
def test_rename_and_delete_only_touch_existing_custom_presets(
    presets_dir: Path, method: str, bad_id: str
) -> None:
    save("Keep")
    response = call(method, id=bad_id, name="x")
    assert "error" in response
    assert [p.name for p in presets_dir.iterdir()] == ["custom-keep.json"]


def test_a_failed_file_can_be_deleted_by_its_id_so_the_user_can_clean_up(
    presets_dir: Path,
) -> None:
    save("Edited")
    _edit(presets_dir, "custom-edited", _add_step)
    rpc("prep.deleteCustom", id="custom-edited")
    assert rpc("prep.customFailures") == []


def test_without_a_presets_folder_only_built_ins_are_listed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DUBWREN_PRESETS_DIR", raising=False)
    assert [p["id"] for p in rpc("prep.listPresets")] == BUILT_INS
    assert rpc("prep.customFailures") == []
    refused = call(
        "prep.saveCustom", basePresetId=PARENT, name="x", values={"params": {}, "steps": {}}
    )
    assert "error" in refused


def test_the_parent_preset_is_never_mutated(presets_dir: Path) -> None:
    before = copy.deepcopy(listed(PARENT))
    save("Mutate", {"params": {"kickRoom": -1}, "steps": {HP_FREQ: 60}})
    assert listed(PARENT) == before
