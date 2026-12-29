//! The Library (SPEC.md §5.2): the projects under `import::projects_root` and the waveform of a
//! project's source.

use std::cmp::Reverse;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use objc2_foundation::{NSFileManager, NSURL};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::engine::Engine;
use crate::export::project as export;
use crate::import::{name_from_id, projects_root};
use crate::peaks::{self, TrackFile};
use crate::project;
use crate::separate::commands::project_dir;
use crate::splitter;

/// One project of the Library: the import's `source.json` and where it lives.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(skip_deserializing)]
    pub project_dir: PathBuf,
    /// Empty in records from before names were stored.
    #[serde(default)]
    pub name: String,
    pub sr: u32,
    pub channels: u32,
    pub duration_sec: f64,
    pub lufs_i: Option<f64>,
    pub true_peak_dbtp: Option<f64>,
    #[serde(default)]
    pub warnings: Vec<String>,
    /// When the file came in, in milliseconds since 1970 (0 when unknown).
    #[serde(skip_deserializing)]
    pub imported_at: u64,
    /// "Last saved": the document's `updatedAt`, or `imported_at` without one.
    #[serde(skip_deserializing)]
    pub saved_at: u64,
    #[serde(skip_deserializing)]
    pub bpm: Option<f64>,
    /// 4 or 6; `None` until the song is separated.
    #[serde(skip_deserializing)]
    pub stem_count: Option<u64>,
    /// The drums are out and kept as a guide.
    #[serde(skip_deserializing)]
    pub has_guide: bool,
    #[serde(skip_deserializing)]
    pub has_drum_loop: bool,
    /// The source's coarsest peak file (stereo), when it was built before.
    #[serde(skip_deserializing)]
    pub peaks: Option<PathBuf>,
    /// The Master Preset it is finished with; the default one when it was never mastered.
    #[serde(skip_deserializing)]
    pub sound: String,
    /// Why it cannot be exported, or `None` when it can.
    #[serde(skip_deserializing)]
    pub export_problem: Option<String>,
}

fn source_peaks_dir(project_dir: &Path) -> PathBuf {
    project_dir.join("cache/peaks/source")
}

/// The most stems a separation left in `stems/`, for a song that no Prep Preset has run on.
fn stems_on_disk(dir: &Path) -> Option<u64> {
    std::fs::read_dir(dir.join("stems"))
        .ok()?
        .flatten()
        .filter_map(|folder| {
            let bytes = std::fs::read(folder.path().join("separation.json")).ok()?;
            let record: Value = serde_json::from_slice(&bytes).ok()?;
            Some(splitter::active().stem_count(record["model"].as_str()?))
        })
        .max()
}

/// What a song's card shows beyond its import (SPEC §5.3). It only reads: a document that is
/// missing, damaged or newer is neither written nor migrated, and the import facts stand in.
fn add_card_facts(dir: &Path, project: &mut Project) {
    let (doc, problem) = match export::read(dir) {
        Ok(doc) => {
            let problem = export::problem(dir, &doc);
            (doc, problem)
        }
        Err(why) => (project::build(dir).unwrap_or_default(), Some(why)),
    };
    project.export_problem = problem;
    project.sound = export::master(&doc)["presetId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    project.saved_at = doc["updatedAt"]
        .as_str()
        .and_then(|at| OffsetDateTime::parse(at, &Rfc3339).ok())
        .and_then(|at| u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok())
        .unwrap_or(project.imported_at);
    project.bpm = doc["bpm"]["value"].as_f64();
    project.stem_count = doc["separation"]["stemCount"]
        .as_u64()
        .or_else(|| stems_on_disk(dir));
    let tracks = doc["tracks"].as_array().map_or(&[][..], Vec::as_slice);
    project.has_guide = tracks
        .iter()
        .any(|t| t["id"].as_str().is_some_and(|id| id.ends_with(".guide")));
    project.has_drum_loop = tracks.iter().any(|t| t["drumLoop"].is_object());
    project.peaks =
        Some(source_peaks_dir(dir).join(format!("source.44k1.{}.peaks", peaks::COARSEST)))
            .filter(|path| path.is_file());
}

/// The project in `dir`, dated by when its file came in.
fn summary(dir: &Path) -> Option<Project> {
    let source = dir.join("source");
    let bytes = std::fs::read(source.join("source.json")).ok()?;
    let mut project: Project = serde_json::from_slice(&bytes).ok()?;
    if project.name.is_empty() {
        name_from_id(&dir.file_name()?.to_string_lossy()).clone_into(&mut project.name);
    }
    dir.clone_into(&mut project.project_dir);
    // `source.json` is rewritten when the tempo is saved; the decoded WAV never is.
    let imported = std::fs::metadata(source.join("source.wav"))
        .and_then(|m| m.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    project.imported_at = imported
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0));
    add_card_facts(dir, &mut project);
    Some(project)
}

/// Every imported project under `root`, the last saved first. Folders without a readable import record
/// are left out.
#[must_use]
pub fn list_projects(root: &Path) -> Vec<Project> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut projects: Vec<Project> = entries
        .filter_map(|entry| summary(&entry.ok()?.path()))
        .collect();
    projects.sort_by_key(|project| Reverse((project.saved_at, project.imported_at)));
    projects
}

/// Builds (or reuses) the peak files of the conformed source, in `<project>/cache/peaks/source/`.
///
/// # Errors
/// A user-facing message when the source cannot be read.
pub fn source_track(engine: &Engine, project_dir: &Path) -> Result<TrackFile, String> {
    peaks::track(
        engine,
        "source",
        project_dir.join("source/source.44k1.wav"),
        &source_peaks_dir(project_dir),
    )
}

/// Moves `dir` to the macOS Trash and returns where it went.
fn trash(dir: &Path) -> Result<PathBuf, String> {
    let url = NSURL::from_directory_path(dir).ok_or("Cannot read the song's folder name.")?;
    let mut trashed = None;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, Some(&mut trashed))
        .map_err(|e| format!("Could not move the song to the Trash: {e}"))?;
    trashed
        .and_then(|url| url.to_file_path())
        .ok_or_else(|| "The song is in the Trash, but macOS did not say where.".to_owned())
}

/// A card's Delete (SPEC §5.3): the song's folder goes to the Trash, never deleted outright.
///
/// # Errors
/// When there is no such project or macOS cannot move it.
#[tauri::command]
pub async fn project_trash(project_id: String) -> Result<(), String> {
    trash(&project_dir(&project_id)?).map(drop)
}

/// The Library's project list.
///
/// # Errors
/// When there is no home folder.
#[tauri::command]
pub async fn project_list() -> Result<Vec<Project>, String> {
    let root = projects_root().ok_or("Cannot find your home folder.")?;
    Ok(list_projects(&root))
}

/// The waveform at the top of the Split screen (SPEC §5.3).
///
/// # Errors
/// A user-facing message (see [`source_track`]).
#[tauri::command]
pub async fn source_waveform(
    engine: tauri::State<'_, Arc<Engine>>,
    project_id: String,
) -> Result<TrackFile, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || source_track(&engine, &project))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod trash_tests {
    use super::*;

    #[test]
    fn a_song_folder_goes_to_the_trash_and_is_not_deleted() {
        let name = format!("dubwren-trash-test-{}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(dir.join("source")).unwrap();
        std::fs::write(dir.join("source/source.json"), "{}").unwrap();

        let trashed = trash(&dir).unwrap();

        assert!(!dir.exists());
        assert!(trashed.join("source/source.json").is_file());
        // The test's own folder; nothing else in the Trash is touched.
        std::fs::remove_dir_all(trashed).unwrap();
    }
}
