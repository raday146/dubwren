//! Exports. The finished song, the mix without mastering and the stems from the mix (SPEC §4.7.5):
//! `projects` runs them, `project` reads what one needs, `names` and `publish` make new files only.
//! Export Stems (§4.8.9), the prepped stems: `job` and `commands`. `finder` is "Show in Finder".

pub mod commands;
pub mod finder;
pub mod job;
pub mod names;
pub mod project;
pub mod projects;
pub mod publish;
