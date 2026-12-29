"""The Master Presets (SPEC §4.7.2): one data file, and what a project's `master` means."""

from pathlib import Path

import pytest
from mix_project import call, document

import dubwren_engine
from dubwren_engine.master_presets import MASTER_PRESETS, effective

SHARED = Path(__file__).parents[2] / "contracts/master-presets.json"


def test_the_engines_copy_is_the_shared_file() -> None:
    packaged = Path(dubwren_engine.__file__).parent / "master_presets.json"
    assert packaged.read_bytes() == SHARED.read_bytes()


def test_a_song_that_was_never_mastered_is_the_newest_warm_at_minus_14() -> None:
    chain = effective(None)
    assert (chain["presetId"], chain["loudnessTarget"]) == ("warm", -14)
    assert chain["presetVersion"] == MASTER_PRESETS["warm"][-1]["version"]
    assert chain["saturation"] == MASTER_PRESETS["warm"][-1]["settings"]["saturation"]


def test_a_song_with_its_own_settings_keeps_them_whatever_the_sounds_become() -> None:
    mine = {**effective(None), "presetVersion": "0.9.0", "inputTrimDb": 2}
    assert effective(mine) == mine


@pytest.mark.parametrize("preset_id", ["safe", "warm", "vintage"])
def test_every_released_version_is_a_valid_master(preset_id: str) -> None:
    versions = [p["version"] for p in MASTER_PRESETS[preset_id]]
    assert versions and len(set(versions)) == len(versions)
    for released in MASTER_PRESETS[preset_id]:
        chain = {
            **released["settings"],
            "presetId": preset_id,
            "presetVersion": released["version"],
            "loudnessTarget": None,
        }
        reply = call("project.validate", doc={**document([]), "master": chain})
        assert reply["result"]["ok"], reply


def test_the_table_of_the_spec() -> None:
    safe, warm, vintage = (MASTER_PRESETS[i][0]["settings"] for i in ("safe", "warm", "vintage"))
    sat = [p["saturation"] for p in (safe, warm, vintage)]
    assert [(s["type"], s["driveDb"], s["mixPct"]) for s in sat] == [
        ("tape", 1.5, 20),
        ("tube", 3, 35),
        ("tape", 5, 50),
    ]
    assert vintage["saturation"]["toneDb"] == -1.5
    assert not safe["wowFlutter"]["enabled"] and not safe["gainDrift"]["enabled"]
    assert (warm["wowFlutter"]["wowCents"], vintage["wowFlutter"]["wowCents"]) == (2, 5)
    assert [p["limiter"]["releaseMs"] for p in (safe, warm, vintage)] == [100, 100, 150]
    assert not any(p["stereo"]["consoleTolerance"]["enabled"] for p in (safe, warm, vintage))


def test_the_retuned_sounds_are_what_was_approved_by_ear() -> None:
    new = {i: MASTER_PRESETS[i][-1]["settings"] for i in ("safe", "warm", "vintage")}
    sat = {i: (s["saturation"]["driveDb"], s["saturation"]["mixPct"]) for i, s in new.items()}
    assert sat == {"safe": (1, 15), "warm": (2, 50), "vintage": (3, 50)}
    assert [tuple(s["shelves"].values()) for s in new.values()] == [
        (0, 200, 0, 5000),
        (2, 200, -4, 5000),
        (1, 200, -9, 3500),
    ]
    assert [s["stereo"]["widthPct"] for s in new.values()] == [100, 112, 75]
    assert [s["stereo"]["asymDb"] for s in new.values()] == [0, 0, 0]
    wow = new["vintage"]["wowFlutter"]
    assert (wow["wowCents"], wow["wowHz"], wow["flutterCents"], wow["drift"]) == (8, 0.6, 0, 0)
    assert new["vintage"]["gainDrift"] == {"enabled": True, "depthDb": 0.6, "periodSec": 6}
    assert not any(new[i]["wowFlutter"]["enabled"] for i in ("safe", "warm"))
    assert not any(new[i]["gainDrift"]["enabled"] for i in ("safe", "warm"))
