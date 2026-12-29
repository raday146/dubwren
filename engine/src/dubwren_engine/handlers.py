"""JSON-RPC 2.0 request handlers (Appendix A.3), shared by every transport (SPEC §2.4)."""

import json
import os
from collections.abc import Callable
from typing import Any

from dubwren_engine import __version__, notify
from dubwren_engine.errors import RpcError

PROTOCOL_VERSION = 1

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603

Handler = Callable[[dict[str, Any]], Any]


def engine_hello(_params: dict[str, Any]) -> dict[str, Any]:
    # One kernel call proves the extension is there and works. A missing or broken one drops the
    # capability instead of taking the engine down; `just bundle` asserts the capability, so a
    # frozen build that left the extension out still fails there.
    capabilities: list[str] = []
    try:
        from dubwren_engine import kernels  # lazy: the import itself fails without the extension

        kernels.check()
        capabilities.append("dsp-kernels")
    except Exception:  # noqa: BLE001 - any failure of the optional extension means "not available"
        pass
    return {"version": __version__, "protocol": PROTOCOL_VERSION, "capabilities": capabilities}


def analyze_import_source(params: dict[str, Any]) -> Any:
    # Imported on first use: numpy/scipy would add most of a second to engine start-up (§2.4).
    from dubwren_engine.import_source import import_source

    return import_source(params)


def analyze_bpm(params: dict[str, Any]) -> Any:
    if "wav" not in params:
        raise InvalidParams("analyze.bpm requires `wav`")
    from dubwren_engine.bpm import analyze_bpm as run  # lazy, like importSource

    return run(params)


def analyze_mix_check(params: dict[str, Any]) -> Any:
    _require("analyze.mixCheck", params, "wav", "doc", "projectDir")
    from dubwren_engine.mix_check import mix_check  # lazy: numpy, scipy, pydantic

    return mix_check(params)


def analyze_mix_check_id(params: dict[str, Any]) -> Any:
    _require("analyze.mixCheckId", params, "doc", "projectDir")
    from dubwren_engine.mix_check import mix_check_id  # lazy, like analyze.mixCheck

    return mix_check_id(params)


def analyze_loudness(params: dict[str, Any]) -> Any:
    _require("analyze.loudness", params, "wav")
    from pathlib import Path

    from dubwren_engine.render_master import loudness_of  # lazy: numpy, scipy

    return loudness_of(Path(params["wav"]))


def analyze_loudness_curve(params: dict[str, Any]) -> Any:
    _require("analyze.loudnessCurve", params, "wav", "outDir")
    from pathlib import Path

    from dubwren_engine.loudness import loudness_curve  # lazy: numpy, scipy

    return loudness_curve(Path(params["wav"]), Path(params["outDir"]))


def peaks_build(params: dict[str, Any]) -> Any:
    if "wav" not in params or "outDir" not in params:
        raise InvalidParams("peaks.build requires `wav` and `outDir`")
    from dubwren_engine.peaks import build_peaks  # lazy: numpy stays off the hello path

    return build_peaks(params)


class InvalidParams(Exception):
    """Raised by a handler when its params are malformed; reported as JSON-RPC -32602."""


def prep_validate(params: dict[str, Any]) -> dict[str, Any]:
    if "preset" not in params:
        raise InvalidParams("prep.validate requires `preset`")
    # Lazy: pydantic adds ~1.5s of import time, which would blow the engine.hello cold-start budget.
    from dubwren_engine.prep_preset import validate_preset

    return validate_preset(params["preset"], params.get("parent"))


def project_validate(params: dict[str, Any]) -> dict[str, Any]:
    _require("project.validate", params, "doc")
    from dubwren_engine.project_doc import validate_project  # lazy: pydantic

    return validate_project(params["doc"])


def _require(method: str, params: dict[str, Any], *keys: str) -> None:
    if missing := [k for k in keys if k not in params]:
        raise InvalidParams(f"{method} requires `{missing[0]}`")


def prep_plan(params: dict[str, Any]) -> Any:
    _require("prep.plan", params, "projectDir", "preset", "quality", "models")
    from pathlib import Path

    from dubwren_engine.prep_plan import plan  # lazy: pydantic
    from dubwren_engine.prep_run import ffmpeg_version

    return plan(
        Path(params["projectDir"]),
        params["preset"],
        params.get("params") or {},
        params["quality"],
        ffmpeg_version(),
        params["models"],
        advanced=params.get("advanced"),
    )


def prep_derive(params: dict[str, Any]) -> Any:
    _require("prep.derive", params, "stemsDir", "conformedWav", "derive")
    from pathlib import Path

    from dubwren_engine.prep_derive import derive  # lazy: numpy

    files = derive(Path(params["stemsDir"]), Path(params["conformedWav"]), params["derive"])
    return {"files": files}


def prep_apply(params: dict[str, Any]) -> Any:
    _require("prep.apply", params, "preset", "stemsDir", "outDir")
    from pathlib import Path

    from dubwren_engine.prep_apply import apply  # lazy: numpy, pydantic

    return apply(
        params["preset"],
        params.get("params") or {},
        Path(params["stemsDir"]),
        Path(params["outDir"]),
        on_progress=lambda fraction: notify.progress("prep.apply", fraction),
    )


def prep_list_presets(_params: dict[str, Any]) -> Any:
    from dubwren_engine.prep_custom import list_all  # lazy: reads the preset files, pydantic

    return list_all()


def prep_custom_failures(_params: dict[str, Any]) -> Any:
    from dubwren_engine.prep_custom import scan_custom

    return scan_custom()[1]


def prep_save_custom(params: dict[str, Any]) -> Any:
    _require("prep.saveCustom", params, "basePresetId", "name", "values")
    from dubwren_engine.prep_custom import save_custom

    return save_custom(
        params["basePresetId"], params["name"], params["values"], bool(params.get("overwrite"))
    )


def prep_rename_custom(params: dict[str, Any]) -> Any:
    _require("prep.renameCustom", params, "id", "name")
    from dubwren_engine.prep_custom import rename_custom

    rename_custom(params["id"], params["name"])


def prep_delete_custom(params: dict[str, Any]) -> Any:
    _require("prep.deleteCustom", params, "id")
    from dubwren_engine.prep_custom import delete_custom

    delete_custom(params["id"])


def export_stems(params: dict[str, Any]) -> Any:
    _require("export.stems", params, "projectDir", "prepDir", "settings")
    from dubwren_engine.export_stems import export_stems as run  # lazy: numpy, scipy, pydantic

    return run(params)


def render_mix(params: dict[str, Any]) -> Any:
    _require("render.mix", params, "doc", "projectDir", "out")
    from dubwren_engine.render_mix import render_mix as run  # lazy: numpy, scipy, pydantic

    return run(params)


def render_stems(params: dict[str, Any]) -> Any:
    _require("render.stems", params, "doc", "projectDir", "outDir")
    from dubwren_engine.render_mix import render_stems as run  # lazy, like render.mix

    return run(params)


def render_mp3(params: dict[str, Any]) -> Any:
    _require("render.mp3", params, "wav", "out")
    from dubwren_engine.mp3 import render_mp3 as run  # lazy: numpy, scipy

    return run(params)


def render_master(params: dict[str, Any]) -> Any:
    _require("render.master", params, "doc", "projectDir", "out", "sampleRate")
    from dubwren_engine.finished import render_export as run  # lazy, like render.mix

    return run(params)


def render_preview(params: dict[str, Any]) -> Any:
    _require("render.preview", params, "doc", "projectDir", "range")
    from dubwren_engine.finished import render_preview as run  # lazy, like render.mix

    return run(params)


def render_finished(params: dict[str, Any]) -> Any:
    _require("render.finished", params, "doc", "projectDir", "out")
    from dubwren_engine.finished import render_finished as run  # lazy, like render.mix

    return run(params)


def layer_build_loop(params: dict[str, Any]) -> Any:
    _require("layer.buildLoop", params, "doc", "trackId", "projectDir", "outDir")
    from dubwren_engine.render_mix import build_layer_loop  # lazy, like render.mix

    return build_layer_loop(params)


def hybrid_build_control(params: dict[str, Any]) -> Any:
    _require("hybrid.buildControl", params, "doc", "trackId", "projectDir", "outDir")
    from dubwren_engine.render_mix import build_control  # lazy, like render.mix

    return build_control(params)


def layer_import(params: dict[str, Any]) -> Any:
    _require("layer.import", params, "input", "projectDir", "id")
    from dubwren_engine.layer_import import import_layer  # lazy: numpy, scipy

    return import_layer(params)


def hybrid_align(params: dict[str, Any]) -> Any:
    _require("hybrid.align", params, "doc", "projectDir", "trackId")
    from dubwren_engine.hybrid_align import align  # lazy: numpy, scipy, pydantic

    return align(params)


def hybrid_auto_match(params: dict[str, Any]) -> Any:
    _require("hybrid.autoMatch", params, "doc", "projectDir", "mode")
    from dubwren_engine.hybrid_auto_match import auto_match  # lazy: numpy, scipy, pydantic

    return auto_match(params)


def hybrid_inputs_hash(params: dict[str, Any]) -> Any:
    _require("hybrid.inputsHash", params, "doc", "projectDir")
    from dubwren_engine.hybrid_auto_match import inputs_hash  # lazy: numpy, scipy, pydantic

    return inputs_hash(params)


def hybrid_check_loop(params: dict[str, Any]) -> Any:
    _require("hybrid.checkLoop", params, "wav", "bpm")
    from dubwren_engine.hybrid_align import check_loop  # lazy: numpy, scipy

    return check_loop(params)


METHODS: dict[str, Handler] = {
    "engine.hello": engine_hello,
    "analyze.importSource": analyze_import_source,
    "analyze.bpm": analyze_bpm,
    "analyze.loudness": analyze_loudness,
    "analyze.loudnessCurve": analyze_loudness_curve,
    "peaks.build": peaks_build,
    "prep.validate": prep_validate,
    "prep.plan": prep_plan,
    "prep.derive": prep_derive,
    "prep.apply": prep_apply,
    "prep.listPresets": prep_list_presets,
    "prep.customFailures": prep_custom_failures,
    "prep.saveCustom": prep_save_custom,
    "prep.renameCustom": prep_rename_custom,
    "prep.deleteCustom": prep_delete_custom,
    "export.stems": export_stems,
    "project.validate": project_validate,
    "render.mix": render_mix,
    "render.master": render_master,
    "render.mp3": render_mp3,
    "render.stems": render_stems,
    "render.preview": render_preview,
    "render.finished": render_finished,
    "analyze.mixCheck": analyze_mix_check,
    "analyze.mixCheckId": analyze_mix_check_id,
    "layer.buildLoop": layer_build_loop,
    "hybrid.buildControl": hybrid_build_control,
    "layer.import": layer_import,
    "hybrid.align": hybrid_align,
    "hybrid.checkLoop": hybrid_check_loop,
    "hybrid.autoMatch": hybrid_auto_match,
    "hybrid.inputsHash": hybrid_inputs_hash,
}


def _test_noisy(_params: dict[str, Any]) -> str:
    print("stray print from a handler")
    return "ok"


def _test_progress(_params: dict[str, Any]) -> str:
    notify.progress("test", 0.25)
    notify.progress("test", 1.0)
    return "ok"


def _test_boom(_params: dict[str, Any]) -> None:
    raise RuntimeError("boom")


# Fault-injection handlers for the stdio hygiene tests; never registered unless asked for.
if os.environ.get("DUBWREN_ENGINE_TEST_HANDLERS") == "1":
    METHODS["test.noisy"] = _test_noisy
    METHODS["test.boom"] = _test_boom
    METHODS["test.progress"] = _test_progress


def _error(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def handle(request: Any) -> dict[str, Any] | None:
    """Dispatch one request object. Returns None for notifications (no `id`)."""
    if not isinstance(request, dict) or not isinstance(request.get("method"), str):
        return _error(None, INVALID_REQUEST, "Invalid Request")
    is_notification = "id" not in request
    req_id = request.get("id")
    handler = METHODS.get(request["method"])
    if handler is None:
        response = _error(req_id, METHOD_NOT_FOUND, "Method not found")
    else:
        params = request.get("params")
        notify.begin_request(req_id)
        try:
            result = handler(params if isinstance(params, dict) else {})
            response = {"jsonrpc": "2.0", "id": req_id, "result": result}
        except RpcError as exc:
            response = _error(req_id, exc.code, exc.message)
            response["error"]["data"] = {"code": exc.error_code}
        except InvalidParams as exc:
            response = _error(req_id, INVALID_PARAMS, str(exc))
        except Exception as exc:  # noqa: BLE001 - a handler bug must not kill the server
            response = _error(req_id, INTERNAL_ERROR, f"{type(exc).__name__}: {exc}")
    return None if is_notification else response


def handle_line(line: str) -> str | None:
    """One NDJSON line in, one NDJSON line out (None when there is nothing to send)."""
    try:
        request = json.loads(line)
    except json.JSONDecodeError:
        response: dict[str, Any] | None = _error(None, PARSE_ERROR, "Parse error")
    else:
        response = handle(request)
    return None if response is None else json.dumps(response, separators=(",", ":"))
