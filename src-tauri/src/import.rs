//! Importing a dropped audio file (SPEC.md §4.2, §4.3): make the project folder, then let the
//! engine's `analyze.importSource` fill `source/`. A rejected file leaves no folder behind.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

use crate::engine::{engine_message, Engine};
use crate::profile;
use crate::separate::queue::Queues;

/// Decoding, resampling and measuring 30 minutes of audio takes about a minute (Spike S4 will
/// confirm on the frozen engine).
const IMPORT_TIMEOUT: Duration = Duration::from_secs(300);

/// `~/Music/Dubwren/Projects` (SPEC.md §4.2); `./.dev-data/Projects` in a dev build (§8.1).
#[must_use]
pub fn projects_root() -> Option<PathBuf> {
    profile::projects_dir(cfg!(debug_assertions))
}

/// `Cool Loop (v2).mp3` -> `cool-loop-v2`.
fn slug(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .map_or_else(String::new, |s| s.to_string_lossy().to_lowercase());
    let dashed: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = dashed
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug: String = slug.chars().take(40).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { "untitled" } else { slug }.to_owned()
}

/// Six hex digits, enough to tell two imports of the same file name apart.
pub(crate) fn short_id() -> String {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    format!("{:06x}", hasher.finish() & 0xff_ffff)
}

/// The reverse of `<slug>-<shortid>`, for a project with no stored name.
pub(crate) fn name_from_id(id: &str) -> &str {
    match id.rsplit_once('-') {
        Some((name, short)) if short.len() == 6 => name,
        _ => id,
    }
}

/// Creates `<projects_root>/<slug>-<shortid>/`, imports `input` into it and returns the engine's
/// result plus `projectDir`. On failure the folder is removed and the message is user-facing.
///
/// # Errors
/// The engine's rejection message, or a description of what went wrong.
pub fn import_source(engine: &Engine, input: &Path, projects_root: &Path) -> Result<Value, String> {
    let file_name = input
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let project_dir = projects_root.join(format!("{}-{}", slug(&file_name), short_id()));
    std::fs::create_dir_all(&project_dir)
        .map_err(|e| format!("Could not create the project folder: {e}"))?;
    let params = json!({ "input": input, "projectDir": project_dir });
    match engine.call_with_timeout("analyze.importSource", params, IMPORT_TIMEOUT) {
        Ok(mut result) => {
            result["projectDir"] = json!(project_dir);
            Ok(result)
        }
        Err(err) => {
            let _ = std::fs::remove_dir_all(&project_dir);
            Err(engine_message(err))
        }
    }
}

/// The UI's drop handler: imports a dropped file into a new project under `~/Music/Dubwren`.
///
/// # Errors
/// A user-facing message when the file is rejected or the import fails.
#[tauri::command]
pub async fn import_dropped_file(
    engine: tauri::State<'_, Arc<Engine>>,
    queues: tauri::State<'_, Arc<Queues>>,
    path: String,
) -> Result<Value, String> {
    let (engine, queues) = (Arc::clone(&engine), Arc::clone(&queues));
    let root = projects_root().ok_or("Cannot find your home folder.")?;
    // Engine jobs share their own two-slot queue (§4.3).
    tauri::async_runtime::spawn_blocking(move || {
        queues
            .engine
            .run(|| import_source(&engine, Path::new(&path), &root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::slug;

    #[test]
    fn slug_is_a_short_lowercase_file_name_stem() {
        assert_eq!(slug("Cool Loop (v2).mp3"), "cool-loop-v2");
        assert_eq!(slug("日本語.wav"), "untitled");
        assert_eq!(slug(&format!("{}.wav", "a".repeat(80))).len(), 40);
    }
}
