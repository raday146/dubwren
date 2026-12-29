---
status: accepted
---

# No prep op may change duration or timing

Every op must preserve length to the sample (invariant I1); the vocabulary has no resampling, tempo or speed ops. The proposed `asetrate`+`aresample` "drift" was a constant speed change: at +0.3 % it makes a 4:00 stem ~0.72 s shorter, about one beat at 85 BPM, which breaks the hybrid drum workflow. The proposed asymmetric L/R EQ was dropped for a similar reason: it pans a band off-center instead of widening it. SPEC §4.8.1, §4.8.4.

## Consequences

Analog pitch movement uses the length-preserving `tapeWobble` op, off by default, and width uses the mid/side `width` op. Do not "restore" either removed step.
