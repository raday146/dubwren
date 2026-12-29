"""The built-in Prep Presets (SPEC §4.8.10): JSON files next to this module (`presets/`)."""

import json
from pathlib import Path
from typing import Any

PRESETS_DIR = Path(__file__).parent / "presets"


def built_in_presets() -> list[dict[str, Any]]:
    """Every built-in preset, Raw Stems first, then by id (the card order on the Split screen)."""
    presets = [json.loads(f.read_text()) for f in PRESETS_DIR.glob("*.json")]
    return sorted(presets, key=lambda p: (p["id"] != "raw", p["id"]))
