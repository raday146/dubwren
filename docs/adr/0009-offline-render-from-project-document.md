---
status: accepted
---

# Final renders are offline in the engine, from the same ProjectDocument

The UI's Web Audio graph and the engine renderer both read the same `ProjectDocument`, which stores values in musical units. Final files are always rendered offline by the engine and never depend on browser DSP. Every mixer node has an engine twin following written parity rules, and CI checks preview against render to ≤ −60 dBFS RMS residual. SPEC §0.1, §4.5, §4.6.
