//! The splitting model behind one interface (SPEC.md §2.8). Demucs is the only adapter; there is
//! no registry, choice or setting. A replacement is a second adapter and a change to [`active`].

pub mod demucs;

use std::fmt::Debug;
use std::path::{Path, PathBuf};

use crate::separate::errors::SepError;
use crate::separate::plan::{Plan, Request};

pub trait Splitter: Sync + Debug {
    fn name(&self) -> &'static str;
    /// The version inside the app.
    fn version(&self) -> &'static str;
    /// The interpreter, relative to the engine's folder in the app.
    fn interpreter(&self) -> &'static str;
    /// The weights of a model: path relative to the engine's folder, and SHA-256.
    fn weights(&self, model: &str) -> Vec<(String, String)>;
    /// The model of the standard quality, then of the high one.
    fn qualities(&self) -> [&'static str; 2];
    /// Stems a model made, including models no longer offered.
    fn stem_count(&self, model: &str) -> u64;

    /// Validates a request.
    ///
    /// # Errors
    /// A user-facing message when the request cannot be run.
    fn plan(&self, request: &Request, cpu: bool) -> Result<Plan, String>;
    /// The arguments after the interpreter. Never goes through a shell.
    fn split_args(&self, plan: &Plan, out_dir: &Path, input: &Path) -> Vec<String>;
    /// Variables on top of the app's isolated environment; `models_dir` holds the weights.
    fn env_vars(&self, models_dir: Option<&Path>) -> Vec<(String, String)>;
    /// Variables for the split only.
    fn split_env_vars(&self) -> Vec<(String, String)>;
    /// The percentage of a progress line, or `None` for any other output.
    fn progress(&self, line: &str) -> Option<u32>;
    /// Where the split leaves `<stem>.wav`.
    fn output_dir(&self, out_dir: &Path, model: &str) -> PathBuf;
    /// Words a failed run.
    fn classify(&self, tail: &[String], killed_by_signal: bool) -> SepError;
}

/// The adapter the app uses.
#[must_use]
pub fn active() -> &'static dyn Splitter {
    &demucs::Demucs
}
