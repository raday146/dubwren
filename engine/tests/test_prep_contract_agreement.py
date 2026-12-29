"""The committed JSON Schema and the generated Pydantic models must agree (SPEC §4.8.4).

TS types -> schema is checked by contracts/tests/schema.test.ts; here: schema -> models, and the
two give the same accept/reject verdict on a corpus of documents.
"""

import copy
import json
import re
import shlex
import subprocess
import sys
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from prep_fixtures import valid_preset

from dubwren_engine.prep_preset import schema_errors

ENGINE = Path(__file__).resolve().parents[1]
SCHEMA = ENGINE.parent / "contracts" / "prep-preset.schema.json"
MODELS = ENGINE / "src" / "dubwren_engine" / "prep_preset_models.py"


@pytest.mark.parametrize(
    "schema, models",
    [("prep-preset", "prep_preset_models"), ("project", "project_models")],
)
def test_committed_models_are_what_the_schema_generates(schema: str, models: str) -> None:
    """Run `just gen-contracts`' codegen step (same args, read from the justfile) and diff."""
    justfile = (ENGINE.parent / "justfile").read_text()
    args = re.search(r'^codegen-args := "(.*)"$', justfile, re.MULTILINE)
    assert args, "codegen-args not found in justfile"
    # Next to the real file so the formatter picks up the same ruff config.
    committed = MODELS.with_name(f"{models}.py")
    out = MODELS.with_name("_regen_check.py")
    try:
        subprocess.run(
            [
                sys.executable,
                "-m",
                "datamodel_code_generator",
                *shlex.split(args.group(1)),
                "--input",
                f"../contracts/{schema}.schema.json",
                "--output",
                str(out),
            ],
            cwd=ENGINE,
            check=True,
            capture_output=True,
        )
        regenerated = out.read_text()
    finally:
        out.unlink(missing_ok=True)

    assert regenerated == committed.read_text(), "run `just gen-contracts`"


def mutated(path: list[str | int], value: Any) -> dict[str, Any]:
    preset = valid_preset()
    node: Any = preset
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    return preset


CHAIN = ["outputs", 0, "chain"]
CORPUS: list[dict[str, Any]] = [
    valid_preset(),
    mutated(CHAIN + [0, "freqHz"], 19.9),
    mutated(CHAIN + [0, "freqHz"], 1000.1),
    mutated(CHAIN + [0, "slope"], 18),
    mutated(CHAIN + [1, "freqHz"], 999),
    mutated(CHAIN + [4, "db"], 6.1),
    mutated(CHAIN + [4, "db"], "3"),
    mutated(CHAIN + [4, "db"], True),
    mutated(CHAIN + [4, "speed"], 1),
    mutated(CHAIN + [4], {"op": "atempo", "tempo": 1.003}),
    mutated(CHAIN + [4], {"db": 0}),
    mutated(CHAIN + [3, "channels"], "mid"),
    mutated(["id"], "Not Kebab"),
    mutated(["version"], "1.0"),
    mutated(["schemaVersion"], 2),
    mutated(["separation", "model"], "htdemucs_ft"),
    mutated(["outputs", 0, "stem"], "no_everything"),
    mutated(["extra"], 1),
    mutated(["params", "warmth", "unit"], "semitones"),
    mutated(["builtIn"], "yes"),
]


@pytest.mark.parametrize("doc", CORPUS, ids=range(len(CORPUS)))
def test_schema_and_pydantic_models_give_the_same_verdict(doc: dict[str, Any]) -> None:
    schema = json.loads(SCHEMA.read_text())
    schema_ok = jsonschema.Draft7Validator(copy.deepcopy(schema)).is_valid(doc)

    assert (schema_errors(doc) == []) == schema_ok


def test_corpus_has_both_accepted_and_rejected_documents() -> None:
    verdicts = {schema_errors(doc) == [] for doc in CORPUS}

    assert verdicts == {True, False}
