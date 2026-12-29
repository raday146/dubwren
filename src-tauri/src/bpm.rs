//! The project's tempo (SPEC.md §4.3, §4.4): the engine's estimate, or the user's correction
//! (½×, 2×, tap-tempo, typed), saved with its source into `source/source.json` and, once there is
//! one, the project's document.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use crate::engine::{engine_message, Engine};
use crate::project;
use crate::separate::commands::project_dir;
use crate::separate::store;

/// Spectral flux over at most five minutes of audio takes a few seconds.
const BPM_TIMEOUT: Duration = Duration::from_secs(60);

/// The editable range; `analyze.bpm` searches 60–200 and ½×/2× of that must stay valid.
const BPM_RANGE: std::ops::RangeInclusive<f64> = 20.0..=400.0;

fn source_json(project_dir: &Path) -> PathBuf {
    project_dir.join("source/source.json")
}

fn read_source(project_dir: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(source_json(project_dir))
        .map_err(|_| "This project has no imported source.".to_owned())?;
    serde_json::from_str(&text).map_err(|e| format!("The project's source.json is damaged: {e}"))
}

/// Read-modify-write of `source.json` happens one writer at a time (an estimate lands while the
/// user taps).
static SAVING: Mutex<()> = Mutex::new(());

fn check(value: f64, source: &str) -> Result<(), String> {
    if !value.is_finite() || !BPM_RANGE.contains(&value) {
        return Err(format!(
            "A tempo must be between {} and {} BPM.",
            BPM_RANGE.start(),
            BPM_RANGE.end()
        ));
    }
    if source != "estimated" && source != "user" {
        return Err(format!("Unknown tempo source `{source}`."));
    }
    Ok(())
}

/// Stores the tempo unless `keep_user` and the user already set one; returns what is stored.
fn store(project_dir: &Path, value: f64, source: &str, keep_user: bool) -> Result<Value, String> {
    check(value, source)?;
    let _one_at_a_time = SAVING.lock().unwrap_or_else(PoisonError::into_inner);
    let mut doc = read_source(project_dir)?;
    if keep_user && doc["bpm"]["source"] == "user" {
        return Ok(doc["bpm"].clone());
    }
    let bpm = json!({ "value": value, "source": source });
    if doc["bpm"] != bpm {
        doc["bpm"] = bpm;
        let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        std::fs::write(source_json(project_dir), text)
            .map_err(|e| format!("Could not save the tempo: {e}"))?;
    }
    project::set_bpm(project_dir, value, source)?;
    Ok(doc["bpm"].clone())
}

/// Saves `bpm: { value, source }` (`source` is `estimated` or `user`) into `source/source.json`.
///
/// # Errors
/// A user-facing message when the value or source is invalid or the project cannot be written.
pub fn save_bpm(project_dir: &Path, value: f64, source: &str) -> Result<(), String> {
    store(project_dir, value, source, false).map(|_| ())
}

/// Saves an engine estimate, never over a tempo the user set. Returns the stored `{ value, source }`.
///
/// # Errors
/// A user-facing message when the value is invalid or the project cannot be written.
pub fn save_estimate(project_dir: &Path, value: f64) -> Result<Value, String> {
    store(project_dir, value, "estimated", true)
}

/// Asks the engine for the tempo of the project's conformed source and saves it as `estimated`.
/// Returns the engine's `{ bpm, confidence, alternatives }`.
///
/// # Errors
/// A user-facing message when the project has no source or the engine finds no steady beat.
pub fn estimate_bpm(engine: &Engine, project_dir: &Path) -> Result<Value, String> {
    // Where the project is now: the `conformedWav` in `source.json` is where it was imported.
    let wav = store::conformed_source(project_dir);
    if !wav.is_file() {
        return Err("This project has no conformed source.".into());
    }
    let result = engine
        .call_with_timeout("analyze.bpm", json!({ "wav": wav }), BPM_TIMEOUT)
        .map_err(engine_message)?;
    let bpm = result["bpm"]
        .as_f64()
        .ok_or("The engine returned no tempo.")?;
    // The user may have set a tempo while the engine analysed: `project` is what is on disk.
    let project = save_estimate(project_dir, bpm)?;
    Ok(
        json!({ "bpm": result["bpm"], "confidence": result["confidence"], "alternatives": result["alternatives"], "project": project }),
    )
}

/// The UI's tempo estimate for a freshly imported project.
///
/// # Errors
/// A user-facing message (see [`estimate_bpm`]).
#[tauri::command]
pub async fn estimate_project_bpm(
    engine: tauri::State<'_, Arc<Engine>>,
    project_id: String,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || estimate_bpm(&engine, &project))
        .await
        .map_err(|e| e.to_string())?
}

/// Saves the tempo the user chose.
///
/// # Errors
/// A user-facing message when the tempo is invalid or cannot be saved.
#[tauri::command]
pub fn save_project_bpm(project_id: String, value: f64, source: String) -> Result<(), String> {
    save_bpm(&project_dir(&project_id)?, value, &source)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::testutil::Tmp;

    /// A project with an imported source; the folder goes away when the `Tmp` is dropped.
    fn project() -> Tmp {
        let tmp = Tmp::new("bpm");
        std::fs::create_dir_all(tmp.0.join("source")).unwrap();
        std::fs::write(
            source_json(&tmp.0),
            r#"{"sha256":"abc","durationSec":12.5,"conformedWav":"/x/source.44k1.wav"}"#,
        )
        .unwrap();
        tmp
    }

    fn saved(dir: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(source_json(dir)).unwrap()).unwrap()
    }

    #[test]
    fn saves_value_and_source_next_to_the_import_data() {
        let tmp = project();
        let dir = &tmp.0;
        save_bpm(dir, 84.0, "estimated").unwrap();
        save_bpm(dir, 168.0, "user").unwrap();
        let doc = saved(dir);
        assert_eq!(doc["bpm"], json!({ "value": 168.0, "source": "user" }));
        assert_eq!(doc["sha256"], "abc", "import data is kept");
    }

    #[test]
    fn an_estimate_never_overwrites_the_users_tempo() {
        let tmp = project();
        let dir = &tmp.0;
        assert_eq!(
            save_estimate(dir, 84.0).unwrap(),
            json!({ "value": 84.0, "source": "estimated" })
        );
        save_bpm(dir, 100.0, "user").unwrap();
        assert_eq!(
            save_estimate(dir, 84.0).unwrap(),
            json!({ "value": 100.0, "source": "user" })
        );
        assert_eq!(
            saved(dir)["bpm"],
            json!({ "value": 100.0, "source": "user" })
        );
    }

    #[test]
    fn the_same_estimate_again_writes_nothing() {
        let tmp = project();
        let dir = &tmp.0;
        let document = dir.join("project.json");
        std::fs::write(
            &document,
            r#"{"schemaVersion":4,"bpm":{"value":84,"source":"estimated"},"updatedAt":"then"}"#,
        )
        .unwrap();
        save_estimate(dir, 84.0).unwrap();
        let before = [source_json(dir), document.clone()].map(|p| std::fs::read(p).unwrap());
        let old = std::time::SystemTime::UNIX_EPOCH;
        for path in [source_json(dir), document.clone()] {
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(old).unwrap();
        }

        save_estimate(dir, 84.0).unwrap();

        for (path, bytes) in [source_json(dir), document.clone()].iter().zip(&before) {
            assert_eq!(&std::fs::read(path).unwrap(), bytes);
            assert_eq!(std::fs::metadata(path).unwrap().modified().unwrap(), old);
        }
        assert!(String::from_utf8_lossy(&before[1]).contains("then"));

        save_estimate(dir, 85.0).unwrap();
        assert!(!std::fs::read_to_string(document).unwrap().contains("then"));
    }

    #[test]
    fn rejects_nonsense_without_touching_the_project() {
        let tmp = project();
        let dir = &tmp.0;
        assert!(save_bpm(dir, 0.0, "user").is_err());
        assert!(save_bpm(dir, f64::NAN, "user").is_err());
        assert!(save_bpm(dir, 9000.0, "user").is_err());
        assert!(save_bpm(dir, 90.0, "guess").is_err());
        assert!(saved(dir).get("bpm").is_none());
    }

    #[test]
    fn refuses_a_folder_that_was_never_imported() {
        let err = save_bpm(Path::new("/nonexistent/dubwren"), 90.0, "user").unwrap_err();
        assert!(err.contains("no imported source"));
    }
}
