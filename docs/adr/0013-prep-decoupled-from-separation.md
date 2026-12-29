---
status: accepted
---

# Prep is decoupled from separation

Prep Presets declare the stems they need, and a planner reuses any cached separation that covers them. The engine derives no_drums itself. Changing a preset or a knob never re-runs Demucs. `--two-stems` costs the same as a full 4-stem run, so the planner always runs 4 (or 6) stems and derives the rest. SPEC §0.2 #4, §4.3, §4.8.1, §4.8.5.
