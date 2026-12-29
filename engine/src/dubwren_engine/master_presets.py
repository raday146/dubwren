"""The Master Presets (SPEC §4.7.2) and what a project's `master` means.

The values are data: `master_presets.json`, a copy of `/contracts/master-presets.json` that a test
keeps identical (the frozen engine cannot reach `/contracts`). Every released version stays in it.
"""

import json
from pathlib import Path
from typing import Any

_DATA = json.loads((Path(__file__).parent / "master_presets.json").read_text())
# Sound id -> its released versions (`{version, settings}`), newest last.
MASTER_PRESETS: dict[str, list[dict[str, Any]]] = _DATA["presets"]
_DEFAULT: dict[str, Any] = _DATA["default"]


def effective(master: dict[str, Any] | None) -> dict[str, Any]:
    """The full `MasterChain` a song is mastered with: its own, or, when it was never mastered
    (`null`), the newest version of the default sound at the default loudness."""
    if master is not None:
        return master
    newest = MASTER_PRESETS[_DEFAULT["presetId"]][-1]
    return {**newest["settings"], **_DEFAULT, "presetVersion": newest["version"]}
