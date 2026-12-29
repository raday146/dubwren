"""Entry point: `engine --stdio` (production) or `engine --http HOST:PORT` (development only)."""

import argparse
import sys
from collections.abc import Sequence

from dubwren_engine.server import make_http_server, serve_stdio


def is_frozen() -> bool:
    """True inside the PyInstaller build that ships with the app."""
    return bool(getattr(sys, "frozen", False))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="dubwren_engine")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--stdio", action="store_true", help="JSON-RPC NDJSON on stdin/stdout")
    mode.add_argument("--http", metavar="HOST:PORT", help="development-only HTTP transport")
    args = parser.parse_args(argv)

    if args.stdio:
        serve_stdio()
        return 0
    if is_frozen():
        print(
            "--http is a development transport and is disabled in shipped builds", file=sys.stderr
        )
        return 2
    host, _, port = args.http.rpartition(":")
    server = make_http_server(host or "127.0.0.1", int(port))
    print(f"engine http listening on {server.server_address}", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
