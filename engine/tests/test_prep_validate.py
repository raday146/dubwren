"""`prep.validate` through the JSON-RPC handler seam (SPEC §4.8.4 I1, I2; Appendix A.3)."""

import copy
from typing import Any

import pytest
from prep_fixtures import paths, valid_preset, validate

from dubwren_engine.handlers import handle


def test_valid_preset_is_accepted() -> None:
    assert validate(valid_preset()) == {"ok": True}


def test_unknown_op_is_rejected_with_the_path_of_the_op_field() -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][1] = {"op": "atempo", "tempo": 1.003}

    result = validate(preset)

    assert paths(result) == ["/outputs/0/chain/1/op"]
    assert all(e["message"] for e in result["errors"])


@pytest.mark.parametrize("op", ["asetrate", "aresample", "atempo", "amovie", "sendcmd", "resample"])
def test_time_changing_and_file_reading_ops_do_not_exist_in_the_vocabulary(op: str) -> None:
    """I1 and I3: the closed vocabulary has no speed, tempo, resample or file-reading ops."""
    preset = valid_preset()
    preset["outputs"][0]["chain"] = [{"op": op}]

    assert paths(validate(preset)) == ["/outputs/0/chain/0/op"]


def test_extra_field_on_an_op_is_rejected_with_its_path() -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][4]["speed"] = 1.003

    assert paths(validate(preset)) == ["/outputs/0/chain/4/speed"]


def test_extra_top_level_field_is_rejected_with_its_path() -> None:
    preset = valid_preset()
    preset["filter"] = "amovie=/etc/passwd"

    assert paths(validate(preset)) == ["/filter"]


def test_out_of_range_value_is_rejected_with_its_path_and_never_clamped() -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][4]["db"] = 12
    before = copy.deepcopy(preset)

    result = validate(preset)

    assert paths(result) == ["/outputs/0/chain/4/db"]
    assert preset == before


# (op, field, minimum, maximum): the ranges of the SPEC §4.8.6 table.
RANGES = [
    ("highpass", "freqHz", 20, 1000),
    ("lowpass", "freqHz", 1000, 20000),
    ("shelf", "freqHz", 20, 16000),
    ("shelf", "gainDb", -6, 6),
    ("peq", "freqHz", 20, 16000),
    ("peq", "q", 0.3, 4),
    ("peq", "gainDb", -6, 6),
    ("gain", "db", -24, 6),
    ("saturate", "driveDb", 0, 9),
    ("saturate", "mixPct", 0, 100),
    ("monoBass", "belowHz", 60, 200),
    ("width", "pct", 0, 150),
    ("tapeWobble", "wowCents", 0, 6),
    ("tapeWobble", "wowHz", 0.3, 1),
]


def with_value(op: str, field: str, value: Any) -> dict[str, Any]:
    preset = valid_preset()
    chain = preset["outputs"][0]["chain"]
    index = next(i for i, step in enumerate(chain) if step["op"] == op)
    chain[index][field] = value
    return preset


@pytest.mark.parametrize(("op", "field", "low", "high"), RANGES)
def test_range_bounds_are_inclusive_and_values_just_outside_are_rejected(
    op: str, field: str, low: float, high: float
) -> None:
    for inside in (low, high):
        assert validate(with_value(op, field, inside)) == {"ok": True}
    for outside in (low - 0.001, high + 0.001):
        result = validate(with_value(op, field, outside))
        assert len(paths(result)) == 1 and paths(result)[0].endswith(f"/chain/{_index(op)}/{field}")


def _index(op: str) -> int:
    return [step["op"] for step in valid_preset()["outputs"][0]["chain"]].index(op)


@pytest.mark.parametrize("bad", ["12", True, None, [12]])
def test_wrong_type_is_rejected_not_coerced(bad: Any) -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][4]["db"] = bad

    assert paths(validate(preset)) == ["/outputs/0/chain/4/db"]


def test_slope_must_be_12_or_24() -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][0]["slope"] = 18

    assert paths(validate(preset)) == ["/outputs/0/chain/0/slope"]


def test_all_errors_are_reported_not_just_the_first() -> None:
    preset = valid_preset()
    preset["outputs"][0]["chain"][4]["db"] = 99
    preset["outputs"][0]["chain"][5]["mixPct"] = -1

    assert sorted(paths(validate(preset))) == [
        "/outputs/0/chain/4/db",
        "/outputs/0/chain/5/mixPct",
    ]


def test_bad_id_and_version_are_rejected() -> None:
    preset = valid_preset()
    preset["id"] = "Drum Replace"
    preset["version"] = "1.0"

    assert sorted(paths(validate(preset))) == ["/id", "/version"]


def test_document_that_is_not_an_object_is_rejected_at_the_root() -> None:
    assert paths(validate([1, 2])) == [""]


def test_not_a_number_is_rejected() -> None:
    preset = valid_preset()
    preset["stemLink"]["maxPeakDbfs"] = float("nan")

    assert paths(validate(preset)) == ["/stemLink/maxPeakDbfs"]


def test_missing_preset_param_is_an_invalid_params_error() -> None:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": "prep.validate", "params": {}})

    assert response is not None and response["error"]["code"] == -32602
