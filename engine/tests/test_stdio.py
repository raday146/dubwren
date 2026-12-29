import json
import os
import subprocess
import sys
import time

from conftest import StdioEngine

TEST_HANDLERS = {"DUBWREN_ENGINE_TEST_HANDLERS": "1"}


def test_hello_over_stdio(engine: StdioEngine) -> None:
    response = engine.call("engine.hello")

    assert response == {
        "jsonrpc": "2.0",
        "id": 1,
        "result": {"version": "0.0.0", "protocol": 1, "capabilities": ["dsp-kernels"]},
    }


def test_process_start_to_hello_is_under_one_second() -> None:
    start = time.monotonic()
    eng = StdioEngine()
    try:
        eng.call("engine.hello")
        elapsed = time.monotonic() - start
    finally:
        eng.close()

    assert elapsed < 1.0


def test_exits_cleanly_when_stdin_closes(engine: StdioEngine) -> None:
    engine.call("engine.hello")

    code, _ = engine.close()

    assert code == 0


def test_stray_print_in_handler_does_not_corrupt_stdout() -> None:
    eng = StdioEngine(env=TEST_HANDLERS)
    try:
        response = eng.call("test.noisy")
        eng.send_raw("")  # blank lines are ignored
        second = eng.call("engine.hello", req_id=2)
    finally:
        _, err = eng.close()

    assert response["result"] == "ok"
    assert second["id"] == 2
    assert "stray print" in err


def test_malformed_json_gets_parse_error_and_server_survives(engine: StdioEngine) -> None:
    engine.send_raw("{not json")
    error = json.loads(engine.read_line())

    assert error["error"]["code"] == -32700
    assert error["id"] is None
    assert engine.call("engine.hello")["result"]["protocol"] == 1


def test_notification_gets_no_response(engine: StdioEngine) -> None:
    engine.send_raw(json.dumps({"jsonrpc": "2.0", "method": "engine.hello"}))

    assert engine.call("engine.hello", req_id=7)["id"] == 7


def test_handler_exception_becomes_internal_error() -> None:
    eng = StdioEngine(env=TEST_HANDLERS)
    try:
        response = eng.call("test.boom")
        assert eng.call("engine.hello", req_id=2)["id"] == 2
    finally:
        eng.close()

    assert response["error"]["code"] == -32603


def test_test_handlers_are_off_by_default(engine: StdioEngine) -> None:
    assert engine.call("test.noisy")["error"]["code"] == -32601


def test_engine_never_imports_torch() -> None:
    code = (
        "import sys, dubwren_engine.__main__, dubwren_engine.server;"
        "sys.exit(1 if any(m == 'torch' or m.startswith('torch.') for m in sys.modules) else 0)"
    )
    result = subprocess.run([sys.executable, "-c", code], env=os.environ, check=False)

    assert result.returncode == 0


def test_a_handler_can_send_progress_notifications_before_its_reply() -> None:
    eng = StdioEngine(env=TEST_HANDLERS)
    try:
        eng.send_raw(json.dumps({"jsonrpc": "2.0", "id": 7, "method": "test.progress"}))
        frames = [json.loads(eng.read_line()) for _ in range(3)]
    finally:
        eng.close()

    assert [f.get("method") for f in frames] == ["progress", "progress", None]
    # tagged with the request they belong to, no id of their own (JSON-RPC notification)
    assert all("id" not in f and f["params"]["id"] == 7 for f in frames[:2])
    assert [f["params"]["fraction"] for f in frames[:2]] == [0.25, 1.0]
    assert frames[2] == {"jsonrpc": "2.0", "id": 7, "result": "ok"}
