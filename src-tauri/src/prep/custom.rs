//! Custom Prep Presets (SPEC §4.8.12, Appendix A.1): save, rename, delete, the "Couldn't load"
//! list and "Reveal in Finder". The engine owns the files and every check (`prep.saveCustom`,
//! ...); this module finds the presets folder, hands it to the engine and shapes the calls.
//!
//! Custom presets reach the cards through `prep.listPresets` like the built-ins, so planning and
//! running one needs no special path.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::State;

use crate::engine::{Engine, EngineError};
use crate::export::finder::reveal;
use crate::profile;

/// The env var the engine reads its presets folder from.
pub const PRESETS_DIR_ENV: &str = "DUBWREN_PRESETS_DIR";

/// `<app data dir>/presets`: `DUBWREN_APP_DIR` when set, else
/// `~/Library/Application Support/<bundle-id>` (what Tauri's `app_data_dir` gives on macOS; the
/// id is dev-suffixed in a dev build).
#[must_use]
pub fn presets_dir_in(app_override: Option<OsString>, home: &Path) -> PathBuf {
    let app = app_override.map_or_else(
        || {
            home.join("Library/Application Support")
                .join(profile::identifier(cfg!(debug_assertions)))
        },
        PathBuf::from,
    );
    app.join("presets")
}

/// The presets folder for this process, or `None` when there is no `HOME`.
#[must_use]
pub fn presets_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let redirect = profile::dev_env(profile::APP_DIR_VAR);
    Some(presets_dir_in(redirect, &home))
}

/// Managed state: where the custom preset files live.
pub struct PresetsDir(pub Option<PathBuf>);

fn message(err: EngineError) -> String {
    match err {
        EngineError::Rpc { message, .. } => message,
        other => format!("The prep engine stopped: {other}."),
    }
}

/// Files that failed their load-time check: `[{ file, path, reason }]`.
///
/// # Errors
/// A user-facing message when the engine cannot be reached.
pub fn failures(engine: &Engine) -> Result<Vec<Value>, String> {
    let result = engine
        .call("prep.customFailures", json!({}))
        .map_err(message)?;
    serde_json::from_value(result).map_err(|e| format!("The engine's answer is damaged: {e}"))
}

/// `prep_save_custom`.
///
/// # Errors
/// The engine's message (bad value with its JSON path, name taken without `overwrite`, ...).
pub fn save(
    engine: &Engine,
    base_preset_id: &str,
    name: &str,
    values: &Value,
    overwrite: bool,
) -> Result<Value, String> {
    let params = json!({
        "basePresetId": base_preset_id,
        "name": name,
        "values": values,
        "overwrite": overwrite,
    });
    engine.call("prep.saveCustom", params).map_err(message)
}

/// Runs a blocking engine call off the UI thread.
async fn blocking<T: Send + 'static>(
    engine: &State<'_, Arc<Engine>>,
    f: impl FnOnce(&Engine) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let engine = Arc::clone(engine);
    tauri::async_runtime::spawn_blocking(move || f(&engine))
        .await
        .map_err(|e| e.to_string())?
}

/// Custom Prep Preset files that could not be loaded, with the reason.
///
/// # Errors
/// A user-facing message when the engine cannot be reached.
#[tauri::command]
pub async fn prep_custom_failures(engine: State<'_, Arc<Engine>>) -> Result<Vec<Value>, String> {
    blocking(&engine, failures).await
}

/// "Save as Custom Prep Preset…": a full snapshot of the base with the given values.
///
/// # Errors
/// The engine's message; saving over an existing name needs `overwrite`.
#[tauri::command]
pub async fn prep_save_custom(
    engine: State<'_, Arc<Engine>>,
    base_preset_id: String,
    name: String,
    values: Value,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    blocking(&engine, move |e| {
        save(
            e,
            &base_preset_id,
            &name,
            &values,
            overwrite.unwrap_or(false),
        )
    })
    .await
}

/// Renames a custom preset (its id and file stay).
///
/// # Errors
/// The engine's message.
#[tauri::command]
pub async fn prep_rename_custom(
    engine: State<'_, Arc<Engine>>,
    id: String,
    name: String,
) -> Result<(), String> {
    blocking(&engine, move |e| {
        e.call("prep.renameCustom", json!({ "id": id, "name": name }))
            .map(|_| ())
            .map_err(message)
    })
    .await
}

/// Deletes a custom preset's file; prepped files in projects are left alone.
///
/// # Errors
/// The engine's message.
#[tauri::command]
pub async fn prep_delete_custom(engine: State<'_, Arc<Engine>>, id: String) -> Result<(), String> {
    blocking(&engine, move |e| {
        e.call("prep.deleteCustom", json!({ "id": id }))
            .map(|_| ())
            .map_err(message)
    })
    .await
}

/// "Reveal in Finder" for a file in the presets folder.
///
/// # Errors
/// A user-facing message for a name outside the folder or when Finder cannot be opened.
#[tauri::command]
pub fn prep_reveal_custom(dir: State<'_, PresetsDir>, file: String) -> Result<(), String> {
    let folder = dir.0.as_ref().ok_or("There is no presets folder.")?;
    let plain = Path::new(&file)
        .file_name()
        .is_some_and(|n| n == file.as_str());
    if !plain || !file.ends_with(".json") {
        return Err(format!("{file:?} is not a Prep Preset file."));
    }
    reveal(&folder.join(&file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_presets_folder_follows_the_app_dir_override_else_application_support() {
        let home = Path::new("/Users/someone");
        assert_eq!(
            presets_dir_in(Some("/tmp/app".into()), home),
            Path::new("/tmp/app/presets")
        );
        assert_eq!(
            presets_dir_in(None, home),
            Path::new(
                "/Users/someone/Library/Application Support/io.github.raday146.dubwren.dev/presets"
            )
        );
    }
}
