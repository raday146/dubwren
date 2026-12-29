import sys

import pytest

import dubwren_engine
from dubwren_engine.handlers import handle


def test_engine_hello_returns_version_protocol_and_capabilities() -> None:
    response = handle({"jsonrpc": "2.0", "id": 1, "method": "engine.hello"})

    assert response == {
        "jsonrpc": "2.0",
        "id": 1,
        "result": {"version": "0.0.0", "protocol": 1, "capabilities": ["dsp-kernels"]},
    }


def test_a_missing_dsp_kernels_drops_the_capability_and_the_engine_still_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "dsp_kernels", None)  # `import dsp_kernels` now fails
    monkeypatch.delitem(sys.modules, "dubwren_engine.kernels", raising=False)
    monkeypatch.delattr(dubwren_engine, "kernels", raising=False)  # so it is imported afresh

    response = handle({"jsonrpc": "2.0", "id": 1, "method": "engine.hello"})

    assert response is not None
    assert response["result"] == {"version": "0.0.0", "protocol": 1, "capabilities": []}
    assert handle({"jsonrpc": "2.0", "id": 2, "method": "nope"})["error"]["code"] == -32601


def test_unknown_method_returns_method_not_found_error() -> None:
    response = handle({"jsonrpc": "2.0", "id": 2, "method": "nope"})

    assert response is not None
    assert response["id"] == 2
    assert response["error"]["code"] == -32601
