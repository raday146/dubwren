//! The bundled sidecars (SPEC.md §2.6): `ffmpeg`, `ffprobe` and `uv`.
//!
//! Core spawns them directly (the supervisor owns child processes, §2.3); the webview never does,
//! so no shell-plugin capability is granted. The pinned versions come from
//! `scripts/sidecars.json`, the same file `scripts/fetch-sidecars.sh` downloads from, so the
//! Prep Preset hash (§4.8.5) can include the ffmpeg version.

use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

use crate::profile;

const MANIFEST: &str = include_str!("../../scripts/sidecars.json");

/// A binary shipped inside the app bundle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sidecar {
    Ffmpeg,
    Ffprobe,
    Uv,
}

impl Sidecar {
    pub const ALL: [Sidecar; 3] = [Sidecar::Ffmpeg, Sidecar::Ffprobe, Sidecar::Uv];

    /// The name Tauri gives the bundled binary (the `externalBin` entry without its folder).
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Sidecar::Ffmpeg => "ffmpeg",
            Sidecar::Ffprobe => "ffprobe",
            Sidecar::Uv => "uv",
        }
    }

    /// The manifest archive this binary ships in (ffmpeg and ffprobe share one).
    fn archive(self) -> &'static str {
        match self {
            Sidecar::Ffmpeg | Sidecar::Ffprobe => "ffmpeg",
            Sidecar::Uv => "uv",
        }
    }

    fn version_flag(self) -> &'static str {
        match self {
            Sidecar::Ffmpeg | Sidecar::Ffprobe => "-version",
            Sidecar::Uv => "--version",
        }
    }
}

#[derive(Debug)]
pub enum SidecarError {
    /// The binary is not next to the app executable (run `just fetch-sidecars`).
    NotFound(Sidecar),
    Spawn(Sidecar, std::io::Error),
    Failed(Sidecar, String),
    UnexpectedOutput(Sidecar, String),
}

impl fmt::Display for SidecarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(s) => write!(
                f,
                "sidecar {} not found next to the app executable",
                s.name()
            ),
            Self::Spawn(s, e) => write!(f, "could not spawn {}: {e}", s.name()),
            Self::Failed(s, stderr) => write!(f, "{} exited with an error: {stderr}", s.name()),
            Self::UnexpectedOutput(s, out) => {
                write!(f, "{}: cannot read a version from {out:?}", s.name())
            }
        }
    }
}

impl std::error::Error for SidecarError {}

fn manifest() -> Value {
    serde_json::from_str(MANIFEST).expect("sidecars.json is valid JSON")
}

/// The version recorded in `scripts/sidecars.json`.
///
/// # Panics
/// Panics if the manifest, which is embedded at build time, lacks the archive.
#[must_use]
pub fn pinned_version(sidecar: Sidecar) -> String {
    manifest()["archives"]
        .as_array()
        .and_then(|all| all.iter().find(|a| a["name"] == sidecar.archive()))
        .and_then(|a| a["version"].as_str())
        .unwrap_or_else(|| panic!("sidecars.json has no version for {}", sidecar.name()))
        .to_owned()
}

/// Where the bundled binary lives: next to the app executable, where Tauri puts sidecars. In dev
/// and test builds the executable can sit deeper in `target/`, so fall back to the fetched copy.
///
/// # Errors
/// Fails if the binary is not there (run `just fetch-sidecars`).
pub fn path_of(sidecar: Sidecar) -> Result<PathBuf, SidecarError> {
    let exe = std::env::current_exe().map_err(|e| SidecarError::Spawn(sidecar, e))?;
    let fetched =
        cfg!(debug_assertions).then(|| PathBuf::from(profile::SOURCE_DIR).join("binaries"));
    locate(sidecar, exe.parent(), fetched.as_deref())
}

/// The sidecar in the bundle folder, else in the dev binaries folder. Nowhere else: a program of
/// the same name on `PATH` is never used (SPEC §2.6).
///
/// # Errors
/// `NotFound` when neither folder has it.
pub fn locate(
    sidecar: Sidecar,
    bundle: Option<&Path>,
    dev_binaries: Option<&Path>,
) -> Result<PathBuf, SidecarError> {
    let bundled = bundle.map(|dir| dir.join(sidecar.name()));
    let fetched = dev_binaries.map(|dir| {
        let triple = manifest()["target"].as_str().unwrap_or_default().to_owned();
        dir.join(format!("{}-{triple}", sidecar.name()))
    });
    bundled
        .into_iter()
        .chain(fetched)
        .find(|p| p.is_file())
        .ok_or(SidecarError::NotFound(sidecar))
}

/// Spawns the sidecar with its version flag and returns the bare version, e.g. `9.0.2`.
///
/// # Errors
/// Fails if the binary is missing, cannot be spawned, exits non-zero or prints no version.
pub fn version(sidecar: Sidecar) -> Result<String, SidecarError> {
    let output = Command::new(path_of(sidecar)?)
        .arg(sidecar.version_flag())
        .output()
        .map_err(|e| SidecarError::Spawn(sidecar, e))?;
    if !output.status.success() {
        return Err(SidecarError::Failed(
            sidecar,
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_version(&stdout)
        .ok_or_else(|| SidecarError::UnexpectedOutput(sidecar, stdout.into_owned()))
}

/// First line is `ffmpeg version 9.0.2 Copyright…`, `ffprobe version …` or `uv 0.13.15 (…)`.
/// A build's `--extra-version` tag (`9.0.2-full`) is not part of the version.
fn parse_version(banner: &str) -> Option<String> {
    let mut words = banner.lines().next()?.split_whitespace();
    let first = words.next()?;
    let token = if first == "uv" {
        words.next()?
    } else {
        words.nth(1)?
    };
    Some(token.split('-').next()?.to_owned())
}

#[cfg(test)]
mod tests {
    use super::parse_version;

    #[test]
    fn reads_ffmpeg_and_uv_banners() {
        assert_eq!(
            parse_version("ffmpeg version 9.0.2 Copyright (c) 2000-2026").as_deref(),
            Some("9.0.2")
        );
        assert_eq!(
            parse_version("ffprobe version 9.0.2 Copyright").as_deref(),
            Some("9.0.2")
        );
        assert_eq!(
            parse_version("uv 0.13.15 (4beab0863 2026-12-12 aarch64-apple-darwin)").as_deref(),
            Some("0.13.15")
        );
        assert_eq!(
            parse_version("ffmpeg version 9.0.2-full Copyright (c) 2000-2026").as_deref(),
            Some("9.0.2")
        );
        assert_eq!(parse_version(""), None);
    }
}
