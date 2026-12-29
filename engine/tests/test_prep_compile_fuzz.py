"""I3 fuzz: whatever valid ops go in, only table filter names and %.6g numbers come out."""

import random
import re
from typing import Any

from prep_fixtures import valid_preset

from dubwren_engine.prep_compile import FILTERS, compile_chain
from dubwren_engine.prep_preset import validate_preset

Op = dict[str, Any]

_RANGES: dict[str, dict[str, tuple[float, float]]] = {
    "highpass": {"freqHz": (20, 1000)},
    "lowpass": {"freqHz": (1000, 20000)},
    "shelf": {"freqHz": (20, 16000), "gainDb": (-6, 6)},
    "peq": {"freqHz": (20, 16000), "q": (0.3, 4), "gainDb": (-6, 6)},
    "gain": {"db": (-24, 6)},
    "saturate": {"driveDb": (0, 9), "mixPct": (0, 100)},
    "monoBass": {"belowHz": (60, 200)},
    "width": {"pct": (0, 150)},
    "tapeWobble": {"wowCents": (0, 6), "wowHz": (0.3, 1.0)},
}
_ENUMS: dict[str, dict[str, list[Any]]] = {
    "highpass": {"slope": [12, 24]},
    "lowpass": {"slope": [12, 24]},
    "shelf": {"kind": ["low", "high"]},
    "peq": {"channels": ["both", "left", "right"]},
}
_ALLOWED_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:=,;|*+-[]' ")
_NUMBER = re.compile(r"(?<![\w.])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w.])")


def _random_value(rng: random.Random, lo: float, hi: float) -> float:
    pick = rng.random()
    if pick < 0.15:
        return lo
    if pick < 0.3:
        return hi
    if pick < 0.4:
        return lo + (hi - lo) * 1e-9  # tiny values that print as 1e-05 style tokens
    if pick < 0.5:
        return min(hi, max(lo, round(rng.uniform(lo, hi), rng.randint(0, 3))))
    return rng.uniform(lo, hi)


def _random_op(rng: random.Random) -> Op:
    kind = rng.choice(list(_RANGES))
    op: Op = {"op": kind}
    op |= {k: _random_value(rng, *r) for k, r in _RANGES[kind].items()}
    op |= {k: rng.choice(v) for k, v in _ENUMS.get(kind, {}).items()}
    if rng.random() < 0.15:
        op["enabled"] = False
    return op


def _preset_with(chain: list[Op]) -> dict[str, Any]:
    preset = valid_preset()
    preset["outputs"][0]["chain"] = chain
    preset.pop("params")
    return preset


def _filters_and_numbers(graph: str) -> tuple[set[str], list[str]]:
    """Filter names and numeric tokens of a filtergraph (pad labels and the dB unit stripped)."""
    names: set[str] = set()
    numbers: list[str] = []
    for segment in graph.split(";"):
        body = re.sub(r"\[[^\]]*\]", " ", segment)
        for node in body.strip().split(","):
            name, _, options = node.strip().partition("=")
            names.add(name)
            numbers += _NUMBER.findall(options.replace("dB", " "))
    return names, numbers


def test_fuzzed_compiler_output_has_only_table_filters_and_6g_numbers() -> None:
    rng = random.Random(21)
    total_numbers = 0
    for _ in range(3000):
        chain = [_random_op(rng) for _ in range(rng.randint(1, 8))]
        assert validate_preset(_preset_with(chain))["ok"], chain  # the fuzzer stays in range
        compiled = compile_chain(chain)
        if compiled.kind == "copy":
            continue
        graph = compiled.args[1]
        assert set(graph) <= _ALLOWED_CHARS, graph
        names, numbers = _filters_and_numbers(graph)
        assert names <= FILTERS, names - FILTERS
        for token in numbers:
            assert token == f"{float(token):.6g}", token
        assert not re.search(r"(?<![\w.])-0(?![.\d])", graph), graph  # no negative zero
        total_numbers += len(numbers)
    assert total_numbers > 10_000


def test_the_fuzz_checker_catches_a_stray_filter_and_a_long_number() -> None:
    """Guard the guard: the same parsing must flag what it is meant to flag."""
    names, numbers = _filters_and_numbers("[0:a]amovie=f=x,volume=1.23456789dB[a0]")
    assert not names <= FILTERS
    assert numbers != [f"{float(n):.6g}" for n in numbers]
