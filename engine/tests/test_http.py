import json
import threading
import urllib.request
from collections.abc import Iterator

import pytest

from dubwren_engine import __main__ as entry
from dubwren_engine.handlers import handle_line
from dubwren_engine.server import make_http_server

HELLO = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "engine.hello"})


@pytest.fixture
def http_url() -> Iterator[str]:
    server = make_http_server("127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}/"
    server.shutdown()
    server.server_close()


def post(url: str, body: str) -> str:
    request = urllib.request.Request(url, data=body.encode(), method="POST")
    with urllib.request.urlopen(request, timeout=5) as response:
        return response.read().decode()


def test_http_returns_the_same_response_as_the_stdio_handlers(http_url: str) -> None:
    assert post(http_url, HELLO) == handle_line(HELLO)


def test_http_transport_is_refused_in_a_frozen_build(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr("sys.frozen", True, raising=False)

    assert entry.main(["--http", "127.0.0.1:0"]) == 2
    assert "disabled in shipped builds" in capsys.readouterr().err
