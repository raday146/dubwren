"""Hand-written Prep Preset documents shared by the prep tests (independent of the models)."""

import copy
from typing import Any

from dubwren_engine.handlers import handle


def valid_preset() -> dict[str, Any]:
    """A small preset touching every op type; mirrors the shape in SPEC §4.8.4."""
    return copy.deepcopy(
        {
            "schemaVersion": 1,
            "id": "drum-replace-prep",
            "version": "1.0.0",
            "name": "Drum replace prep",
            "description": "Remove drums, keep the originals as a guide.",
            "builtIn": True,
            "separation": {"model": "htdemucs", "needs": ["drums"]},
            "derive": [{"name": "no_drums", "method": "minus"}],
            "outputs": [
                {
                    "stem": "no_drums",
                    "role": "main",
                    "chain": [
                        {"op": "highpass", "freqHz": 30, "slope": 12},
                        {"op": "lowpass", "freqHz": 18000, "slope": 24, "enabled": False},
                        {"op": "shelf", "kind": "high", "freqHz": 8000, "gainDb": -1.5},
                        {"op": "peq", "freqHz": 300, "q": 1, "gainDb": 2, "channels": "both"},
                        {"op": "gain", "db": -3},
                        {"op": "saturate", "driveDb": 3, "mixPct": 25},
                        {"op": "monoBass", "belowHz": 120},
                        {"op": "width", "pct": 110},
                        {"op": "tapeWobble", "wowCents": 2, "wowHz": 0.5, "enabled": False},
                    ],
                },
                {"stem": "drums", "role": "guide", "chain": []},
            ],
            "stemLink": {"enabled": True, "maxPeakDbfs": -0.3},
            "params": {
                "warmth": {
                    "label": "Warmth",
                    "targets": [{"pointer": "/outputs/0/chain/5/driveDb", "map": {"mul": 1}}],
                    "kind": "number",
                    "min": 0,
                    "max": 9,
                    "step": 0.5,
                    "unit": "dB",
                    "default": 3,
                }
            },
        }
    )


def validate(preset: Any, parent: Any = None) -> dict[str, Any]:
    params: dict[str, Any] = {"preset": preset}
    if parent is not None:
        params["parent"] = parent
    response = handle({"jsonrpc": "2.0", "id": 1, "method": "prep.validate", "params": params})
    assert response is not None and "result" in response, response
    return response["result"]


def paths(result: dict[str, Any]) -> list[str]:
    assert result["ok"] is False
    return [e["path"] for e in result["errors"]]
