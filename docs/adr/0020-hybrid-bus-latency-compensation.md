---
status: accepted
---

# Hybrid Bus latency is a constant D, fully compensated

Amends ADR-0017 (H4, H5).

The `sat` module uses a linear-phase half-band FIR for 4× oversampling, which has an integer total delay D (in base-rate samples). Rather than a minimum-phase FIR, we keep linear phase and compensate everywhere, so H4 becomes "constant, fully compensated latency D; zero net offset in renders".

- D applies whenever `hybridBus` is non-null, whatever is enabled, so toggling a module never shifts timing.
- Every member path has a sat slot (latency D, enabled or not). Inside sat the dry path is delayed by D. On a duck-target path the duck comes *before* the sat slot, so the control file keeps its existing scheduling.
- Non-member paths get an integer D-delay worklet (not `DelayNode`) immediately before masterBus.
- Room sends tap *after* each path's D point, so the return stays aligned.
- The engine does the same and trims D leading samples from renders. The UI playhead subtracts D. The loudness lane does not, because it reads the conformed source.

## Consequences

The H5 bypass test compares after the trim. A new test checks that an impulse through member and non-member tracks lands on the same sample in preview and render. The control-file test (`offset + index − lookahead`) is measured after the trim. This replaces the v0.6 wording of H4 and H5 in ADR-0017; SPEC v0.7 §4.8.13 carries the restated text.
