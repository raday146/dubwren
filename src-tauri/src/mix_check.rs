//! The Mix check (SPEC §4.7.7, Appendix A.1): one job that has the engine render the whole song,
//! mastered, and then measure it. It changes nothing in the project.

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::auto_match::pct;
use crate::drum_loop::{call_reporting, engine_err, failed, read_document, start, Report};
use crate::engine::{engine_message, Engine};
use crate::scratch::{Records, Scratch};
use crate::separate::commands::project_dir;
use crate::separate::errors::SepError;
use crate::separate::queue::Queues;
use crate::separate::service::Registry;

/// A 30-minute song takes minutes at worst; this is for a stuck engine.
const RENDER_TIMEOUT: Duration = Duration::from_secs(600);
const CHECK_TIMEOUT: Duration = Duration::from_secs(300);
/// An id is made without reading audio, but after the calls ahead of it.
const ID_TIMEOUT: Duration = Duration::from_secs(120);
/// Where the check has its own name for the finished song, at 44.1 kHz (the limiter keeps 48 kHz
/// under the same ceiling). The song itself is the one the exact preview is cut from (§4.7.3).
const FOLDER: &str = "renders/previews";
/// How much of the job the render is.
const RENDERING: f64 = 0.9;

/// Renders the project as it is saved and measures the result. Returns the `MixCheckResult`.
///
/// # Errors
/// `E_MIX_CHECK_FAILED` with the reason, worded for the user.
pub fn run(
    engine: &Engine,
    records: &Records,
    project: &Path,
    report: Report<'_>,
) -> Result<Value, SepError> {
    let doc = read_document(project).map_err(|m| failed("E_MIX_CHECK_FAILED", m))?;
    let folder = project.join(FOLDER);
    // A folder of its own: two checks can be at work at once.
    let scratch = fs::create_dir_all(&folder)
        .and_then(|()| Scratch::new(records, &folder))
        .map_err(|e| {
            let why = format!("The song could not be rendered: {e}");
            failed("E_MIX_CHECK_FAILED", why)
        })?;
    let wav = scratch.path().join("song.wav");
    report("rendering", 1);
    let params = json!({ "doc": doc, "projectDir": project, "out": wav });
    call_reporting(
        engine,
        "render.finished",
        params,
        RENDER_TIMEOUT,
        &|_, fraction| report("rendering", pct(fraction * RENDERING).max(1)),
    )
    .map_err(|e| engine_err("E_MIX_CHECK_FAILED", e))?;
    report("checking", pct(RENDERING));
    let params = json!({ "wav": wav, "doc": doc, "projectDir": project });
    engine
        .call_with_timeout("analyze.mixCheck", params, CHECK_TIMEOUT)
        .map_err(|e| engine_err("E_MIX_CHECK_FAILED", e))
}

/// Starts "Check the song"; progress (`kind: "analyze"`) and the outcome (`MixCheckResult`)
/// arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn mix_check(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    records: State<'_, Records>,
    project_id: String,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let (engine, records) = (Arc::clone(&engine), records.inner().clone());
    Ok(start(
        app,
        &queues,
        &registry,
        "analyze",
        &project_id,
        move |report| run(&engine, &records, &project, report),
    ))
}

/// The `renderId` a check of `doc` would have; `doc` need not be saved.
///
/// # Errors
/// The engine's message, such as a missing file.
pub fn render_id(engine: &Engine, project: &Path, doc: &Value) -> Result<String, String> {
    let params = json!({ "doc": doc, "projectDir": project });
    let reply = engine
        .call_with_timeout("analyze.mixCheckId", params, ID_TIMEOUT)
        .map_err(engine_message)?;
    reply["renderId"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "The engine's reply has no `renderId`.".to_owned())
}

/// The `renderId` of the document as the UI has it now: another one than the last check's means
/// that the project changed since.
///
/// # Errors
/// A user-facing message (see [`render_id`]).
#[tauri::command]
pub async fn mix_check_id(
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    doc: Value,
) -> Result<String, String> {
    let project = project_dir(doc["id"].as_str().unwrap_or_default())?;
    let (engine, queues) = (Arc::clone(&engine), Arc::clone(&queues));
    tauri::async_runtime::spawn_blocking(move || {
        queues.engine.run(|| render_id(&engine, &project, &doc))
    })
    .await
    .map_err(|e| e.to_string())?
}
