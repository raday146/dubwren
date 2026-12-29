"""`project.validate` (SPEC §4.5): schema, the rules the schema cannot say, and migrations."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from dubwren_engine.handlers import handle

PRESETS = Path(__file__).parents[2] / "contracts/master-presets.json"


def track(track_id: str = "drums", **over: Any) -> dict[str, Any]:
    return {
        "id": track_id,
        "kind": "stem",
        "name": "drums",
        "file": "stems/htdemucs-ab/drums.wav",
        "variant": "prepped",
        "preppedFile": "stems/htdemucs-ab/prep/p@1.0.0-12345678/drums.wav",
        "color": "stem.drums",
        "trimDb": 0,
        "faderDb": None,
        "pan": -0.25,
        "hpf": {"enabled": False, "freqHz": 20},
        "lpf": {"enabled": True, "freqHz": 6000},
        "mute": True,
        "solo": False,
        "offsetSec": 0,
        "loop": {"enabled": False},
        **over,
    }


def document(**over: Any) -> dict[str, Any]:
    return {
        "schemaVersion": 7,
        "id": "night-drive-a1b2c3",
        "name": "Night Drive",
        "sampleRate": 44100,
        "bpm": {"value": 84.0, "source": "user", "firstBeatSec": 0.5},
        "source": {
            "path": "source/original.wav",
            "sha256": "ab",
            "durationSec": 222.0,
            "lufsI": -14.2,
        },
        "separation": {"stemsKey": "ab|htdemucs", "model": "htdemucs", "stemCount": 4},
        "prep": {
            "presetId": "raw",
            "presetVersion": "1.0.0",
            "presetHash": "cd",
            "params": {"kickRoom": -3, "wide": True, "mode": "soft"},
            "quality": "standard",
        },
        "hybridBus": None,
        "sections": [{"id": "s1", "name": "Intro", "startSec": 0, "color": "stem.other"}],
        "view": {"grid": {"mode": "bars", "bars": 8, "seconds": 10}, "showLoudnessLane": False},
        "tracks": [track()],
        "master": None,
        "export": {"title": "", "artist": ""},
        "updatedAt": "2026-12-14T10:00:00.000Z",
        **over,
    }


def validate(doc: Any) -> dict[str, Any]:
    response = handle(
        {"jsonrpc": "2.0", "id": 1, "method": "project.validate", "params": {"doc": doc}}
    )
    assert response is not None
    return response["result"]


def paths(doc: Any) -> list[str]:
    result = validate(doc)
    assert result["ok"] is False
    return [e["path"] for e in result["errors"]]


def test_a_v5_document_comes_back_exactly_as_it_went_in() -> None:
    doc = document()
    assert validate(copy.deepcopy(doc)) == {"ok": True, "doc": doc}


@pytest.mark.parametrize("version", [8, 99])
def test_a_document_from_a_newer_app_is_refused(version: int) -> None:
    result = validate(document(schemaVersion=version))
    assert result["ok"] is False
    assert result["errors"][0]["path"] == "/schemaVersion"
    assert "newer" in result["errors"][0]["message"]


@pytest.mark.parametrize("version", [0, "3", None, True])
def test_a_document_without_a_usable_version_is_refused(version: Any) -> None:
    assert paths(document(schemaVersion=version)) == ["/schemaVersion"]


@pytest.mark.parametrize("doc", [None, [], "x"])
def test_something_that_is_not_an_object_is_refused(doc: Any) -> None:
    assert paths(doc) == [""]


@pytest.mark.parametrize(("model", "stem_count"), [("htdemucs", 6), ("htdemucs_6s", 4)])
def test_six_stems_if_and_only_if_the_six_stem_model(model: str, stem_count: int) -> None:
    separation = {"stemsKey": "k", "model": model, "stemCount": stem_count}
    assert paths(document(separation=separation)) == ["/separation/stemCount"]


def test_the_six_stem_model_with_six_stems_and_no_separation_at_all_are_fine() -> None:
    six = {"stemsKey": "k", "model": "htdemucs_6s", "stemCount": 6}
    assert validate(document(separation=six))["ok"]
    assert validate(document(separation=None, prep=None, tracks=[]))["ok"]


def test_errors_point_at_the_offending_field() -> None:
    bad = document(tracks=[track(pan=2, extra=1)])
    assert sorted(paths(bad)) == ["/tracks/0/extra", "/tracks/0/pan"]
    assert paths(document(tracks=[track(faderDb=float("nan"))])) == ["/tracks/0/faderDb"]


def old(version: int) -> dict[str, Any]:
    """A document as M1 (v1), M1.5 (v2), M2 (v3) or M2.5 (v4) would have written it."""
    doc = document(schemaVersion=version, master={}, export={})
    if version == 4:
        return doc
    del doc["hybridBus"]
    if version < 3:
        del doc["sections"], doc["view"]
    if version == 1:
        del doc["prep"]
        del doc["tracks"][0]["variant"], doc["tracks"][0]["preppedFile"]
    return doc


GRID_8_BARS = {"grid": {"mode": "bars", "bars": 8, "seconds": 10}, "showLoudnessLane": False}


def test_v1_migrates_with_defaults() -> None:
    doc = validate(old(1))["doc"]
    assert (doc["schemaVersion"], doc["prep"], doc["sections"]) == (7, None, [])
    assert doc["hybridBus"] is None
    assert doc["view"] == GRID_8_BARS
    assert doc["tracks"][0]["variant"] == "raw"


def test_v2_migrates_and_keeps_its_prep_and_variants() -> None:
    before = old(2)
    doc = validate(copy.deepcopy(before))["doc"]
    assert (doc["schemaVersion"], doc["sections"], doc["view"]) == (7, [], GRID_8_BARS)
    assert doc["prep"] == before["prep"]
    assert doc["tracks"] == before["tracks"]


@pytest.mark.parametrize("tracks", ["x", [1], None])
def test_a_damaged_old_document_is_reported_not_crashed_on(tracks: Any) -> None:
    broken = old(1)
    broken["tracks"] = tracks
    assert validate(broken)["ok"] is False


def test_v3_migrates_with_no_bus_and_no_drum_loop() -> None:
    before = old(3)
    doc = validate(copy.deepcopy(before))["doc"]
    assert doc["schemaVersion"] == 7
    assert doc["hybridBus"] is None
    assert doc["tracks"] == before["tracks"]
    assert all("drumLoop" not in t for t in doc["tracks"])
    new = ("schemaVersion", "hybridBus", "master", "export")
    assert {k: v for k, v in doc.items() if k not in new} == {
        k: v for k, v in before.items() if k not in new
    }


def test_v4_migrates_never_mastered_and_with_no_title() -> None:
    before = old(4)
    doc = validate(copy.deepcopy(before))["doc"]
    empty = {"title": "", "artist": ""}
    assert doc == {**before, "schemaVersion": 7, "master": None, "export": empty}


def master(**over: Any) -> dict[str, Any]:
    """Warm as it was first released, as a song that was changed on Master stores it."""
    sound = json.loads(PRESETS.read_text())["presets"]["warm"][0]
    return {
        **sound["settings"],
        "presetId": "warm",
        "presetVersion": sound["version"],
        "loudnessTarget": -14,
        **over,
    }


@pytest.mark.parametrize("target", [None, -16, -14])
def test_a_mastered_song_with_a_title_comes_back_exactly_as_it_went_in(target: int | None) -> None:
    titled = {"title": "Regen", "artist": "Ä & B"}
    doc = document(master=master(loudnessTarget=target), export=titled)
    assert validate(copy.deepcopy(doc)) == {"ok": True, "doc": doc}


@pytest.mark.parametrize("version", [5, 6])
def test_an_older_mastered_song_is_kept_as_it_is(version: int) -> None:
    titled = {"title": "Regen", "artist": "A"}
    before = {**document(master=master(), export=titled), "schemaVersion": version}
    doc = validate(copy.deepcopy(before))["doc"]
    assert doc == {**before, "schemaVersion": 7}


def test_the_further_song_details_are_optional_text() -> None:
    details = {"album": "Al", "genre": "Lo-fi", "year": "2026", "track": "3"}
    doc = document(export={"title": "", "artist": "", **details})
    assert validate(copy.deepcopy(doc)) == {"ok": True, "doc": doc}
    for wrong in ({"isrc": "x"}, {"year": 2026}):
        refused = validate(document(export={"title": "", "artist": "", **wrong}))
        assert refused["ok"] is False


BAD_MASTER = {
    "a target of -9 LUFS": (["loudnessTarget"], -9),
    "an unknown sound": (["presetId"], "loud"),
    "input trim above 12": (["inputTrimDb"], 12.5),
    "driveDb above 9": (["saturation", "driveDb"], 9.5),
    "a boosted tone": (["saturation", "toneDb"], 1),
    "wowHz below 0.3": (["wowFlutter", "wowHz"], 0.2),
    "wowCents above 8": (["wowFlutter", "wowCents"], 13),
    "drift above 1": (["wowFlutter", "drift"], 1.1),
    "half a sample of delay": (["stereo", "asymDelaySamples"], 0.5),
    "widthPct below 70": (["stereo", "widthPct"], 69),
    "movement above 1 dB": (["gainDrift", "depthDb"], 1.1),
    "a negative seed": (["stereo", "consoleTolerance", "seed"], -1),
    "periodSec below 4": (["gainDrift", "periodSec"], 3),
    "a ceiling above -1 dBTP": (["limiter", "ceilingDbtp"], -0.5),
    "releaseMs below 50": (["limiter", "releaseMs"], 10),
}


@pytest.mark.parametrize("name", BAD_MASTER)
def test_a_master_value_outside_its_range_or_set_is_refused_at_its_own_path(name: str) -> None:
    path, value = BAD_MASTER[name]
    doc = document(master=with_path(master(), path, value))
    assert paths(doc) == ["/master/" + "/".join(path)]


# SPEC §4.8.13 / §4.8.14: a bus as the hybrid workflow creates it, and the drum loop it keys on.
def bus(**over: Any) -> dict[str, Any]:
    return {
        "enabled": True,
        "members": ["no_drums", "loop"],
        "keyTrackId": "loop",
        "duckTargetIds": ["no_drums"],
        "inserts": {
            "loop": {
                "bandwidth": {"enabled": True, "freqHz": 16000, "slope": 24},
                "tone": {"enabled": True, "lowGainDb": -1.5, "highGainDb": 3},
                "autoGainDb": -12,
                "balanceDb": 6,
                "sat": {"enabled": True, "driveDb": 1.5, "mixPct": 20},
            },
            "no_drums": {"bandwidth": {"enabled": False, "freqHz": None, "slope": 12}},
        },
        "duck": {
            "enabled": True,
            "depthDb": 1.5,
            "crossoverHz": 150,
            "releaseMs": 120,
            "lookaheadMs": 5,
            "controlFile": "cache/control/loop-ab.duck.wav",
        },
        "room": {
            "enabled": False,
            "irId": "small-room-a",
            "sends": {"loop": -18, "no_drums": None},
            "returnDb": 0,
        },
        "glue": {
            "enabled": False,
            "thresholdDb": -18,
            "ratio": 2,
            "kneeDb": 6,
            "attackMs": 20,
            "releaseMs": 200,
            "makeupDb": 1.5,
            "mixPct": 100,
        },
        "touched": ["/hybridBus/glue/ratio", "/tracks/loop/drumLoop/nudgeMs"],
        "autoMatch": {
            "version": 1,
            "ranAt": "2026-12-23T10:00:00.000Z",
            "inputsHash": "ef",
            "values": {"/hybridBus/glue/thresholdDb": -18, "/hybridBus/room/irId": "booth"},
            "alignment": {"offsetSec": 1.25, "alternatives": [1.0, 1.5]},
            "swing": {"grid": "16th", "guidePct": 54.5, "loopPct": None},
            "warnings": ["swing-mismatch"],
        },
        **over,
    }


def drum_loop(**over: Any) -> dict[str, Any]:
    return {
        "guideTrackId": "drums",
        "align": {"lagSec": 1.25, "confidence": 0.8, "method": "auto", "alternatives": [1.0]},
        "nudgeMs": -12,
        "seam": {"mode": "crossfade", "samples": 662},
        "loopBpm": 92.4,
        **over,
    }


def hybrid_document(**bus_over: Any) -> dict[str, Any]:
    loop = track("loop", kind="aux", name="Break", file="layers/break.wav", drumLoop=drum_loop())
    no_drums = track("no_drums", name="no_drums")
    return document(hybridBus=bus(**bus_over), tracks=[track(), no_drums, loop])


def test_a_document_with_a_hybrid_bus_and_a_drum_loop_comes_back_exactly_as_it_went_in() -> None:
    doc = hybrid_document()
    assert validate(copy.deepcopy(doc)) == {"ok": True, "doc": doc}


def test_the_bounds_of_the_module_table_are_inclusive_and_optional_parts_may_be_left_out() -> None:
    ends = bus(
        members=["drums"],
        duckTargetIds=["drums"],
        inserts={"drums": {"sat": {"enabled": False, "driveDb": 0, "mixPct": 60}}},
        duck={"enabled": True, "depthDb": 4, "crossoverHz": 80, "releaseMs": 400, "lookaheadMs": 0},
        glue={**bus()["glue"], "ratio": 1.5, "thresholdDb": -40, "mixPct": 0},
        autoMatch=None,
        keyTrackId=None,
    )
    ends["room"]["sends"] = {"drums": None}
    assert validate(document(hybridBus=ends))["ok"]
    loop = drum_loop(align=None, seam={"mode": "fade", "samples": 220}, nudgeMs=50)
    assert validate(document(tracks=[track(drumLoop=loop)]))["ok"]


def test_a_drum_loop_saved_before_loop_bpm_existed_is_still_valid() -> None:
    loop = {k: v for k, v in drum_loop().items() if k != "loopBpm"}
    doc = document(tracks=[track(drumLoop=loop)])
    assert validate(copy.deepcopy(doc)) == {"ok": True, "doc": doc}


def with_path(base: dict[str, Any], path: list[str | int], value: Any) -> dict[str, Any]:
    out = copy.deepcopy(base)
    node: Any = out
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    return out


BAD_BUS = {
    "driveDb above 6": (["inserts", "loop", "sat", "driveDb"], 6.5),
    "driveDb below 0": (["inserts", "loop", "sat", "driveDb"], -0.1),
    "mixPct above 60": (["inserts", "loop", "sat", "mixPct"], 61),
    "ratio below 1.5": (["glue", "ratio"], 1.4),
    "ratio above 4": (["glue", "ratio"], 4.1),
    "thresholdDb above 0": (["glue", "thresholdDb"], 1),
    "lookaheadMs above 10": (["duck", "lookaheadMs"], 10.5),
    "depthDb above 4": (["duck", "depthDb"], 4.5),
    "crossoverHz below 80": (["duck", "crossoverHz"], 79),
    "releaseMs above 400": (["duck", "releaseMs"], 401),
    "unknown irId": (["room", "irId"], "cathedral"),
    "send above 0": (["room", "sends", "loop"], 3),
    "balanceDb above 6": (["inserts", "loop", "balanceDb"], 7),
    "autoGainDb below -12": (["inserts", "loop", "autoGainDb"], -13),
    "tone gain above 3": (["inserts", "loop", "tone", "highGainDb"], 3.5),
    "bandwidth below 8 kHz": (["inserts", "loop", "bandwidth", "freqHz"], 7000),
    "slope 18": (["inserts", "loop", "bandwidth", "slope"], 18),
    "autoMatch version 2": (["autoMatch", "version"], 2),
    "swing grid 32nd": (["autoMatch", "swing", "grid"], "32nd"),
}


@pytest.mark.parametrize("path", [p for p, _ in BAD_BUS.values()], ids=list(BAD_BUS))
def test_a_bus_value_outside_its_range_or_set_is_refused_at_its_own_path(
    path: list[str | int],
) -> None:
    value = next(v for p, v in BAD_BUS.values() if p == path)
    doc = hybrid_document()
    doc["hybridBus"] = with_path(bus(), path, value)
    assert paths(doc) == ["/hybridBus/" + "/".join(map(str, path))]


@pytest.mark.parametrize(
    "control_file", ["/etc/passwd", "../x.wav", "cache/../../x.wav", "cache/..", "", "cache//x.wav"]
)
def test_a_duck_control_file_must_stay_inside_the_project(control_file: str) -> None:
    doc = hybrid_document()
    doc["hybridBus"]["duck"]["controlFile"] = control_file
    assert paths(doc) == ["/hybridBus/duck/controlFile"]


@pytest.mark.parametrize(
    "control_file", ["loop.wav", "cache/control/..x/.duck.wav", "a b/c..d.wav"]
)
def test_a_project_relative_duck_control_file_is_accepted(control_file: str) -> None:
    doc = hybrid_document()
    doc["hybridBus"]["duck"]["controlFile"] = control_file
    assert validate(doc)["ok"]


BAD_LOOP = {
    "nudge above 50 ms": (["nudgeMs"], 51),
    "loop tempo of 0": (["loopBpm"], 0),
    "bad seam mode": (["seam", "mode"], "smear"),
    "seam samples of the other mode": (["seam", "samples"], 220),
    "confidence above 1": (["align", "confidence"], 1.2),
    "unknown method": (["align", "method"], "guess"),
}


@pytest.mark.parametrize("path", [p for p, _ in BAD_LOOP.values()], ids=list(BAD_LOOP))
def test_a_drum_loop_with_a_bad_value_is_refused(path: list[str | int]) -> None:
    value = next(v for p, v in BAD_LOOP.values() if p == path)
    doc = hybrid_document()
    doc["tracks"][1]["drumLoop"] = with_path(drum_loop(), path, value)
    assert any(p.startswith("/tracks/1/drumLoop") for p in paths(doc))


# A JSON Schema cannot say that an id refers to a track, so `project.validate` does.
UNKNOWN_REFS = {
    "member": (["members", 1], "ghost"),
    "key track": (["keyTrackId"], "ghost"),
    "duck target": (["duckTargetIds", 0], "ghost"),
}


@pytest.mark.parametrize("path", [p for p, _ in UNKNOWN_REFS.values()], ids=list(UNKNOWN_REFS))
def test_a_bus_that_names_a_track_the_project_does_not_have_is_refused(
    path: list[str | int],
) -> None:
    value = next(v for p, v in UNKNOWN_REFS.values() if p == path)
    doc = hybrid_document()
    doc["hybridBus"] = with_path(bus(), path, value)
    assert paths(doc) == ["/hybridBus/" + "/".join(map(str, path))]


def test_insert_and_send_keys_must_be_tracks_and_are_escaped_in_the_path() -> None:
    doc = hybrid_document()
    doc["hybridBus"]["inserts"]["ghost/a"] = {}
    doc["hybridBus"]["room"]["sends"]["ghost~b"] = -6
    assert paths(doc) == ["/hybridBus/inserts/ghost~1a", "/hybridBus/room/sends/ghost~0b"]


def test_a_bus_with_no_key_track_and_no_members_needs_no_tracks() -> None:
    empty = bus(members=[], keyTrackId=None, duckTargetIds=[], inserts={})
    empty["room"]["sends"] = {}
    assert validate(document(hybridBus=empty, tracks=[]))["ok"]


def test_a_hybrid_bus_may_not_be_left_out_of_a_v5_document() -> None:
    doc = document()
    del doc["hybridBus"]
    assert paths(doc) == ["/hybridBus"]
