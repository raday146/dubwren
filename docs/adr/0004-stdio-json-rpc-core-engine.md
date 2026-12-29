---
status: accepted
---

# Core talks to the engine over JSON-RPC on stdio, not HTTP

Core and the engine speak JSON-RPC 2.0 as NDJSON over the child's stdin and stdout. This opens no socket, needs no auth token, avoids port conflicts and firewall prompts, and the engine dies with the app. The engine's `main` redirects `sys.stdout` to stderr so a stray `print()` can't corrupt the protocol. SPEC §0.1, §2.4.

## Considered Options

- **FastAPI on localhost:** `curl`-able, but any local process can reach the listening port and servers can be orphaned after a crash. It remains as a development-only transport (`--http`) that calls the same handlers and is never enabled in shipped builds.
