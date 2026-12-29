//! Prep Presets on the Split screen (SPEC.md §4.8): `prep_list_presets`, `prep_plan`,
//! `prep_run`, `prep_set_variant` (Appendix A.1) and the stem rows the UI shows.
//!
//! `job` orchestrates plan -> separation -> derive -> apply as one job with weighted progress
//! (`weights`), `tracks` builds the rows with their peaks, `state` remembers the last run and the
//! Raw / Prep toggle, `commands` is the Tauri glue.

pub mod commands;
pub mod custom;
pub mod job;
pub mod state;
pub mod tracks;
pub mod weights;
