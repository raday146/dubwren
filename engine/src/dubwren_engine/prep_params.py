"""Apply a user's knob values to a Prep Preset (SPEC §4.8.4 `ExposedParam`).

`resolve_preset` returns the "resolvedPreset" that is hashed, compiled and snapshotted into
`prep.json`. Knobs the caller leaves out take their `default`. Nothing is clamped: an unknown
knob, a wrong type, an out-of-range value or a result that fails validation is an error.
"""

import copy
from typing import Any

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_preset import validate_preset


def _bad_params(message: str) -> RpcError:
    return RpcError(-32040, message, "E_PREP_BAD_PARAMS")


def _check_value(name: str, knob: dict[str, Any], value: Any) -> None:
    kind = knob["kind"]
    if kind == "boolean":
        ok = isinstance(value, bool)
    elif kind == "enum":
        ok = isinstance(value, str) and value in knob.get("options", [])
    else:
        ok = isinstance(value, int | float) and not isinstance(value, bool)
        ok = ok and knob.get("min", value) <= value <= knob.get("max", value)
    if not ok:
        raise _bad_params(f"Knob {name!r} cannot be set to {value!r}.")


def _child(node: Any, token: str, pointer: str) -> Any:
    try:
        return node[int(token)] if isinstance(node, list) else node[token]
    except (KeyError, IndexError, ValueError, TypeError) as exc:
        raise _bad_params(f"Knob target {pointer!r} does not exist.") from exc


def _set_pointer(root: Any, pointer: str, value: Any) -> None:
    """RFC 6901 set. The parent must exist (an object may gain a key such as `enabled`; an array
    never grows)."""
    if not pointer.startswith("/"):
        raise _bad_params(f"Knob target {pointer!r} is not a JSON Pointer.")
    tokens = [t.replace("~1", "/").replace("~0", "~") for t in pointer[1:].split("/")]
    parent = root
    for token in tokens[:-1]:
        parent = _child(parent, token, pointer)
    key = tokens[-1]
    if isinstance(parent, list):
        _child(parent, key, pointer)
        parent[int(key)] = value
    elif isinstance(parent, dict):
        parent[key] = value
    else:
        raise _bad_params(f"Knob target {pointer!r} does not exist.")


def _target_value(knob: dict[str, Any], value: Any, target: dict[str, Any]) -> Any:
    mapping = target.get("map")
    if knob["kind"] != "number" or not mapping:
        return value
    return value * mapping.get("mul", 1) + mapping.get("add", 0)


def _validated(preset: Any) -> None:
    result = validate_preset(preset)
    if not result["ok"]:
        first = result["errors"][0]
        raise RpcError(-32041, f"{first['path']}: {first['message']}", "E_PREP_BAD_PRESET")


def resolve_preset(preset: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
    """A validated deep copy of `preset` with every knob (given or default) applied."""
    _validated(preset)
    knobs: dict[str, Any] = preset.get("params") or {}
    if unknown := sorted(set(params) - set(knobs)):
        raise _bad_params(f"Unknown knob {unknown[0]!r}.")
    resolved = copy.deepcopy(preset)
    for name, knob in knobs.items():
        value = params.get(name, knob.get("default"))
        _check_value(name, knob, value)
        for target in knob["targets"]:
            _set_pointer(resolved, target["pointer"], _target_value(knob, value, target))
    _validated(resolved)
    return resolved
