"""Prep Preset validation (SPEC §4.8.4, Appendix A.3 `prep.validate`).

Schema, ranges and extra-field rejection (I2) come from the Pydantic models generated from
contracts/prep-preset.schema.json. The vocabulary has no resampling, tempo or speed op, so a
preset that validates cannot change length or timing (I1). Values are never clamped: anything
out of range is reported with the RFC 6901 pointer of the offending field.
"""

import hashlib
import json
import math
from typing import Any, TypedDict

import rfc8785
from pydantic import ValidationError

from dubwren_engine.prep_preset_models import PrepPreset


class PrepError(TypedDict):
    path: str
    message: str


def _escape(segment: str | int) -> str:
    return str(segment).replace("~", "~0").replace("/", "~1")


def pointer(loc: tuple[str | int, ...], instance: Any) -> str:
    """Pydantic loc -> JSON pointer. Drops the union-tag segment Pydantic inserts after an op."""
    parts: list[str] = []
    node = instance
    for seg in loc:
        if isinstance(node, dict) and seg not in node and node.get("op") == seg:
            continue
        parts.append(_escape(seg))
        if isinstance(node, dict) and seg in node:
            node = node[seg]
        elif isinstance(node, list) and isinstance(seg, int) and seg < len(node):
            node = node[seg]
        else:
            node = None
    return "".join(f"/{p}" for p in parts)


def non_finite(node: Any, path: str = "") -> list[PrepError]:
    """JSON has no NaN/Infinity; Python's parser lets them through, so reject them here."""
    if isinstance(node, float) and not math.isfinite(node):
        return [{"path": path, "message": "Input should be a finite number"}]
    items: list[tuple[str, Any]] = []
    if isinstance(node, dict):
        items = [(f"{path}/{_escape(k)}", v) for k, v in node.items()]
    elif isinstance(node, list):
        items = [(f"{path}/{i}", v) for i, v in enumerate(node)]
    return [e for p, v in items for e in non_finite(v, p)]


def schema_errors(preset: Any) -> list[PrepError]:
    if errors := non_finite(preset):
        return errors
    try:
        # JSON mode + strict: no coercion ("12" or true are not numbers), as in JSON Schema.
        PrepPreset.model_validate_json(json.dumps(preset), strict=True)
    except ValidationError as exc:
        return [
            {
                "path": pointer(e["loc"], preset)
                + ("/op" if e["type"].startswith("union_tag") else ""),
                "message": e["msg"],
            }
            for e in exc.errors()
        ]
    return []


def _dicts(value: Any) -> list[dict[str, Any]]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _op_names(output: dict[str, Any]) -> list[Any]:
    return [step.get("op") for step in _dicts(output.get("chain"))]


def _lock_output(i: int, child: dict[str, Any], parent: dict[str, Any]) -> list[PrepError]:
    base = f"/outputs/{i}"
    errors: list[PrepError] = []
    for key in ("stem", "role"):
        if child.get(key) != parent.get(key):
            errors.append({"path": f"{base}/{key}", "message": f"{key} must match the parent"})
    child_ops, parent_ops = _op_names(child), _op_names(parent)
    if len(child_ops) != len(parent_ops):
        errors.append({"path": f"{base}/chain", "message": "steps cannot be added or removed"})
    else:
        errors += [
            {
                "path": f"{base}/chain/{j}/op",
                "message": f"step must stay {want!r} (order is locked)",
            }
            for j, (got, want) in enumerate(zip(child_ops, parent_ops, strict=True))
            if got != want
        ]
    return errors


def structure_lock_errors(child: dict[str, Any], parent: dict[str, Any]) -> list[PrepError]:
    """I6: same separation, derive names, outputs (stem, role) and op types in the same order."""
    errors: list[PrepError] = []
    if child.get("separation") != parent.get("separation"):
        errors.append({"path": "/separation", "message": "separation must match the parent"})
    names = [d.get("name") for d in _dicts(child.get("derive"))]
    if names != [d.get("name") for d in _dicts(parent.get("derive"))]:
        errors.append({"path": "/derive", "message": "derive names must match the parent"})
    child_outputs, parent_outputs = _dicts(child.get("outputs")), _dicts(parent.get("outputs"))
    if len(child_outputs) != len(parent_outputs):
        errors.append({"path": "/outputs", "message": "outputs cannot be added or removed"})
        return errors
    for i, (c, p) in enumerate(zip(child_outputs, parent_outputs, strict=True)):
        errors += _lock_output(i, c, p)
    return errors


def validate_preset(preset: Any, parent: Any = None) -> dict[str, Any]:
    errors = schema_errors(preset)
    if parent is not None:
        parent_errors = schema_errors(parent)
        errors += [{**e, "path": f"/parent{e['path']}"} for e in parent_errors]
        if not parent_errors and isinstance(preset, dict):
            errors += structure_lock_errors(preset, parent)
    return {"ok": True} if not errors else {"ok": False, "errors": errors}


def preset_hash(resolved_preset: Any, compiler_version: str, ffmpeg_version: str) -> str:
    """sha256(JCS(resolvedPreset) + compilerVersion + ffmpegVersion) as hex (SPEC §4.8.4)."""
    text = rfc8785.dumps(resolved_preset) + compiler_version.encode() + ffmpeg_version.encode()
    return hashlib.sha256(text).hexdigest()
