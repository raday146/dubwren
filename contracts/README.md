# contracts

JSON Schemas and generated TypeScript/Pydantic types for shared documents (ProjectDocument, presets); dsp/os4x_fir.json; master-presets.json (the Master Presets, SPEC §4.7.2, every released version: never edit one, add the next).

Implements: SPEC.md §4.5, §4.8.4. See the root SPEC.md.

## Prep Preset

`src/prep-preset.ts` is the source of truth (SPEC §4.8.4). `just gen-contracts` generates
`prep-preset.schema.json` from it (ts-json-schema-generator), then the engine's Pydantic models
(`engine/src/dubwren_engine/prep_preset_models.py`, datamodel-code-generator) from the schema.
Never edit the generated files; tests fail if they are stale.

## ProjectDocument

`src/project.ts` is the source of truth (SPEC §4.5). `just gen-contracts` generates
`project.schema.json` and the engine's `project_models.py` the same way.
