"""Custom Prep Presets (SPEC §4.8.12): one pretty-printed JSON file per preset in the app's
`presets/` folder (`DUBWREN_PRESETS_DIR`, set by core from `DUBWREN_APP_DIR` / the app data dir).

A custom preset is a full snapshot of a built-in parent with changed values. `list_custom` checks
every file on every call (schema, ranges, and the I6 structure lock against the parent); a file
that fails is reported with its reason and never applied. Writes are atomic.
"""

import json
import math
import os
import re
from pathlib import Path
from typing import Any

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_builtins import built_in_presets
from dubwren_engine.prep_params import resolve_preset
from dubwren_engine.prep_preset import PrepError, validate_preset

PRESETS_DIR_VAR = "DUBWREN_PRESETS_DIR"
_ID = re.compile(r"^custom-[a-z0-9]+(-[a-z0-9]+)*$")
_STEP = re.compile(r"^/outputs/(\d+)/chain/(\d+)/([A-Za-z]+)$")
_MAX_SLUG = 48


def _bad(message: str, code: str = "E_PREP_BAD_PARAMS") -> RpcError:
    return RpcError(-32040, message, code)


def presets_dir() -> Path | None:
    value = os.environ.get(PRESETS_DIR_VAR)
    return Path(value) if value else None


def _need_dir() -> Path:
    if (d := presets_dir()) is None:
        raise _bad("Custom Prep Presets have no folder to live in.", "E_PREP_NO_FOLDER")
    return d


def _reason(error: PrepError) -> str:
    return f"{error['path']}: {error['message']}"


def _parent_of(doc: dict[str, Any]) -> dict[str, Any] | None:
    based_on = doc.get("basedOn")
    wanted = based_on.get("id") if isinstance(based_on, dict) else None
    # ponytail: one version of each built-in ships, so the parent is looked up by id; keep older
    # versions bundled and match basedOn.version once a built-in's structure changes (ADR 0019).
    return next((p for p in built_in_presets() if p["id"] == wanted), None)


def _check(doc: Any, file_id: str) -> str | None:
    """Why `doc` cannot be used as the custom preset `file_id`, or None when it is fine."""
    if not isinstance(doc, dict):
        return "The file is not a Prep Preset."
    if doc.get("id") != file_id or not _ID.match(file_id):
        return "/id: must be custom-<name> and match the file name"
    if doc.get("builtIn") is not False:
        return "/builtIn: must be false"
    if (parent := _parent_of(doc)) is None:
        return "/basedOn: the parent Prep Preset is not available"
    result = validate_preset(doc, parent)
    if not result["ok"]:
        return _reason(result["errors"][0])
    try:
        resolve_preset(doc, {})  # knob defaults and targets must apply cleanly
    except RpcError as exc:
        return exc.message
    return None


def _read(file: Path) -> tuple[dict[str, Any] | None, str | None]:
    try:
        doc = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return None, f"Could not read the file: {exc}"
    reason = _check(doc, file.stem)
    return (doc, None) if reason is None else (None, reason)


def scan_custom() -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """(valid custom presets by name, failures {file, path, reason})."""
    folder = presets_dir()
    presets: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    for file in sorted(folder.glob("*.json")) if folder and folder.is_dir() else []:
        doc, reason = _read(file)
        if doc is not None:
            presets.append(doc)
        else:
            failed.append({"file": file.name, "path": str(file), "reason": reason or ""})
    presets.sort(key=lambda p: (p["name"].casefold(), p["id"]))
    return presets, failed


def list_all() -> list[dict[str, Any]]:
    """The cards: built-ins (Raw Stems first), then the valid custom presets."""
    return [*built_in_presets(), *scan_custom()[0]]


def _write(folder: Path, doc: dict[str, Any]) -> None:
    """Atomic: write a sibling temp file, fsync, rename over the target."""
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / f".{doc['id']}.partial"
    with tmp.open("w", encoding="utf-8") as f:
        f.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(folder / f"{doc['id']}.json")


def _slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:_MAX_SLUG].strip("-")
    if not slug:
        raise _bad("Give the Prep Preset a name with at least one letter or digit.")
    return slug


def _bump_patch(version: Any) -> str:
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)", version if isinstance(version, str) else "")
    return f"{m[1]}.{m[2]}.{int(m[3]) + 1}" if m else "1.0.0"


def _step_target(doc: dict[str, Any], pointer: str) -> tuple[dict[str, Any], str]:
    m = _STEP.match(pointer)
    if not m:
        raise _bad(f"{pointer}: only the settings of a step can be changed.")
    i, j, field = int(m[1]), int(m[2]), m[3]
    outputs, chain = doc["outputs"], None
    if i < len(outputs):
        chain = outputs[i]["chain"]
    if chain is None or j >= len(chain):
        raise _bad(f"{pointer}: there is no such step.")
    if field == "op" or (field != "enabled" and field not in chain[j]):
        raise _bad(f"{pointer}: this setting cannot be changed.")
    return chain[j], field


def _get(doc: Any, pointer: str) -> Any:
    for token in pointer[1:].split("/"):
        token = token.replace("~1", "/").replace("~0", "~")
        if isinstance(doc, list):
            doc = doc[int(token)]
        else:
            doc = doc.get(token, True) if token == "enabled" else doc[token]
    return doc


def _knob_default(knob: dict[str, Any], doc: dict[str, Any]) -> Any:
    """The knob value that reproduces every field it drives, or None if there is none."""
    first = _get(doc, knob["targets"][0]["pointer"])
    if knob["kind"] == "number":
        m = knob["targets"][0].get("map") or {}
        mul = m.get("mul", 1)
        if mul == 0 or isinstance(first, bool) or not isinstance(first, int | float):
            return None
        value: Any = round((first - m.get("add", 0)) / mul, 12)
        if not knob.get("min", value) <= value <= knob.get("max", value):
            return None
    else:
        value = first
        if knob["kind"] == "enum" and value not in knob.get("options", []):
            return None
    for t in knob["targets"]:
        want = value
        if knob["kind"] == "number":
            m = t.get("map") or {}
            want = value * m.get("mul", 1) + m.get("add", 0)
        got = _get(doc, t["pointer"])
        if isinstance(want, float) or isinstance(got, float):
            if not math.isclose(want, got, abs_tol=1e-9):
                return None
        elif want != got:
            return None
    return value


def _snapshot(base: dict[str, Any], values: Any) -> dict[str, Any]:
    if not isinstance(values, dict):
        raise _bad("The values must be {params, steps}.")
    params, steps = values.get("params") or {}, values.get("steps") or {}
    if not isinstance(params, dict) or not isinstance(steps, dict):
        raise _bad("The values must be {params, steps}.")
    doc = resolve_preset(base, params)  # applies the knobs onto a copy of the base
    knobs: dict[str, Any] = doc.get("params") or {}
    for name, knob in knobs.items():
        knob["default"] = params.get(name, knob["default"])  # the current values become defaults
    for pointer, value in steps.items():
        step, field = _step_target(doc, pointer)
        step[field] = value
    for name in [n for n, k in knobs.items() if any(t["pointer"] in steps for t in k["targets"])]:
        default = _knob_default(knobs[name], doc)
        if default is None:
            del knobs[name]  # a knob that cannot hold the step value would overwrite it
        else:
            knobs[name]["default"] = default
    if not knobs:
        doc.pop("params", None)
    return doc


def _target(folder: Path, name: str, overwrite: bool) -> tuple[str, str]:
    """(id, version) to save `name` under: same name -> same id, patch bumped (after consent)."""
    base, n = f"custom-{_slug(name)}", 1
    while True:
        preset_id = base if n == 1 else f"{base}-{n}"
        file = folder / f"{preset_id}.json"
        if not file.exists():
            return preset_id, "1.0.0"
        try:
            existing = json.loads(file.read_text(encoding="utf-8"))
            same = str(existing["name"]).casefold() == name.casefold()
        except (OSError, ValueError, KeyError, TypeError):
            existing, same = {}, False
        if same:
            if not overwrite:
                raise _bad(f"A Prep Preset named {name!r} already exists.", "E_PREP_EXISTS")
            return preset_id, _bump_patch(existing.get("version"))
        n += 1


def save_custom(base_id: str, name: str, values: Any, overwrite: bool = False) -> dict[str, Any]:
    folder = _need_dir()
    name = name.strip()
    base = next((p for p in list_all() if p["id"] == base_id), None)
    if base is None:
        raise _bad(f"Unknown Prep Preset {base_id!r}.")
    doc = _snapshot(base, values)
    parent = base.get("basedOn") or {"id": base["id"], "version": base["version"]}
    doc["id"], doc["version"] = _target(folder, name, overwrite)
    doc.update(name=name, builtIn=False, basedOn=dict(parent))
    result = validate_preset(doc, _parent_of(doc))
    if not result["ok"]:
        raise RpcError(-32041, _reason(result["errors"][0]), "E_PREP_BAD_PRESET")
    doc = resolve_preset(doc, {})  # idempotent; makes the file equal to what a reload resolves
    _write(folder, doc)
    return doc


def _existing(preset_id: Any) -> Path:
    if not isinstance(preset_id, str) or not _ID.match(preset_id):
        raise _bad(f"{preset_id!r} is not a custom Prep Preset.")
    file = _need_dir() / f"{preset_id}.json"
    if not file.is_file():
        raise _bad(f"There is no custom Prep Preset {preset_id!r}.")
    return file


def _name_of(file: Path) -> str | None:
    """The casefolded display name in a preset file, or None when it cannot be read."""
    try:
        return str(json.loads(file.read_text(encoding="utf-8"))["name"]).casefold()
    except (OSError, ValueError, KeyError, TypeError):
        return None


def rename_custom(preset_id: str, name: str) -> None:
    file = _existing(preset_id)
    doc, reason = _read(file)
    if doc is None:
        raise _bad(f"This Prep Preset can't be renamed: {reason}")
    if not name.strip():
        raise _bad("Give the Prep Preset a name.")
    name = name.strip()
    for other in file.parent.glob("*.json"):
        if other != file and _name_of(other) == name.casefold():
            raise _bad(f"A Prep Preset named {name!r} already exists.", "E_PREP_EXISTS")
    doc["name"] = name
    _write(file.parent, doc)


def delete_custom(preset_id: str) -> None:
    """Removes the preset file only; prepped files live in each project's cache and stay."""
    _existing(preset_id).unlink()
