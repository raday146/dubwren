"""Transports: stdio NDJSON (production) and HTTP (development only). SPEC §2.4."""

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import IO, Any

from dubwren_engine import notify
from dubwren_engine.handlers import handle_line


def serve_stdio() -> None:
    """Serve until stdin reaches EOF (core closed the pipe or died).

    Protocol frames go to a private dup of the original stdout. fd 1 and sys.stdout are then
    pointed at stderr, so a stray print() (or a native library writing to fd 1) cannot corrupt
    the stream.
    """
    out: IO[str] = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    sys.stdin.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    write_lock = threading.Lock()  # prep.apply reports from its worker threads

    def send(frame: dict[str, Any]) -> None:
        with write_lock:
            out.write(json.dumps(frame, separators=(",", ":")) + "\n")
            out.flush()

    notify.set_sink(send)
    for line in sys.stdin:
        if not line.strip():
            continue
        reply = handle_line(line)
        if reply is not None:
            with write_lock:
                out.write(reply + "\n")
                out.flush()


class _RpcHttpHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - stdlib naming
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8")
        reply = handle_line(body)
        self.send_response(200 if reply is not None else 204)
        if reply is None:
            self.end_headers()
            return
        data = reply.encode("utf-8")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        print(f"http: {format % args}", file=sys.stderr)


def make_http_server(host: str, port: int) -> HTTPServer:
    """Dev-only transport; runs the same `handle_line` as stdio."""
    return HTTPServer((host, port), _RpcHttpHandler)
