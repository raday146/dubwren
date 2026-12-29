"""A RIFF chunk walker for tests: the chunk ids of a WAV file, in order."""

import struct
from pathlib import Path


def chunk_ids(path: Path) -> list[str]:
    """Walk the file chunk by chunk (honouring pad bytes); fails if the sizes do not add up."""
    raw = path.read_bytes()
    assert raw[:4] == b"RIFF" and raw[8:12] == b"WAVE", "not a RIFF/WAVE file"
    assert struct.unpack("<I", raw[4:8])[0] == len(raw) - 8, "RIFF size does not match the file"
    ids, pos = [], 12
    while pos < len(raw):
        assert pos + 8 <= len(raw), "truncated chunk header"
        ids.append(raw[pos : pos + 4].decode("latin-1"))
        size = struct.unpack("<I", raw[pos + 4 : pos + 8])[0]
        pos += 8 + size + (size & 1)
    assert pos == len(raw), "chunks overrun the file"
    return ids
