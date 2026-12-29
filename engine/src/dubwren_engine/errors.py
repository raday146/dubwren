"""A handler failure the user should see as-is (not an internal error)."""


class RpcError(Exception):
    """Becomes a JSON-RPC error with `message` verbatim and `data.code` for the UI (Appendix A)."""

    def __init__(self, code: int, message: str, error_code: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.error_code = error_code
