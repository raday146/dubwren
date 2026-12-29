"""`prep.plan` (SPEC §4.8.5): what a prep run needs, and what is already done.

A pure function of the project folder (read only), the Prep Preset, the knob values and the
quality. It never writes, never spawns Demucs and imports no numpy. Reuse rules:
- speed controls the user set (`overlap`, `shifts`) rule out stems made with other values;
- the stems the project already uses come first;
- `models` is the splitting adapter's standard and high model: a `standard` request may reuse stems
  of either, a `high` request only the high one; any other model's stems (a 6-stem separation from
  an older version, whose `other` differs) are never reused;
- a prepped output is cached when its `prep/<id>@<version>-<hash8>/` folder holds a `prep.json`
  with the same full hash and every listed file. The hash covers compilerVersion and the ffmpeg
  version, so a compiler or ffmpeg change names a different folder and nothing is reused.
"""

import json
import math
import re
from pathlib import Path
from typing import Any

from dubwren_engine.errors import RpcError
from dubwren_engine.prep_compile import COMPILER_VERSION
from dubwren_engine.prep_params import resolve_preset
from dubwren_engine.prep_preset import preset_hash

STEMS_4 = ("drums", "bass", "vocals", "other")
_QUALITIES = ("standard", "high")

# Rough cost model (S5, see engine/README.md): seconds per 4 minutes of audio on an M-class Mac.
_COPY_SEC, _SATURATE_SEC, _DERIVE_SEC, _PARALLEL = 0.4, 4.5, 0.5, 2


def _bad_preset(message: str) -> RpcError:
    return RpcError(-32041, message, "E_PREP_BAD_PRESET")


def folder_name(resolved: dict[str, Any], preset_hash_hex: str) -> str:
    """`<presetId>@<version>-<presetHash[0:8]>` (§4.8.3)."""
    return f"{resolved['id']}@{resolved['version']}-{preset_hash_hex[:8]}"


def output_file(stem: str, role: str) -> str:
    """`no_drums.wav` for a main output, `drums.guide.wav` for a guide."""
    return f"{stem}.wav" if role == "main" else f"{stem}.{role}.wav"


def listed_file(entry: str | dict[str, Any]) -> str:
    """The file name of a `prep.json` `files` entry (a bare string before schemaVersion 2)."""
    return entry if isinstance(entry, str) else entry["file"]


def cached_prep_dir(prep_root: Path, resolved: dict[str, Any], hash_hex: str) -> Path | None:
    """The finished prep folder for this hash, or None when absent, unreadable or incomplete."""
    folder = prep_root / folder_name(resolved, hash_hex)
    try:
        meta = json.loads((folder / "prep.json").read_text())
        ok = meta["presetHash"] == hash_hex and all(
            (folder / listed_file(f)).is_file() for f in meta["files"]
        )
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return folder if ok else None


def _check_structure(resolved: dict[str, Any], model_stems: tuple[str, ...]) -> None:
    needs = resolved["separation"]["needs"]
    if unknown := [s for s in needs if s not in model_stems]:
        raise _bad_preset(f"{resolved['separation']['model']} does not make {unknown[0]}.")
    derived = {d["name"]: d for d in resolved.get("derive") or []}
    for d in derived.values():
        gone = d["name"].removeprefix("no_")
        if d["method"] == "minus" and gone not in needs:
            raise _bad_preset(f"derive {d['name']} by minus needs {gone} in separation.needs.")
    for out in resolved["outputs"]:
        if out["stem"] not in needs and out["stem"] not in derived:
            raise _bad_preset(f"output {out['stem']} is neither needed nor derived.")


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _separations(project: Path, source_sha: str | None) -> list[tuple[Path, dict[str, Any]]]:
    """Complete separations of this source, sorted by folder name."""
    found = []
    for folder in sorted((project / "stems").glob("*/")):
        record = _read_json(folder / "separation.json")
        if record is None or not isinstance(record.get("stems"), list):
            continue
        if source_sha and not str(record.get("key", "")).startswith(f"{source_sha}|"):
            continue
        if all((folder / f"{s}.wav").is_file() for s in record["stems"]):
            found.append((folder, record))
    return found


def _speed(record: dict[str, Any]) -> dict[str, float] | None:
    """`overlap` and `shifts` out of the record's flags; None for a record without them."""
    found = dict(re.findall(r"(overlap|shifts)=([0-9.]+)", str(record.get("flags", ""))))
    if len(found) != 2:
        return None
    return {"overlap": float(found["overlap"]), "shifts": int(found["shifts"])}


def _made_with(record: dict[str, Any], advanced: dict[str, Any]) -> bool:
    """Whether every speed control the user set is what made these stems."""
    speed = _speed(record) or {}
    return all(
        name in speed and math.isclose(speed[name], advanced[name], abs_tol=1e-6)
        for name in ("overlap", "shifts")
        if advanced.get(name) is not None
    )


def _used_folder(project: Path) -> str | None:
    """The `stems/<folder>` of the project's stem tracks (§4.5), or of the last prep run of a
    project from before there were documents (`prep-state.json`)."""
    document = _read_json(project / "project.json")
    if document is None:
        state = _read_json(project / "prep-state.json") or {}
        files = [out.get("raw") for out in state.get("outputs") or []]
    else:
        files = [t.get("file") for t in document.get("tracks") or [] if t.get("kind") == "stem"]
    for file in files:
        parts = Path(str(file or "")).parts
        if len(parts) == 3 and parts[0] == "stems":
            return parts[1]
    return None


def _pick_separation(
    candidates: list[tuple[Path, dict[str, Any]]], needs: list[str], accepted: tuple[str, ...]
) -> tuple[Path, dict[str, Any]] | None:
    """The first covering separation, preferring the earliest accepted model."""
    for model in accepted:
        for folder, record in candidates:
            if record.get("model") == model and set(needs) <= set(record["stems"]):
                return folder, record
    return None


def _has_saturate(output: dict[str, Any]) -> bool:
    return any(s["op"] == "saturate" and s.get("enabled") is not False for s in output["chain"])


def _estimate(resolved: dict[str, Any], todo: list[bool], derives: list[bool], dur: float) -> int:
    """Seconds for derive + prep (not separation); 0 when every output is cached."""
    if not any(todo):
        return 0
    scale = dur / 240
    costs = [
        (_COPY_SEC + (_SATURATE_SEC if _has_saturate(o) else 0)) * scale
        for o, needed in zip(resolved["outputs"], todo, strict=True)
        if needed
    ]
    derive = _DERIVE_SEC * scale * sum(derives)
    return math.ceil(sum(costs) / _PARALLEL + derive)


def plan(
    project: Path,
    preset: dict[str, Any],
    params: dict[str, Any],
    quality: str,
    ffmpeg_version: str,
    models: list[str],
    compiler_version: str = COMPILER_VERSION,
    advanced: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The PrepPlan of §4.8.5, plus `presetHash` and (on reuse) `stemsDir`."""
    if quality not in _QUALITIES:
        raise RpcError(-32042, f"Unknown quality {quality!r}.", "E_PREP_BAD_QUALITY")
    resolved = resolve_preset(preset, params)
    model = resolved["separation"]["model"]
    _check_structure(resolved, STEMS_4)
    needs = resolved["separation"]["needs"]
    source = _read_json(project / "source/source.json") or {}
    standard, high = models
    accepted = (high,) if quality == "high" else (standard, high)
    found = _separations(project, source.get("sha256"))
    used = _used_folder(project)
    in_use = [c for c in found if c[0].name == used]
    wanted = [c for c in found if _made_with(c[1], advanced or {})]
    hit = _pick_separation([c for c in in_use if c in wanted], needs, accepted) or _pick_separation(
        wanted, needs, accepted
    )
    current = in_use[0] if in_use else _pick_separation(found, needs, accepted)

    if hit:
        stems_dir, record = hit
        separation = {
            "action": "reuse", "stemsKey": record["key"], "model": record["model"],
            "stemsDir": str(stems_dir),
        }  # fmt: skip
        duration = float(record.get("durationSec") or 240)
    else:
        stems_dir = None
        run_model = high if quality == "high" else model
        separation = {
            "action": "run", "model": run_model, "stemCount": 4, "stemsKey": None,
        }  # fmt: skip
        duration = float(source.get("durationSec") or 240)

    if current and (speed := _speed(current[1])):
        separation["current"] = speed

    hash_hex = preset_hash(resolved, compiler_version, ffmpeg_version)
    derive = [
        {
            **d,
            "cached": bool(
                stems_dir and (stems_dir / "derived" / f"{d['name']}.{d['method']}.wav").is_file()
            ),
        }
        for d in resolved.get("derive") or []
    ]
    prepped = stems_dir and cached_prep_dir(stems_dir / "prep", resolved, hash_hex)
    outputs = [
        {
            "stem": o["stem"],
            "role": o["role"],
            "cached": bool(prepped and (prepped / output_file(o["stem"], o["role"])).is_file()),
        }
        for o in resolved["outputs"]
    ]
    todo = [not o["cached"] for o in outputs]
    return {
        "separation": separation,
        "derive": derive,
        "outputs": outputs,
        "presetHash": hash_hex,
        "estimatedSec": _estimate(resolved, todo, [not d["cached"] for d in derive], duration),
    }
