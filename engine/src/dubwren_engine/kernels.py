"""The `dsp-kernels` extension (SPEC §4.8.13): the envelope follower and the glue compressor."""

import struct

import dsp_kernels


def check() -> None:
    """Runs one kernel call. Raises if the extension is missing (a frozen build that left it out)
    or does not do what it should."""
    (env,) = struct.unpack(
        "<f", dsp_kernels.Follower(44_100.0, 2.0, 120.0).process(struct.pack("<f", 1.0))
    )
    if not 0.0 < env < 1.0:
        raise RuntimeError(f"dsp-kernels follower answered {env} for a unit step")
