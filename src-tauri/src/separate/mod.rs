//! Separating a project into raw stems (SPEC.md §4.2, §4.3, ADR 0005).
//!
//! `plan` is pure (flags, cache key, Demucs argv), `progress` parses tqdm bars, `errors` maps
//! stderr to `E_SEP_*`, `wav` and `store` verify and place the output, `run` supervises the
//! Demucs process, `queue` holds the job slots, `service` ties them into one job and
//! `commands` is the Tauri glue (Appendix A.1 `separate`, `job_cancel`; A.2 `job://*`).

pub mod commands;
pub mod errors;
pub mod plan;
pub mod progress;
pub mod queue;
pub mod run;
pub mod service;
pub mod store;
pub mod wav;
