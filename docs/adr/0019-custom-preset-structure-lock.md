---
status: accepted
---

# Custom Prep Presets in v1 may change values only (structure lock)

A Custom Prep Preset must keep its parent's separation, derive names, outputs and op order (invariant I6). Only values and `enabled` flags may differ. That keeps every custom preset valid against a shipped parent and makes "All step settings" a bounded form instead of a graph editor. Adding, removing and reordering steps, plus import/export, come later. SPEC §4.8.12, §10.1 #9.

## Consequences

Every built-in parent version that a custom preset's `basedOn` references keeps shipping with the app.
