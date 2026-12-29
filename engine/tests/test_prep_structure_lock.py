"""`prep.validate` with a `parent`: the I6 structure lock for custom Prep Presets (SPEC §4.8.4)."""

import copy
from typing import Any

from prep_fixtures import paths, valid_preset, validate


def custom_of(parent: dict[str, Any]) -> dict[str, Any]:
    child = copy.deepcopy(parent)
    child["id"] = "my-drum-replace"
    child["builtIn"] = False
    child["basedOn"] = {"id": parent["id"], "version": parent["version"]}
    return child


def test_custom_preset_with_changed_values_and_enabled_flags_passes_the_lock() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["outputs"][0]["chain"][0]["freqHz"] = 45
    child["outputs"][0]["chain"][1]["enabled"] = True
    child["outputs"][0]["chain"][4]["db"] = -6
    child["stemLink"]["maxPeakDbfs"] = -1

    assert validate(child, parent) == {"ok": True}


def test_structure_is_not_checked_without_a_parent() -> None:
    child = custom_of(valid_preset())
    child["outputs"][0]["chain"] = []

    assert validate(child) == {"ok": True}


def test_changed_op_type_is_rejected_at_that_step() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["outputs"][0]["chain"][4] = {"op": "width", "pct": 100}

    assert paths(validate(child, parent)) == ["/outputs/0/chain/4/op"]


def test_reordered_steps_are_rejected() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    chain = child["outputs"][0]["chain"]
    chain[0], chain[1] = chain[1], chain[0]

    assert paths(validate(child, parent)) == [
        "/outputs/0/chain/0/op",
        "/outputs/0/chain/1/op",
    ]


def test_added_and_removed_steps_are_rejected_at_the_chain() -> None:
    parent = valid_preset()
    added = custom_of(parent)
    added["outputs"][0]["chain"].append({"op": "gain", "db": 0})
    removed = custom_of(parent)
    removed["outputs"][0]["chain"].pop()

    assert paths(validate(added, parent)) == ["/outputs/0/chain"]
    assert paths(validate(removed, parent)) == ["/outputs/0/chain"]


def test_changed_output_stem_or_role_is_rejected() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["outputs"][1]["stem"] = "bass"
    child["outputs"][0]["role"] = "guide"

    assert sorted(paths(validate(child, parent))) == ["/outputs/0/role", "/outputs/1/stem"]


def test_added_or_removed_output_is_rejected() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["outputs"].pop()

    assert paths(validate(child, parent)) == ["/outputs"]


def test_changed_derive_names_are_rejected() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["derive"] = [{"name": "no_bass", "method": "minus"}]
    dropped = custom_of(parent)
    del dropped["derive"]

    assert paths(validate(child, parent)) == ["/derive"]
    assert paths(validate(dropped, parent)) == ["/derive"]


def test_changed_separation_is_rejected() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["separation"]["needs"] = ["drums", "bass"]

    assert paths(validate(child, parent)) == ["/separation"]


def test_a_value_error_and_a_structure_error_are_both_reported() -> None:
    parent = valid_preset()
    child = custom_of(parent)
    child["outputs"][0]["chain"][4]["db"] = 99
    child["outputs"][0]["chain"][5] = {"op": "gain", "db": 0}

    assert sorted(paths(validate(child, parent))) == [
        "/outputs/0/chain/4/db",
        "/outputs/0/chain/5/op",
    ]


def test_invalid_parent_is_reported_under_parent() -> None:
    parent = valid_preset()
    parent["outputs"][0]["chain"][4]["db"] = 99
    child = custom_of(valid_preset())

    assert paths(validate(child, parent)) == ["/parent/outputs/0/chain/4/db"]
