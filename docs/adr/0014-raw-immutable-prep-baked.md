---
status: accepted
---

# Raw stems are immutable; prep is baked into separate files

Prep never writes into the raw stems folder. Prepped files live in a separate cache keyed by preset hash, and each stem track toggles between Raw and Prep. Processing is baked into files rather than applied as live mixer effects, so the preview is exact by construction and needs no Web Audio twin of each ffmpeg filter. SPEC §4.8.1, §4.8.4 (I4), §4.8.8.
