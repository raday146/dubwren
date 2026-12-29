//! Aux layers (SPEC §4.2, §4.4.4): a dropped loop or texture is copied into the project's
//! `layers/` and conformed to 44.1 kHz by the engine; a looping layer plays the seam-treated file
//! the engine builds, never the raw loop. The layer itself is a track of the `ProjectDocument`,
//! which the UI edits; nothing here writes `project.json`.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use crate::engine::{engine_message, Engine};
use crate::import::short_id;
use crate::peaks::{self, TrackFile};
use crate::separate::commands::project_dir;
use crate::separate::queue::Queues;

/// Decoding and conforming a long ambience bed; the import limit is 30 minutes (§4.3).
const IMPORT_TIMEOUT: Duration = Duration::from_secs(300);
const LOOP_TIMEOUT: Duration = Duration::from_secs(120);

/// What `layer_import` returns: the new track's identity, and its waveform.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerAdded {
    pub id: String,
    pub name: String,
    /// Project-relative, in `layers/`.
    pub file: String,
    pub track_file: TrackFile,
    pub warnings: Vec<String>,
}

/// A fresh track id: `aux-` and six hex digits, not yet a file in `layers/`.
pub(crate) fn new_id(project: &Path) -> String {
    loop {
        let id = format!("aux-{}", short_id());
        if !project.join("layers").join(format!("{id}.wav")).exists() {
            return id;
        }
    }
}

/// `layers/<name>`, and nothing that climbs out of it: the UI names the file of a layer.
fn layer_path(project: &Path, file: &str) -> Result<PathBuf, String> {
    let path = Path::new(file);
    let parts: Vec<_> = path.components().collect();
    let inside = parts.len() > 1
        && parts[0] == Component::Normal("layers".as_ref())
        && parts.iter().all(|c| matches!(c, Component::Normal(_)));
    if !inside {
        return Err("That is not a layer file of this project.".into());
    }
    Ok(project.join(path))
}

/// The waveform of a layer's file (project-relative), in `<project>/cache/peaks/layers/`.
///
/// # Errors
/// A user-facing message when the file is not a layer's or cannot be read.
pub fn track_file(
    engine: &Engine,
    project: &Path,
    name: &str,
    file: &str,
) -> Result<TrackFile, String> {
    peaks::track(
        engine,
        name,
        layer_path(project, file)?,
        &project.join("cache/peaks/layers"),
    )
}

/// Copies `input` into the project's `layers/` and builds its peaks.
///
/// # Errors
/// The engine's rejection message (no audio, too long, cannot decode), or what went wrong.
pub fn add_layer(engine: &Engine, project: &Path, input: &Path) -> Result<LayerAdded, String> {
    let id = new_id(project);
    let params = json!({ "input": input, "projectDir": project, "id": id });
    let added = engine
        .call_with_timeout("layer.import", params, IMPORT_TIMEOUT)
        .map_err(engine_message)?;
    let name = added["name"].as_str().unwrap_or("Layer").to_owned();
    let file = added["file"]
        .as_str()
        .ok_or("The engine's layer reply has no `file`.")?
        .to_owned();
    let warnings = added["warnings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| w.as_str().map(str::to_owned))
        .collect();
    let track_file = track_file(engine, project, &name, &file)?;
    Ok(LayerAdded {
        id,
        name,
        file,
        track_file,
        warnings,
    })
}

/// Adds a dropped or chosen file to the project as a layer's file.
///
/// # Errors
/// A user-facing message (see [`add_layer`]).
#[tauri::command]
pub async fn layer_import(
    engine: tauri::State<'_, Arc<Engine>>,
    queues: tauri::State<'_, Arc<Queues>>,
    project_id: String,
    path: String,
) -> Result<LayerAdded, String> {
    let project = project_dir(&project_id)?;
    let (engine, queues) = (Arc::clone(&engine), Arc::clone(&queues));
    tauri::async_runtime::spawn_blocking(move || {
        queues
            .engine
            .run(|| add_layer(&engine, &project, Path::new(&path)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The waveform of a layer already in the document, e.g. on reopening the project.
///
/// # Errors
/// A user-facing message (see [`track_file`]).
#[tauri::command]
pub async fn layer_file(
    engine: tauri::State<'_, Arc<Engine>>,
    project_id: String,
    name: String,
    file: String,
) -> Result<TrackFile, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || track_file(&engine, &project, &name, &file))
        .await
        .map_err(|e| e.to_string())?
}

/// What an engine build of a layer's file takes: the document as the UI has it, the layer's
/// project, and a directory of the project's `cache/` for the result.
fn build_params(doc: Value, track_id: &str, project: &Path, cache: &str) -> Value {
    json!({
        "doc": doc,
        "trackId": track_id,
        "projectDir": project,
        "outDir": project.join("cache").join(cache),
    })
}

/// Runs the engine's `method` (a build of a layer's file) on the engine queue.
async fn build(
    engine: &Arc<Engine>,
    queues: &Arc<Queues>,
    method: &'static str,
    cache: &'static str,
    doc: Value,
    track_id: String,
) -> Result<Value, String> {
    let project = project_dir(doc["id"].as_str().unwrap_or_default())?;
    let (engine, queues) = (Arc::clone(engine), Arc::clone(queues));
    tauri::async_runtime::spawn_blocking(move || {
        let params = build_params(doc, &track_id, &project, cache);
        queues.engine.run(|| {
            engine
                .call_with_timeout(method, params, LOOP_TIMEOUT)
                .map_err(engine_message)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The seam-treated file a looping layer plays (`layer.buildLoop`, §4.4.4), built from the
/// document as the UI has it now.
///
/// # Errors
/// The engine's message, e.g. for a loop region that is too short.
#[tauri::command]
pub async fn layer_build_loop(
    engine: tauri::State<'_, Arc<Engine>>,
    queues: tauri::State<'_, Arc<Queues>>,
    doc: Value,
    track_id: String,
) -> Result<Value, String> {
    build(&engine, &queues, "layer.buildLoop", "loops", doc, track_id).await
}

/// The duck control file of the key track (`hybrid.buildControl`, §4.8.13), built from the
/// document as the UI has it now; the mix plays it into the duck targets.
///
/// # Errors
/// The engine's message, e.g. for a layer that does not loop or a project without a bus.
#[tauri::command]
pub async fn hybrid_build_control(
    engine: tauri::State<'_, Arc<Engine>>,
    queues: tauri::State<'_, Arc<Queues>>,
    doc: Value,
    track_id: String,
) -> Result<Value, String> {
    build(
        &engine,
        &queues,
        "hybrid.buildControl",
        "control",
        doc,
        track_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_layer_file_is_inside_layers_and_nowhere_else() {
        let project = Path::new("/p/x-1a2b3c");
        assert_eq!(
            layer_path(project, "layers/aux-1.wav").unwrap(),
            project.join("layers/aux-1.wav")
        );
        for bad in [
            "",
            "layers",
            "stems/drums.wav",
            "layers/../project.json",
            "/etc/passwd",
            "../layers/a.wav",
        ] {
            assert!(layer_path(project, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_build_writes_into_its_own_directory_of_the_projects_cache() {
        let project = Path::new("/p/x-1a2b3c");
        let doc = json!({ "id": "x-1a2b3c" });
        for (cache, dir) in [("loops", "cache/loops"), ("control", "cache/control")] {
            let params = build_params(doc.clone(), "kit", project, cache);
            assert_eq!(params["outDir"], json!(project.join(dir)));
            assert_eq!(params["projectDir"], json!(project));
            assert_eq!(params["trackId"], "kit");
            assert_eq!(params["doc"], doc);
        }
    }

    #[test]
    fn a_new_id_names_a_file_nobody_has() {
        let dir = std::env::temp_dir().join(format!("dubwren-layers-{}", short_id()));
        std::fs::create_dir_all(dir.join("layers")).unwrap();
        let id = new_id(&dir);
        assert!(id.starts_with("aux-") && id.len() == 10, "{id}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
