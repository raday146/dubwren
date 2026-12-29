"""Engine -> core `progress` notifications (Appendix A.3).

The stdio server handles one request at a time, so "the request being handled" is a module
global. A notification carries that request's id in `params.id` (it has no `id` of its own, so it
is a JSON-RPC notification) and arrives before the reply. Transports without a sink (HTTP) drop it.
"""

from collections.abc import Callable, Iterable, Iterator, Sized
from typing import Any

_sink: Callable[[dict[str, Any]], None] | None = None
_request_id: Any = None


def set_sink(sink: Callable[[dict[str, Any]], None] | None) -> None:
    global _sink
    _sink = sink


def begin_request(request_id: Any) -> None:
    global _request_id
    _request_id = request_id


def progress(phase: str, fraction: float) -> None:
    """Tell core how far the current request is (0..1)."""
    if _sink is not None and _request_id is not None:
        params = {"id": _request_id, "phase": phase, "fraction": fraction}
        _sink({"jsonrpc": "2.0", "method": "progress", "params": params})


class Steps:
    """A notification of `phase` at every 5 % of the whole job, never twice."""

    def __init__(self, phase: str) -> None:
        self._phase = phase
        self._last = 0

    def at(self, fraction: float) -> None:
        step = int(fraction * 20 + 1e-9)
        if step > self._last:
            self._last = step
            progress(self._phase, step / 20)

    def over[T: Sized](
        self, blocks: Iterable[T], frames: int, start: float = 0.0, end: float = 1.0
    ) -> Iterator[T]:
        """`blocks`, `frames` long in all, as the part of the job from `start` to `end`."""
        done = 0
        for block in blocks:
            yield block
            done += len(block)
            self.at(start + (end - start) * min(done / frames, 1.0))
