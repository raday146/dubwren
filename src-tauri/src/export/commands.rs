//! Tauri glue for Export Stems (Appendix A.1): `export_stems` and `export_show_in_finder`.
//! Events are the same `job://*` ones as a separation (A.2), with `kind: "export"`.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use super::finder::{show, Finder};
use super::job::run_export_job;
use crate::engine::Engine;
use crate::separate::commands::{project_dir, TauriSink};
use crate::separate::queue::Queues;
use crate::separate::service::{JobSink, Registry};

/// Starts an export of the project's prepped stems; progress and the outcome arrive as
/// `job://*` events. `settings` is the `StemExportSettings` of §4.8.9 (the engine validates it).
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn export_stems(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    settings: Value,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let (job_id, control) = registry.register("export", std::slice::from_ref(&project_id));
    let (engine, queues, registry, id) = (
        Arc::clone(&engine),
        Arc::clone(&queues),
        Arc::clone(&registry),
        job_id.clone(),
    );
    thread::spawn(move || {
        let sink: Arc<dyn JobSink> = Arc::new(TauriSink(app));
        run_export_job(
            &id,
            &project,
            &project_id,
            settings,
            &engine,
            &queues,
            &control,
            &sink,
        );
        registry.finish(&id);
    });
    Ok(json!({ "jobId": job_id }))
}

/// "Show in Finder": opens an export folder of the project.
///
/// # Errors
/// A user-facing message when the folder is not one of the project's exports.
#[tauri::command]
pub fn export_show_in_finder(project_id: String, dir: String) -> Result<(), String> {
    show(&Finder, &project_dir(&project_id)?, &PathBuf::from(dir))
}
