"""`ProjectDocument` validation and migration (SPEC §4.5, Appendix A.3 `project.validate`).

The shape comes from the Pydantic models generated from contracts/project.schema.json. A document
of an older schema version is migrated first; each step only adds fields with their defaults. A
newer one is refused, so it is never rewritten by an app that does not know its fields.
"""

import copy
import json
from typing import Any

from pydantic import ValidationError

from dubwren_engine.prep_preset import PrepError, non_finite, pointer
from dubwren_engine.project_models import ProjectDocument

SCHEMA_VERSION = 7
_SIX_STEMS = "htdemucs_6s"


def _tracks(doc: dict[str, Any]) -> list[dict[str, Any]]:
    tracks = doc.get("tracks")
    return [t for t in tracks if isinstance(t, dict)] if isinstance(tracks, list) else []


def _v1_to_v2(doc: dict[str, Any]) -> None:
    doc.setdefault("prep", None)
    for track in _tracks(doc):
        track.setdefault("variant", "raw")


def _v2_to_v3(doc: dict[str, Any]) -> None:
    doc.setdefault("sections", [])
    doc.setdefault(
        "view",
        {"grid": {"mode": "bars", "bars": 8, "seconds": 10}, "showLoudnessLane": False},
    )


def _v3_to_v4(doc: dict[str, Any]) -> None:
    doc.setdefault("hybridBus", None)


def _v4_to_v5(doc: dict[str, Any]) -> None:
    # Both were always empty objects before v5.
    doc["master"] = None
    doc["export"] = {"title": "", "artist": ""}


def _v5_to_v6(doc: dict[str, Any]) -> None:
    # v6 only allows more (shelves, wider ranges): saved settings stay as they are.
    pass


def _v6_to_v7(doc: dict[str, Any]) -> None:
    # v7 only allows more (album, genre, year, track number), each optional.
    pass


# Core migrates the same way when it must not wait for the engine (`src-tauri/src/project.rs`);
# a test there compares the two.
_MIGRATIONS = {1: _v1_to_v2, 2: _v2_to_v3, 3: _v3_to_v4, 4: _v4_to_v5, 5: _v5_to_v6, 6: _v6_to_v7}


def _version_error(version: Any) -> str | None:
    if type(version) is not int or version < 1:
        return "Missing or unreadable schema version"
    if version > SCHEMA_VERSION:
        return "This project was saved by a newer version of this app"
    return None


def _schema_errors(doc: dict[str, Any]) -> list[PrepError]:
    if errors := non_finite(doc):
        return errors
    try:
        ProjectDocument.model_validate_json(json.dumps(doc), strict=True)
    except ValidationError as exc:
        return [{"path": pointer(e["loc"], doc), "message": e["msg"]} for e in exc.errors()]
    separation = doc["separation"]
    if separation and (separation["stemCount"] == 6) != (separation["model"] == _SIX_STEMS):
        message = f"stemCount is 6 if and only if the model is {_SIX_STEMS}"
        return [{"path": "/separation/stemCount", "message": message}]
    return _bus_references(doc)


def _escape(key: str) -> str:
    """A JSON Pointer token (RFC 6901)."""
    return key.replace("~", "~0").replace("/", "~1")


def _bus_references(doc: dict[str, Any]) -> list[PrepError]:
    """Every track id the Hybrid Bus names must be a track of the project (SPEC §4.8.13)."""
    bus = doc["hybridBus"]
    if not bus:
        return []
    known = {t["id"] for t in doc["tracks"]}
    named = [(f"/hybridBus/members/{i}", m) for i, m in enumerate(bus["members"])]
    named += [(f"/hybridBus/duckTargetIds/{i}", d) for i, d in enumerate(bus["duckTargetIds"])]
    if bus["keyTrackId"] is not None:
        named.append(("/hybridBus/keyTrackId", bus["keyTrackId"]))
    named += [(f"/hybridBus/inserts/{_escape(k)}", k) for k in bus["inserts"]]
    named += [(f"/hybridBus/room/sends/{_escape(k)}", k) for k in bus["room"]["sends"]]
    return [
        {"path": path, "message": f"there is no track with id {track_id!r}"}
        for path, track_id in named
        if track_id not in known
    ]


def validate_project(doc: Any) -> dict[str, Any]:
    """`{ok: true, doc}` with the document at the current version, else `{ok: false, errors}`."""

    def refused(*errors: PrepError) -> dict[str, Any]:
        return {"ok": False, "errors": list(errors)}

    if not isinstance(doc, dict):
        return refused({"path": "", "message": "A project document is a JSON object"})
    version = doc.get("schemaVersion")
    if message := _version_error(version):
        return refused({"path": "/schemaVersion", "message": message})
    doc = copy.deepcopy(doc)
    for step in range(version, SCHEMA_VERSION):
        _MIGRATIONS[step](doc)
    doc["schemaVersion"] = SCHEMA_VERSION
    errors = _schema_errors(doc)
    return refused(*errors) if errors else {"ok": True, "doc": doc}
