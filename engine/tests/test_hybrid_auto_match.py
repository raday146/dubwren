"""`hybrid.autoMatch` (SPEC §4.8.13, §4.8.14, autoMatchVersion 1), through the JSON-RPC handler on a
synthetic project with known answers: a groove guide that starts at a known lag, a quieter loop of
the same groove, a source band-limited at 16 kHz. Audio is synthetic; the expected values are worked
from how the fixture was built or measured by code written here, never by the code under test."""

import copy
import hashlib
import json
import math
import os
import re
import time
from pathlib import Path
from typing import Any

import numpy as np
import pyloudnorm
import pytest
import soundfile as sf
from mix_project import SR, call, document, track, write
from scipy.signal import butter, sosfilt
from test_hybrid_align import BAR_PATTERN, BPM
from test_hybrid_align import render as groove
from test_hybrid_bus import bus

from dubwren_engine import hybrid_auto_match, hybrid_bus, notify

TRUE_LAG = 0.031  # where the guide's groove starts, which is where the loop belongs
KEY = "aux-1"
LOOP_BARS = 2
BAR = 4 * 60 / BPM
GUIDE_GAIN = 0.8
LOOP_GAIN = 0.3


def brickwall(x: np.ndarray, cutoff_hz: float) -> np.ndarray:
    spec = np.fft.rfft(x, axis=0)
    spec[np.fft.rfftfreq(len(x), 1 / SR) > cutoff_hz] = 0
    return np.fft.irfft(spec, n=len(x), axis=0).astype("float32")


def pad(seconds: float, seed: int = 5) -> np.ndarray:
    """What the guide's groove sits on: noise between 200 Hz and 6 kHz, stereo."""
    sos = butter(4, [200, 6000], btype="bandpass", fs=SR, output="sos")
    raw = np.random.default_rng(seed).standard_normal((round(seconds * SR), 2))
    band = sosfilt(sos, raw, axis=0)
    return (0.05 * band / band.std()).astype("float32")


def fixture(
    tmp_path: Path,
    seconds: float = 40.0,
    hybrid: dict[str, Any] | None = None,
    loop_gain: float = LOOP_GAIN,
    cliff_hz: float | None = 16_000,
    loop_lowpass_hz: float | None = None,
    guide_noise: bool = False,
) -> dict[str, Any]:
    """A prepped project on disk and its document: the muted guide, the `no_drums` stem (the duck
    target), the loop as the bus's key track, a Hybrid Bus as the hybrid workflow creates it (duck
    on; room and glue off), and the conformed source."""
    bars = int((seconds - 2 * TRUE_LAG) // BAR)
    guide = GUIDE_GAIN * groove(
        BAR_PATTERN, BPM, bars, start_sec=TRUE_LAG, total_sec=seconds, seed=2
    )
    if guide_noise:  # nothing to lock to
        guide = (0.1 * np.random.default_rng(3).standard_normal(guide.shape)).astype("float32")
    loop = loop_gain * groove(BAR_PATTERN, BPM, LOOP_BARS, seed=1)
    if loop_lowpass_hz is not None:
        loop = sosfilt(butter(4, loop_lowpass_hz, fs=SR, output="sos"), loop, axis=0).astype(
            "float32"
        )
    no_drums = pad(seconds)
    source = no_drums + guide
    write(tmp_path, "stems/drums.wav", guide)
    write(tmp_path, "stems/no_drums.wav", no_drums)
    write(tmp_path, "layers/aux-1.wav", loop)
    write(
        tmp_path,
        "source/source.44k1.wav",
        source if cliff_hz is None else brickwall(source, cliff_hz),
    )
    tracks = [
        track("no_drums", "stems/no_drums.wav"),
        track("drums.guide", "stems/drums.wav", mute=True),
        track(
            KEY,
            "layers/aux-1.wav",
            kind="aux",
            trimDb=0,
            loop={"enabled": True, "startSec": 0.0, "endSec": LOOP_BARS * BAR},
            drumLoop={
                "guideTrackId": "drums.guide",
                "align": None,
                "nudgeMs": 0,
                "seam": {"mode": "fade", "samples": 220},
            },
        ),
    ]
    doc = document(tracks, duration_sec=seconds)
    doc["bpm"] = {"value": BPM, "source": "user", "firstBeatSec": TRUE_LAG}
    doc["hybridBus"] = bus(
        ["no_drums", KEY],
        keyTrackId=KEY,
        duckTargetIds=["no_drums"],
        inserts={KEY: {"sat": {"enabled": True, "driveDb": 1.5, "mixPct": 20}}},
        **(hybrid or {}),
    )
    doc["hybridBus"]["duck"]["enabled"] = True
    return doc


def match(doc: dict[str, Any], project: Path, mode: str = "fill") -> dict[str, Any]:
    response = call("hybrid.autoMatch", doc=doc, projectDir=str(project), mode=mode)
    assert "result" in response, response
    return response["result"]


def child(node: Any, token: str) -> Any:
    """The key or index `token` stands for: in a list, the element with that `id`, else an index."""
    if isinstance(node, list):
        for i, item in enumerate(node):
            if isinstance(item, dict) and item.get("id") == token:
                return i
        return int(token)
    return token


def set_pointer(doc: dict[str, Any], pointer: str, value: Any) -> None:
    """RFC 6901 with track ids, creating the objects and arrays on the way."""
    tokens = [t.replace("~1", "/").replace("~0", "~") for t in pointer.split("/")[1:]]
    node: Any = doc
    for i, token in enumerate(tokens):
        key = child(node, token)
        if isinstance(node, list):
            node.extend([None] * (key + 1 - len(node)))
        if i == len(tokens) - 1:
            node[key] = value
            return
        if (node[key] if isinstance(node, list) else node.get(key)) is None:
            node[key] = [] if tokens[i + 1].isdigit() else {}
        node = node[key]


def applied(doc: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(doc)
    for pointer, value in patch.items():
        set_pointer(out, pointer, value)
    return out


def applied_by_engine(doc: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    """`doc` with `patch` applied by the engine's own `set_pointer` (what `null` at an array index
    does is part of the patch's contract, which the test helper above does not model)."""
    out = copy.deepcopy(doc)
    for pointer, value in patch.items():
        hybrid_auto_match.set_pointer(out, pointer, value)
    return out


def get(doc: dict[str, Any], pointer: str) -> Any:
    node: Any = doc
    for token in pointer.split("/")[1:]:
        node = node[child(node, token)]
    return node


@pytest.fixture(scope="module")
def ran(tmp_path_factory: pytest.TempPathFactory) -> tuple[dict[str, Any], Path, dict[str, Any]]:
    """One fill run on the standard fixture: its document, folder and result."""
    folder = tmp_path_factory.mktemp("auto-match")
    doc = fixture(folder)
    return doc, folder, match(doc, folder)


# --- Step 1: timing -----------------------------------------------------------------------------


def test_the_loop_is_placed_where_the_guides_groove_starts(ran: Any) -> None:
    doc, _, result = ran
    patch = result["patch"]
    assert patch[f"/tracks/{KEY}/offsetSec"] == pytest.approx(TRUE_LAG, abs=0.002)
    base = f"/tracks/{KEY}/drumLoop"
    assert patch[f"{base}/align/lagSec"] == patch[f"/tracks/{KEY}/offsetSec"]
    assert patch[f"{base}/align/confidence"] >= 0.5
    assert patch[f"{base}/align/method"] == "auto"
    assert patch[f"{base}/nudgeMs"] == 0
    # The top-3 lags, the winner first, element by element (a patch holds scalars only).
    alternatives = [
        patch[f"{base}/align/alternatives/{i}"]
        for i in range(3)
        if f"{base}/align/alternatives/{i}" in patch
    ]
    assert 1 <= len(alternatives) <= 3 and alternatives[0] == patch[f"{base}/align/lagSec"]
    assert result["record"]["alignment"] == {
        "offsetSec": patch[f"/tracks/{KEY}/offsetSec"],
        "alternatives": alternatives,
    }
    assert result["record"]["version"] == 1
    # The patch applied to the document is a document the engine accepts.
    assert call("project.validate", doc=applied(doc, patch))["result"]["ok"] is True


def test_a_run_that_finds_fewer_than_three_lags_clears_the_stale_alternatives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = hybrid_auto_match.hybrid_align.align

    def one_lag(params: dict[str, Any]) -> dict[str, Any]:
        found = real(params)
        return {**found, "alternatives": found["alternatives"][:1]}

    monkeypatch.setattr(hybrid_auto_match.hybrid_align, "align", one_lag)
    doc = fixture(tmp_path)
    doc["tracks"][2]["drumLoop"]["align"] = {
        "lagSec": 0.5,
        "confidence": 0.9,
        "method": "auto",
        "alternatives": [0.5, 0.6, 0.7],  # an earlier run's
    }
    result = hybrid_auto_match.auto_match({"doc": doc, "projectDir": str(tmp_path), "mode": "fill"})
    base = f"/tracks/{KEY}/drumLoop/align/alternatives"
    found = result["record"]["alignment"]["alternatives"]
    assert len(found) == 1
    assert [result["patch"][f"{base}/{i}"] for i in range(3)] == [*found, None, None]
    after = applied_by_engine(doc, result["patch"])
    assert get(after, f"/tracks/{KEY}/drumLoop/align/alternatives") == found


def test_null_at_an_array_index_drops_that_element_and_those_after_it() -> None:
    doc: dict[str, Any] = {"a": [1, 2, 3]}
    hybrid_auto_match.set_pointer(doc, "/a/1", None)
    assert doc == {"a": [1]}
    hybrid_auto_match.set_pointer(doc, "/a/2", None)  # past the end: nothing to drop
    assert doc == {"a": [1]}


# --- Steps 2-5: swing, bandwidth, tone, loudness ------------------------------------------------

INSERT = f"/hybridBus/inserts/{KEY}"


def test_the_sources_cliff_becomes_the_key_tracks_24_db_low_pass(ran: Any) -> None:
    patch = ran[2]["patch"]
    assert patch[f"{INSERT}/bandwidth/freqHz"] == pytest.approx(16_000, abs=250)
    assert patch[f"{INSERT}/bandwidth/enabled"] is True
    assert patch[f"{INSERT}/bandwidth/slope"] == 24


def test_a_source_with_no_cliff_leaves_the_low_pass_off(tmp_path: Path) -> None:
    patch = match(fixture(tmp_path, cliff_hz=None), tmp_path)["patch"]
    assert patch[f"{INSERT}/bandwidth/freqHz"] is None


def test_a_darker_loop_gets_the_high_shelf_up_to_the_clamp(tmp_path: Path) -> None:
    patch = match(fixture(tmp_path, loop_lowpass_hz=4_000), tmp_path)["patch"]
    assert patch[f"{INSERT}/tone/highGainDb"] == 3.0
    assert patch[f"{INSERT}/tone/enabled"] is True
    assert -3.0 <= patch[f"{INSERT}/tone/lowGainDb"] <= 3.0


def test_swing_is_recorded_and_a_matching_groove_warns_of_nothing(ran: Any) -> None:
    record = ran[2]["record"]
    assert record["swing"]["grid"] == "16th"
    assert record["swing"]["guidePct"] == pytest.approx(50, abs=3)
    assert record["swing"]["loopPct"] == pytest.approx(50, abs=3)
    assert not {"swing-mismatch", "not-enough-onsets"} & set(record["warnings"])


# --- Step 6: ducking and room -------------------------------------------------------------------


def test_ducking_and_room_get_their_defaults(ran: Any) -> None:
    patch = ran[2]["patch"]
    assert {k: v for k, v in patch.items() if k.startswith("/hybridBus/duck/")} == {
        "/hybridBus/duck/enabled": True,
        "/hybridBus/duck/depthDb": 1.5,
        "/hybridBus/duck/crossoverHz": 150,
        "/hybridBus/duck/releaseMs": 120,
    }
    assert {k: v for k, v in patch.items() if k.startswith("/hybridBus/room/")} == {
        "/hybridBus/room/enabled": True,
        "/hybridBus/room/irId": "small-room-a",
        f"/hybridBus/room/sends/{KEY}": -18,
        "/hybridBus/room/sends/no_drums": -18,
    }


# --- Loudness: with the whole bus applied -------------------------------------------------------


def lufs(x: np.ndarray) -> float:
    value = pyloudnorm.Meter(SR).integrated_loudness(x.astype("float64"))
    assert math.isfinite(value)
    return value


def key_track_loudness(
    doc: dict[str, Any], folder: Path, *, glue: bool = False
) -> tuple[float, float]:
    """(the guide, the key track soloed through its bus path) as loud as each is, over where both
    play. The bus path is its inserts, the sat slot and the room's return. With `glue` False the
    glue is left out: it acts on the sum of every member, and its makeup is calibrated to that sum
    (see the whole-mix test below). With `glue` True the whole bus runs, glue and duck included."""
    solo = copy.deepcopy(doc)
    solo["hybridBus"]["glue"]["enabled"] = glue
    for t in solo["tracks"]:
        t["solo"] = t["id"] == KEY
    out = folder / "renders/previews/match.wav"
    response = call("render.mix", doc=solo, projectDir=str(folder), out=str(out))
    assert "result" in response, response
    rendered, _ = sf.read(out, dtype="float64", always_2d=True)
    guide, _ = sf.read(folder / "stems/drums.wav", dtype="float64", always_2d=True)
    start = round(get(doc, f"/tracks/{KEY}/offsetSec") * SR)
    return lufs(guide[start:]), lufs(rendered[start:])


@pytest.mark.parametrize("loop_gain", [0.3, 0.6, 1.0])
def test_the_key_track_ends_within_half_a_lu_of_the_guide_through_the_bus(
    tmp_path: Path, loop_gain: float
) -> None:
    doc = fixture(tmp_path, loop_gain=loop_gain)
    matched = applied(doc, match(doc, tmp_path)["patch"])
    guide, key = key_track_loudness(matched, tmp_path)
    assert key == pytest.approx(guide, abs=0.5)


@pytest.mark.parametrize("loop_gain", [0.3, 0.6, 1.0])
def test_the_key_track_ends_within_half_a_lu_of_the_guide_through_the_whole_bus_glue_on(
    tmp_path: Path, loop_gain: float
) -> None:
    doc = fixture(tmp_path, loop_gain=loop_gain)
    matched = applied(doc, match(doc, tmp_path)["patch"])
    assert matched["hybridBus"]["glue"]["enabled"] is True
    guide, key = key_track_loudness(matched, tmp_path, glue=True)
    assert key == pytest.approx(guide, abs=0.5)


def test_the_key_track_is_within_half_a_lu_of_the_guide_through_the_whole_bus_with_no_sat(
    tmp_path: Path,
) -> None:
    # Without a sat the key track's gain is linear, and the glue's second fit starts from the first
    # fit's sum scaled, not from a new render.
    doc = fixture(tmp_path)
    doc["hybridBus"]["inserts"][KEY]["sat"]["enabled"] = False
    matched = applied(doc, match(doc, tmp_path)["patch"])
    guide, key = key_track_loudness(matched, tmp_path, glue=True)
    assert key == pytest.approx(guide, abs=0.5)


def test_the_glues_makeup_leaves_the_whole_mix_within_half_a_lu_of_what_it_was(
    tmp_path: Path,
) -> None:
    doc = fixture(tmp_path)
    matched = applied(doc, match(doc, tmp_path)["patch"])
    unglued = copy.deepcopy(matched)
    unglued["hybridBus"]["glue"]["enabled"] = False
    assert lufs(rendered(matched, tmp_path)) == pytest.approx(
        lufs(rendered(unglued, tmp_path)), abs=0.5
    )


# --- Idempotence --------------------------------------------------------------------------------


def values_of(result: dict[str, Any]) -> str:
    """The patch as bytes, in the order it was written."""
    return json.dumps(result["patch"])


def test_a_second_run_on_unchanged_inputs_gives_byte_identical_values(ran: Any) -> None:
    doc, folder, first = ran
    second = match(applied(doc, first["patch"]), folder)
    assert values_of(second) == values_of(first)
    assert json.dumps(second["record"]["values"]) == json.dumps(first["record"]["values"])
    assert second["record"]["inputsHash"] == first["record"]["inputsHash"]


def test_a_previous_matchs_settings_do_not_change_what_the_next_one_finds(
    tmp_path: Path, ran: Any
) -> None:
    # Whatever the key track's own Auto-Match values are, the run starts from neutral: here it
    # starts from a loop that has been shaved to 9 kHz, tilted and turned up 12 dB.
    _, _, clean = ran
    doc = fixture(tmp_path)
    doc["hybridBus"]["inserts"][KEY].update(
        bandwidth={"enabled": True, "freqHz": 9_000, "slope": 24},
        tone={"enabled": True, "lowGainDb": -3, "highGainDb": 3},
        autoGainDb=12,
    )
    assert values_of(match(doc, tmp_path)) == values_of(clean)


# --- The patch and its record -------------------------------------------------------------------


def test_the_record_says_what_it_was_made_from_and_is_a_valid_document_field(ran: Any) -> None:
    doc, _, result = ran
    record = result["record"]
    assert record["version"] == 1
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z", record["ranAt"])
    assert re.fullmatch(r"[0-9a-f]{64}", record["inputsHash"])
    assert record["values"] == result["patch"]
    with_record = applied(doc, result["patch"])
    with_record["hybridBus"]["autoMatch"] = record
    assert call("project.validate", doc=with_record)["result"]["ok"] is True


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_the_inputs_hash_follows_the_inputs_and_nothing_else(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=12)
    base = match(doc, tmp_path)["record"]["inputsHash"]

    def changed(edit: Any) -> str:
        other = copy.deepcopy(doc)
        edit(other)
        return match(other, tmp_path)["record"]["inputsHash"]

    # Not inputs: the faders, the user's edits, the bus's own settings.
    assert changed(lambda d: d["tracks"][0].update(faderDb=-3)) == base
    assert changed(lambda d: d["hybridBus"].update(touched=["/hybridBus/glue/ratio"])) == base
    assert changed(lambda d: d["hybridBus"]["duck"].update(depthDb=3)) == base
    # Inputs: tempo, the first-beat marker.
    assert changed(lambda d: d["bpm"].update(value=BPM + 0.5)) != base
    assert changed(lambda d: d["bpm"].update(firstBeatSec=TRUE_LAG + 0.1)) != base
    # Placement (a placement the user set stays).
    pinned = lambda d: (  # noqa: E731
        d["hybridBus"].update(touched=[f"/tracks/{KEY}/offsetSec"]),
        d["tracks"][2].update(offsetSec=0.5),
    )
    assert changed(pinned) != base
    # The files: the loop, the guide, the conformed source.
    for name in ("layers/aux-1.wav", "stems/drums.wav", "source/source.44k1.wav"):
        path = tmp_path / name
        original = path.read_bytes()
        data, sr = sf.read(path, dtype="float32")
        sf.write(path, data * 0.99, sr, subtype="FLOAT")
        assert sha(path) != hashlib.sha256(original).hexdigest()
        assert match(doc, tmp_path)["record"]["inputsHash"] != base, name
        path.write_bytes(original)
    assert match(doc, tmp_path)["record"]["inputsHash"] == base


def inputs_hash(doc: dict[str, Any], folder: Path) -> str:
    response = call("hybrid.inputsHash", doc=doc, projectDir=str(folder))
    assert "result" in response, response
    return response["result"]["inputsHash"]


def as_the_ui_saves(node: Any) -> Any:
    """JavaScript has one number type: it writes 90.0 as 90."""
    if isinstance(node, dict):
        return {k: as_the_ui_saves(v) for k, v in node.items()}
    if isinstance(node, list):
        return [as_the_ui_saves(v) for v in node]
    return int(node) if isinstance(node, float) and node.is_integer() else node


@pytest.mark.parametrize("case", ["confident", "uncertain", "touched"])
def test_the_inputs_hash_of_a_matched_document_is_the_records(tmp_path: Path, case: str) -> None:
    doc = fixture(tmp_path, seconds=12, guide_noise=case == "uncertain")
    doc["bpm"]["value"] = float(BPM)
    if case != "confident":  # a placement of its own, not the 0 it starts with
        doc["tracks"][2]["offsetSec"] = 0.0123456789
    if case == "touched":
        doc["hybridBus"]["touched"] = [f"/tracks/{KEY}/drumLoop/nudgeMs"]
    result = match(doc, tmp_path)
    assert ("alignment-uncertain" in result["record"]["warnings"]) == (case == "uncertain")
    matched = applied_by_engine(doc, result["patch"])
    matched["hybridBus"]["autoMatch"] = result["record"]
    recorded = result["record"]["inputsHash"]
    assert inputs_hash(matched, tmp_path) == recorded
    assert inputs_hash(as_the_ui_saves(matched), tmp_path) == recorded


def test_the_inputs_hash_changes_with_an_input_and_with_nothing_else(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=12)
    base = inputs_hash(doc, tmp_path)

    def changed(edit: Any) -> str:
        other = copy.deepcopy(doc)
        edit(other)
        return inputs_hash(other, tmp_path)

    key = doc["tracks"][2]
    for same in (
        lambda d: d["tracks"][2].update(faderDb=-3),
        lambda d: d["tracks"][1].update(mute=False),
        lambda d: d["hybridBus"].update(touched=[f"/tracks/{KEY}/offsetSec"]),
        lambda d: d["hybridBus"].update(enabled=False),
        lambda d: d["hybridBus"]["glue"].update(ratio=3),
    ):
        assert changed(same) == base
    for other in (
        lambda d: d["tracks"][2].update(offsetSec=0.001),
        lambda d: d["tracks"][2].update(loop={**key["loop"], "endSec": BAR}),
        lambda d: d["tracks"][1].update(file="stems/no_drums.wav"),
        lambda d: d["bpm"].update(value=BPM + 0.5),
        lambda d: d["bpm"].update(firstBeatSec=TRUE_LAG + 0.1),
    ):
        assert changed(other) != base


def test_the_inputs_hash_says_what_is_missing(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=12)
    doc_without = {**doc, "hybridBus": None}
    error = call("hybrid.inputsHash", doc=doc_without, projectDir=str(tmp_path))["error"]
    assert "no Hybrid Bus" in error["message"]
    (tmp_path / "source/source.44k1.wav").unlink()
    error = call("hybrid.inputsHash", doc=doc, projectDir=str(tmp_path))["error"]
    assert "conformed source" in error["message"]


# --- `touched` and Reset & Match ---------------------------------------------------------------

TOUCHED = [
    f"{INSERT}/tone/lowGainDb",
    "/hybridBus/duck/depthDb",
    "/hybridBus/room/sends/no_drums",
]


def edited(tmp_path: Path) -> dict[str, Any]:
    doc = fixture(tmp_path)
    doc["hybridBus"]["inserts"][KEY]["tone"] = {"enabled": True, "lowGainDb": 2.5, "highGainDb": 0}
    doc["hybridBus"]["duck"]["depthDb"] = 3.0
    doc["hybridBus"]["room"]["sends"]["no_drums"] = -9
    doc["hybridBus"]["touched"] = TOUCHED
    return doc


def test_a_touched_field_survives_a_normal_run(tmp_path: Path, ran: Any) -> None:
    result = match(edited(tmp_path), tmp_path)
    assert not set(TOUCHED) & set(result["patch"])
    assert not set(TOUCHED) & set(result["record"]["values"])
    # The rest is what an untouched project gets.
    expected = {k: v for k, v in ran[2]["patch"].items() if k not in TOUCHED}
    assert {k: v for k, v in result["patch"].items() if k not in expected} == {}
    assert expected.keys() <= result["patch"].keys()


def test_reset_and_match_overwrites_a_touched_field(tmp_path: Path, ran: Any) -> None:
    result = match(edited(tmp_path), tmp_path, mode="reset")
    for path in TOUCHED:
        assert result["patch"][path] == ran[2]["patch"][path]
    assert values_of(result) == values_of(ran[2])


def test_the_loop_is_analyzed_through_the_users_own_low_pass_when_they_touched_it(
    tmp_path: Path, ran: Any
) -> None:
    doc = fixture(tmp_path)
    doc["hybridBus"]["inserts"][KEY]["bandwidth"] = {"enabled": True, "freqHz": 8_000, "slope": 24}
    doc["hybridBus"]["touched"] = [f"{INSERT}/bandwidth/freqHz"]
    patch = match(doc, tmp_path)["patch"]
    assert f"{INSERT}/bandwidth/freqHz" not in patch
    # A loop shaved at 8 kHz is quieter than one shaved at 16 kHz, so it needs more gain.
    assert patch[f"{INSERT}/autoGainDb"] > ran[2]["patch"][f"{INSERT}/autoGainDb"] + 0.3


def test_a_touched_low_pass_frequency_without_a_bandwidth_object_leaves_the_low_pass_off(
    tmp_path: Path,
) -> None:
    doc = fixture(tmp_path)  # the key track's insert has no `bandwidth` at all
    doc["hybridBus"]["touched"] = [f"{INSERT}/bandwidth/freqHz"]
    patch = match(doc, tmp_path)["patch"]
    assert f"{INSERT}/bandwidth/freqHz" not in patch
    assert patch[f"{INSERT}/bandwidth/enabled"] is True
    assert f"{INSERT}/autoGainDb" in patch


def test_set_pointer_descends_into_an_empty_element_of_an_array_instead_of_replacing_it() -> None:
    doc: dict[str, Any] = {"a": [{}], "b": [[]]}
    inner, nested = doc["a"][0], doc["b"][0]
    hybrid_auto_match.set_pointer(doc, "/a/0/x", 1)
    hybrid_auto_match.set_pointer(doc, "/b/0/0", 2)
    assert doc == {"a": [{"x": 1}], "b": [[2]]}
    assert doc["a"][0] is inner and doc["b"][0] is nested


def test_a_placement_the_user_set_stays_in_a_normal_run_and_is_replaced_by_a_reset(
    tmp_path: Path,
) -> None:
    for pointer in (f"/tracks/{KEY}/offsetSec", f"/tracks/{KEY}/drumLoop/nudgeMs"):
        doc = fixture(tmp_path, seconds=12)
        doc["tracks"][2].update(offsetSec=0.5)
        doc["hybridBus"]["touched"] = [pointer]
        fill = match(doc, tmp_path)
        assert not [p for p in fill["patch"] if p.startswith(f"/tracks/{KEY}/")], pointer
        assert fill["record"]["alignment"]["offsetSec"] == 0.5
        assert fill["record"]["alignment"]["alternatives"][0] == pytest.approx(TRUE_LAG, abs=0.002)
        reset = match(doc, tmp_path, mode="reset")
        assert reset["patch"][f"/tracks/{KEY}/offsetSec"] == pytest.approx(TRUE_LAG, abs=0.002)
        assert reset["patch"][f"/tracks/{KEY}/drumLoop/nudgeMs"] == 0


@pytest.mark.parametrize("mode", ["fill", "reset"])
def test_an_uncertain_alignment_never_moves_the_loop(tmp_path: Path, mode: str) -> None:
    doc = fixture(tmp_path, guide_noise=True)
    result = match(doc, tmp_path, mode=mode)
    patch = result["patch"]
    assert f"/tracks/{KEY}/offsetSec" not in patch
    assert patch[f"/tracks/{KEY}/drumLoop/align/confidence"] < 0.5
    assert patch[f"/tracks/{KEY}/drumLoop/align/lagSec"] == 0  # no alignment yet: kept for picking
    assert "alignment-uncertain" in result["record"]["warnings"]
    assert result["record"]["alignment"]["offsetSec"] == 0
    assert len(result["record"]["alignment"]["alternatives"]) >= 1


def test_a_loop_whose_own_tempo_is_off_the_projects_warns(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=12)
    doc["tracks"][2]["drumLoop"]["loopBpm"] = BPM
    assert "tempo-mismatch" not in match(doc, tmp_path)["record"]["warnings"]
    doc["tracks"][2]["drumLoop"]["loopBpm"] = BPM * 1.02
    assert "tempo-mismatch" in match(doc, tmp_path)["record"]["warnings"]
    del doc["tracks"][2]["drumLoop"]["loopBpm"]  # not measured: nothing to say
    assert "tempo-mismatch" not in match(doc, tmp_path)["record"]["warnings"]


# --- Refusals -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("edit", "code"),
    [
        (lambda d: d.update(hybridBus=None), "E_MATCH_NO_BUS"),
        (lambda d: d["hybridBus"].update(keyTrackId=None), "E_MATCH_NO_KEY"),
        (lambda d: d["bpm"].update(value=None), "E_MATCH_NO_TEMPO"),
    ],
)
def test_a_project_that_cannot_be_matched_says_why(tmp_path: Path, edit: Any, code: str) -> None:
    doc = fixture(tmp_path)
    edit(doc)
    response = call("hybrid.autoMatch", doc=doc, projectDir=str(tmp_path), mode="fill")
    assert response["error"]["data"]["code"] == code


def test_an_unknown_mode_is_refused(tmp_path: Path) -> None:
    response = call("hybrid.autoMatch", doc=fixture(tmp_path), projectDir=str(tmp_path), mode="x")
    assert response["error"]["data"]["code"] == "E_MATCH_MODE"


# --- Step 7: glue -------------------------------------------------------------------------------

BLOCK = round(0.4 * SR)


def mean_reduction_db(dry: np.ndarray, wet: np.ndarray) -> float:
    """Mean gain reduction over the non-silent 400 ms blocks, as the §4.8.13 step 7 defines it."""
    blocks = len(dry) // BLOCK
    shape = (blocks, BLOCK, dry.shape[1])
    ms_dry = (dry[: blocks * BLOCK].astype("float64").reshape(shape) ** 2).mean(axis=(1, 2))
    ms_wet = (wet[: blocks * BLOCK].astype("float64").reshape(shape) ** 2).mean(axis=(1, 2))
    loud = ms_dry > 1e-7  # -70 dBFS
    return float(np.mean(10 * np.log10(ms_dry[loud] / ms_wet[loud])))


def rendered(doc: dict[str, Any], folder: Path) -> np.ndarray:
    out = folder / "renders/previews/glue.wav"
    response = call("render.mix", doc=doc, projectDir=str(folder), out=str(out))
    assert "result" in response, response
    return sf.read(out, dtype="float64", always_2d=True)[0]


def test_the_glue_threshold_gives_1_5_db_of_gain_reduction_and_the_makeup_is_that_reduction(
    tmp_path: Path,
) -> None:
    # 30 s: the loudest 30 s window is the whole song, so a render of the matched project is
    # what the bisect measured.
    doc = fixture(tmp_path, seconds=30)
    patch = match(doc, tmp_path)["patch"]
    matched = applied(doc, patch)
    assert matched["hybridBus"]["glue"]["enabled"] is True
    glue = matched["hybridBus"]["glue"]
    assert -40 <= glue["thresholdDb"] <= 0

    measured = copy.deepcopy(matched)
    measured["hybridBus"]["glue"].update(makeupDb=0, mixPct=100)
    dry = copy.deepcopy(matched)
    dry["hybridBus"]["glue"]["enabled"] = False
    reduction = mean_reduction_db(rendered(dry, tmp_path), rendered(measured, tmp_path))

    assert reduction == pytest.approx(1.5, abs=0.1)
    assert glue["makeupDb"] == pytest.approx(reduction, abs=0.1)
    assert glue["makeupDb"] == round(glue["makeupDb"], 1)


def bus_sums() -> dict[str, np.ndarray]:
    """What the bisect has to cope with: steady and dynamic material at different levels, the
    mean of whose blocks the compressor reduces by very different amounts per dB of threshold."""
    rng = np.random.default_rng(11)
    frames = 30 * SR
    steady = rng.standard_normal((frames, 2))
    swell = np.sin(np.linspace(0, 9 * np.pi, frames)) ** 2  # nine slow swells, 25 dB deep
    groove_ = groove(BAR_PATTERN, BPM, 11, total_sec=30, seed=4).astype("float64")
    return {
        "noise at -30 dBFS": 0.0316 * steady,
        "noise at -20 dBFS": 0.1 * steady,
        "noise at -10 dBFS": 0.316 * steady,
        "swelling noise": 0.5 * swell[:, None] * steady + 0.003 * steady,
        "groove": 0.9 * groove_ + 0.01 * steady,
        "quiet then loud": np.concatenate(
            [0.02 * steady[: frames // 2], 0.5 * steady[frames // 2 :]]
        ),
    }


@pytest.mark.parametrize("name", list(bus_sums()))
def test_the_bisect_reaches_1_5_db_within_12_iterations(name: str) -> None:
    x = bus_sums()[name].astype("float32")
    glue = bus(["a"])["glue"]
    fit = hybrid_auto_match.glue_fit(x, glue)

    assert fit.iterations <= 12
    assert -40 <= fit.thresholdDb <= 0
    wet = hybrid_bus.glue(x, {**glue, "thresholdDb": fit.thresholdDb, "makeupDb": 0, "mixPct": 100})
    assert mean_reduction_db(x, wet) == pytest.approx(1.5, abs=0.1)
    assert fit.reductionDb == pytest.approx(mean_reduction_db(x, wet), abs=0.01)


def test_a_signal_too_quiet_to_be_compressed_is_reported_not_forced() -> None:
    x = (1e-3 * np.random.default_rng(1).standard_normal((10 * SR, 2))).astype(
        "float32"
    )  # -60 dBFS
    fit = hybrid_auto_match.glue_fit(x, bus(["a"])["glue"])
    assert fit.reductionDb < 0.1 and fit.thresholdDb == -40 and fit.iterations <= 12
    assert fit.reached is False


def test_the_loudest_30_s_window_of_the_source_is_the_one_picked() -> None:
    quiet = lambda s: 0.01 * np.random.default_rng(s).standard_normal((SR * 40, 2))  # noqa: E731
    source = np.concatenate([quiet(1), 0.3 * quiet(2) * 100, quiet(3)]).astype("float32")  # 40-80 s
    start = hybrid_auto_match.loudest_window(source)
    assert 40 <= start / SR <= 50  # loud from 40 s to 80 s: any 30 s inside it
    short = source[: 10 * SR]
    assert hybrid_auto_match.loudest_window(short) == 0


def test_a_silent_project_gets_no_glue_values_and_a_warning(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=30)
    # Nothing is heard in the bus: the loop's own mute is not part of a match, its fader is.
    doc["tracks"][0]["mute"], doc["tracks"][2]["faderDb"] = True, None
    result = match(doc, tmp_path)
    assert not [p for p in result["patch"] if p.startswith("/hybridBus/glue/")]
    assert "glue-unavailable" in result["record"]["warnings"]


@pytest.mark.parametrize("flags", [{"mute": True}, {"solo": True}])
def test_the_loops_mute_and_solo_do_not_change_what_a_match_finds(
    tmp_path: Path, flags: dict[str, bool]
) -> None:
    """They are not in `inputsHash`, so a match may not depend on them (steps 7 and 5b)."""
    doc = fixture(tmp_path, seconds=30)
    heard = match(doc, tmp_path)
    doc["tracks"][2].update(flags)
    assert values_of(match(doc, tmp_path)) == values_of(heard)


def test_a_touched_threshold_stays_and_the_makeup_follows_it(tmp_path: Path) -> None:
    doc = fixture(tmp_path, seconds=30)
    doc["hybridBus"]["glue"]["thresholdDb"] = -12.0
    doc["hybridBus"]["touched"] = ["/hybridBus/glue/thresholdDb"]
    patch = match(doc, tmp_path)["patch"]
    assert "/hybridBus/glue/thresholdDb" not in patch
    free = match(fixture(tmp_path, seconds=30), tmp_path)["patch"]
    assert patch["/hybridBus/glue/makeupDb"] < free["/hybridBus/glue/makeupDb"]  # -12 dB: less


# --- Performance --------------------------------------------------------------------------------


SAT = {"enabled": True, "driveDb": 1.5, "mixPct": 20}


@pytest.mark.parametrize("sat_on", [[KEY], ["no_drums", KEY]], ids=["loop", "both"])
def test_a_4_minute_synthetic_track_is_matched_in_5_seconds(
    tmp_path: Path, sat_on: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    """With Sat on, the case that is slow: its filters run at 4x the rate."""
    doc = fixture(tmp_path, seconds=240)
    doc["hybridBus"]["inserts"] = {member: {"sat": dict(SAT)} for member in sat_on}
    started = time.perf_counter()
    result = match(doc, tmp_path)
    elapsed = time.perf_counter() - started
    assert result["patch"][f"/tracks/{KEY}/offsetSec"] == pytest.approx(TRUE_LAG, abs=0.002)
    with capsys.disabled():
        print(f"\nAuto-Match, Sat on {sat_on}: {elapsed:.1f} s (limit 5 s)")
    # The limit is for the developer's Mac. GitHub's shared runners are slower, so there only the
    # result above is checked.
    if os.environ.get("GITHUB_ACTIONS") != "true":
        assert elapsed <= 5.0, f"{elapsed:.1f} s"


def test_the_second_glue_fit_renders_only_the_key_track_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The trim of step 5b moves the key track's gain and nothing else, so the other members' output
    is reused; and the sum made of it is the one a whole new render gives."""
    rendered_ids: list[str] = []
    fitted: list[np.ndarray] = []
    member, fit = hybrid_bus.member, hybrid_auto_match._fit_glue

    def spy_member(x: np.ndarray, bus: dict[str, Any], track_id: str, *rest: Any) -> np.ndarray:
        rendered_ids.append(track_id)
        return member(x, bus, track_id, *rest)

    def spy_fit(patch: Any, work: dict[str, Any], summed: np.ndarray, *rest: Any) -> list[str]:
        fitted.append(summed)
        works.append(copy.deepcopy(work))
        return fit(patch, work, summed, *rest)

    works: list[dict[str, Any]] = []
    monkeypatch.setattr(hybrid_bus, "member", spy_member)
    monkeypatch.setattr(hybrid_auto_match, "_fit_glue", spy_fit)
    doc = fixture(tmp_path, seconds=12)
    doc["hybridBus"]["inserts"]["no_drums"] = {"sat": dict(SAT)}
    match(doc, tmp_path)
    assert sorted(rendered_ids) == sorted(["no_drums", KEY, KEY])
    assert len(fitted) == 2
    outputs = hybrid_auto_match._members(tmp_path, works[1], 0, len(fitted[1]), KEY)
    whole = hybrid_auto_match._bus_sum(outputs, works[1]["hybridBus"], len(fitted[1]), KEY)
    np.testing.assert_array_equal(fitted[1], whole.total)


def test_the_glue_fit_is_the_plain_bisect(monkeypatch: pytest.MonkeyPatch) -> None:
    """Thresholds are measured several at a time, but the ones that count are those a bisect that
    tries one at a time would try."""
    reduction = hybrid_auto_match.reduction_db
    x = pad(6, seed=9) * 4
    glue = bus(["a"])["glue"]
    for low, high in [(-40.0, 0.0), (-21.3, -19.3), (-3.0, -1.0)]:
        a, b, tried = low, high, []
        for _ in range(12):
            threshold = round((a + b) / 2, 1)
            tried.append((abs((got := reduction(x, glue, threshold)) - 1.5), threshold, got))
            if tried[-1][0] <= 0.1 or b - a <= 0.1:
                break
            a, b = (threshold, b) if got > 1.5 else (a, threshold)
        error, threshold, got = min(reversed(tried), key=lambda t: t[0])
        assert hybrid_auto_match.glue_fit(x, glue, (low, high)) == (
            threshold,
            got,
            len(tried),
            error <= 0.1,
        )


# --- Progress -----------------------------------------------------------------------------------


def test_progress_runs_through_aligning_analyzing_and_glue(tmp_path: Path) -> None:
    seen: list[dict[str, Any]] = []
    notify.set_sink(seen.append)
    notify.begin_request(7)
    try:
        match(fixture(tmp_path, seconds=12), tmp_path)
    finally:
        notify.set_sink(None)
    phases = [(m["params"]["phase"], m["params"]["fraction"]) for m in seen]
    assert [p for p, _ in phases] == ["aligning", "analyzing", "glue"]
    assert [f for _, f in phases] == sorted(f for _, f in phases)
    assert all(0 <= f <= 1 for _, f in phases)
