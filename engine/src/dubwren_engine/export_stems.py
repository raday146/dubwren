"""`export.stems` (SPEC §4.8.9): write prepped (and optionally raw) stems as clean WAVs.

Reads a finished prep folder (`stems/<key>/prep/<id>@<version>-<hash8>/`, §4.8.3), writes the
chosen files with the clean WAV writer (§4.7.5) into `renders/exports/stems/<exportName>/` and
drops a local `stems.export-manifest.json` beside them. The manifest is never embedded in audio.
Everything is written into a scratch folder first and renamed into place, so a failed export
leaves nothing behind.
"""

import json
import os
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import soundfile as sf
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from dubwren_engine import notify
from dubwren_engine.errors import RpcError
from dubwren_engine.wav_writer import resample, write_wav

MANIFEST_NAME = "stems.export-manifest.json"
DEFAULT_TEMPLATE = "{project}_{stem}_{preset}.wav"
_TOKENS = {"project", "stem", "preset"}
_UNSAFE = re.compile(r'[/\\:*?"<>|\x00-\x1f]')


class StemExportSettings(BaseModel):
    """`settings` of `export_stems` (A.1); `outputs` are track ids (`no_drums`, `drums.guide`)."""

    model_config = ConfigDict(extra="forbid")

    project: str
    outputs: list[str] = Field(default_factory=list)
    includeRaw: bool = False
    format: Literal["pcm24", "float32"] = "pcm24"
    sampleRate: Literal["source", 44100, 48000] = "source"
    template: str = DEFAULT_TEMPLATE
    exportName: str | None = None


def _fail(code: str, message: str) -> RpcError:
    return RpcError(-32050, message, f"E_EXPORT_{code}")


def _settings(raw: dict[str, Any]) -> StemExportSettings:
    try:
        return StemExportSettings.model_validate(raw)
    except ValidationError as exc:
        first = exc.errors()[0]
        where = ".".join(str(p) for p in first["loc"])
        raise _fail("BAD_SETTINGS", f"Export settings: {where}: {first['msg']}") from exc


def _safe(text: str, fallback: str) -> str:
    """A file-name piece: no separators or reserved characters, no leading dot."""
    return _UNSAFE.sub("_", text).lstrip(".").strip() or fallback


def _check_template(template: str) -> str:
    """The template with `.wav` ensured; refuses unknown tokens, paths and a missing `{stem}`."""
    names = set(re.findall(r"\{(\w*)\}", template))
    literal = re.sub(r"\{\w*\}", "", template)
    if not template.strip() or names - _TOKENS or "{stem}" not in template:
        raise _fail(
            "BAD_TEMPLATE",
            "The file name needs {stem} and may only use {project}, {stem} and {preset}.",
        )
    if _UNSAFE.search(literal) or "{" in literal or "}" in literal:
        raise _fail("BAD_TEMPLATE", "The file name cannot contain / \\ : or other path characters.")
    return template if template.lower().endswith(".wav") else f"{template}.wav"


def _check_export_name(name: str | None) -> str | None:
    if name is None:
        return None
    if not name.strip() or name != _safe(name, "") or name != name.strip():
        raise _fail("BAD_NAME", "The export folder name cannot be empty or contain / \\ : .")
    return name


def _file_name(template: str, project: str, stem: str, preset: str) -> str:
    return (
        template.replace("{project}", _safe(project, "project"))
        .replace("{stem}", stem)
        .replace("{preset}", _safe(preset, "preset"))
    )


def _read_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _prep_meta(project: Path, prep_dir: Path) -> dict[str, Any]:
    inside = prep_dir.resolve().is_relative_to(project.resolve())
    meta = _read_json(prep_dir / "prep.json") if inside else None
    if meta is None or "preset" not in meta:
        raise _fail("BAD_PREP", "This project has no finished prep to export.")
    return meta


def _entries(
    cfg: StemExportSettings, template: str, meta: dict[str, Any], prep_dir: Path
) -> list[dict[str, Any]]:
    """Every file to write: where it comes from, what it is called, and what it is."""
    preset_id = meta["preset"]["id"]
    # prep.apply names a main `<stem>.wav` and a guide `<stem>.guide.wav` (§4.8.3).
    available = {
        (o["stem"] if o["role"] == "main" else f"{o['stem']}.{o['role']}"): o
        for o in meta["preset"]["outputs"]
    }
    if len(set(cfg.outputs)) != len(cfg.outputs):
        raise _fail("BAD_OUTPUTS", "An output was chosen twice.")
    if unknown := [o for o in cfg.outputs if o not in available]:
        raise _fail("BAD_OUTPUTS", f"This prep has no output called {unknown[0]}.")
    if not cfg.outputs and not cfg.includeRaw:
        raise _fail("BAD_OUTPUTS", "Choose at least one output to export.")
    entries = []
    for track_id in cfg.outputs:
        out = available[track_id]
        token = out["stem"] if out["role"] == "main" else f"{out['stem']}-{out['role']}"
        source = prep_dir / (f"{track_id}.wav")
        entries.append(
            {
                "kind": "prepped", "stem": out["stem"], "role": out["role"], "source": source,
                "name": _file_name(template, cfg.project, token, preset_id),
                # a copy of the raw stem: no chain, nothing linked (an exact duplicate of it)
                "passThrough": out["role"] == "main" and not out["chain"]
                and not meta.get("linkedGainDb", 0.0),
            }
        )  # fmt: skip
    return entries


def _raw_entries(
    cfg: StemExportSettings, template: str, stems_dir: Path, prepped: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    record = _read_json(stems_dir / "separation.json")
    if record is None or not isinstance(record.get("stems"), list):
        raise _fail("MISSING", "The raw stems of this project cannot be found.")
    copies = {e["stem"] for e in prepped if e["passThrough"]}
    entries = []
    for stem in record["stems"]:
        if stem in copies:  # a pass-through prep (Raw Stems) already exports this very audio
            continue
        name = _file_name(template, cfg.project, stem, "raw")
        entries.append(
            {
                "kind": "raw", "stem": stem, "role": "main", "name": name,
                "source": stems_dir / f"{stem}.wav",
            }
        )  # fmt: skip
    return entries


def _unique_dir(root: Path, name: str) -> Path:
    candidate, n = root / name, 2
    while candidate.exists():
        candidate, n = root / f"{name}-{n}", n + 1
    return candidate


def _write_all(entries: list[dict[str, Any]], scratch: Path, cfg: StemExportSettings) -> int:
    """Writes every file; returns the sample rate of the first (what `source` meant)."""
    first_rate = 0
    for i, entry in enumerate(entries):
        data, rate = sf.read(entry["source"], dtype="float32", always_2d=True)
        target = rate if cfg.sampleRate == "source" else cfg.sampleRate
        # ponytail: whole file in memory (stems are <= 30 min); block-wise polyphase if it bites.
        write_wav(scratch / entry["name"], resample(data, rate, target), target, cfg.format)
        first_rate = first_rate or target
        entry["sampleRate"] = target
        notify.progress("export.stems", (i + 1) / len(entries))
    return first_rate


def _manifest(
    cfg: StemExportSettings,
    meta: dict[str, Any],
    project: Path,
    stems_dir: Path,
    entries: list[dict[str, Any]],
    rate: int,
) -> dict[str, Any]:
    source = _read_json(project / "source/source.json") or {}
    separation = _read_json(stems_dir / "separation.json") or {}
    return {
        "schemaVersion": 1,
        "createdAt": datetime.now(UTC).isoformat(timespec="seconds"),
        "project": cfg.project,
        "preset": {
            "id": meta["preset"]["id"],
            "version": meta["preset"].get("version"),
            "hash": meta.get("presetHash"),
            "params": meta.get("params", {}),
            "snapshot": meta["preset"],
        },
        "linkedGainDb": meta.get("linkedGainDb", 0.0),
        "sourceSha256": source.get("sha256"),
        "demucs": {"version": separation.get("demucsVersion"), "model": separation.get("model")},
        "format": cfg.format,
        "sampleRate": rate,
        "template": cfg.template,
        "files": [
            {
                "file": e["name"], "kind": e["kind"], "stem": e["stem"], "role": e["role"],
                "sampleRate": e["sampleRate"],
                "from": str(e["source"].relative_to(project)),
            }
            for e in entries
        ],
    }  # fmt: skip


def export_stems(params: dict[str, Any]) -> dict[str, Any]:
    """`{ projectDir, prepDir, settings }` -> `{ files, manifest, dir }`."""
    project, prep_dir = Path(params["projectDir"]), Path(params["prepDir"])
    cfg = _settings(params.get("settings") or {})
    template = _check_template(cfg.template)
    export_name = _check_export_name(cfg.exportName)
    meta = _prep_meta(project, prep_dir)
    stems_dir = prep_dir.parent.parent

    entries = _entries(cfg, template, meta, prep_dir)
    if cfg.includeRaw:
        entries += _raw_entries(cfg, template, stems_dir, entries)
    if len({e["name"] for e in entries}) != len(entries):
        raise _fail("BAD_TEMPLATE", "Two files would get the same name; the template must differ.")
    if missing := [e["source"].name for e in entries if not e["source"].is_file()]:
        raise _fail("MISSING", f"{missing[0]} is missing; prep the project again.")

    root = project / "renders/exports/stems"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    default_name = f"{_safe(meta['preset']['id'], 'export')}-{stamp}"
    scratch = root / f".tmp-{os.getpid()}-{default_name}"
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    try:
        rate = _write_all(entries, scratch, cfg)
        manifest = _manifest(cfg, meta, project, stems_dir, entries, rate)
        (scratch / MANIFEST_NAME).write_text(json.dumps(manifest, indent=2))
        final = _unique_dir(root, export_name or default_name)
        os.replace(scratch, final)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    return {
        "files": [str(final / e["name"]) for e in entries],
        "manifest": str(final / MANIFEST_NAME),
        "dir": str(final),
    }
