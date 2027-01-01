//! Tauri glue for the Prep Presets (Appendix A.1). Events are the same `job://*` ones as a
//! separation (A.2) plus `job://stems` (stem rows after each stage).

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, State};

use super::job::{list_presets, plan_for, run_prep_job, Context, PrepRequest};
use super::state::{self, AppliedPrep};
use super::tracks::{self, PrepTrack};
use crate::engine::Engine;
use crate::separate::commands::{bundled_env, project_dir, TauriSink};
use crate::separate::plan::Advanced;
use crate::separate::queue::Queues;
use crate::separate::service::Registry;

/// The built-in Prep Presets, Raw Stems first.
///
/// # Errors
/// A user-facing message when the engine cannot be reached.
#[tauri::command]
pub async fn prep_list_presets(engine: State<'_, Arc<Engine>>) -> Result<Vec<Value>, String> {
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || list_presets(&engine))
        .await
        .map_err(|e| e.to_string())?
}

fn request(
    preset_id: String,
    params: Option<Map<String, Value>>,
    quality: String,
    advanced: Option<Advanced>,
) -> PrepRequest {
    PrepRequest {
        preset_id,
        params: params.unwrap_or_default(),
        quality,
        advanced,
    }
}

/// What a run with these settings would do (`PrepPlan`, §4.8.5). Never writes, never separates.
///
/// # Errors
/// A user-facing message: unknown project or preset, a knob value out of range, or a quality
/// the preset does not allow.
#[tauri::command]
pub async fn prep_plan(
    engine: State<'_, Arc<Engine>>,
    project_id: String,
    preset_id: String,
    params: Option<Map<String, Value>>,
    quality: String,
    advanced: Option<Advanced>,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    let req = request(preset_id, params, quality, advanced);
    tauri::async_runtime::spawn_blocking(move || {
        plan_for(&engine, &project, &req)
            .map(|(_, plan)| plan)
            .map_err(|e| e.message)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Starts the combined job; progress and the outcome arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn prep_run(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    preset_id: String,
    params: Option<Map<String, Value>>,
    quality: String,
    advanced: Option<Advanced>,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    // The job asks for the engine only when the plan says to separate.
    let env = bundled_env(&app).ok();
    let req = request(preset_id, params, quality, advanced);
    let (job_id, control) = registry.register("prep", std::slice::from_ref(&project_id));
    let (engine, queues, registry, id) = (
        Arc::clone(&engine),
        Arc::clone(&queues),
        Arc::clone(&registry),
        job_id.clone(),
    );
    thread::spawn(move || {
        let ctx = Context {
            engine: &engine,
            queues: &queues,
            env: env.as_ref(),
        };
        run_prep_job(&id, &project, &req, &ctx, &control, &TauriSink(app));
        registry.finish(&id);
    });
    Ok(json!({ "jobId": job_id }))
}

/// Which side of a track's Raw / Prep toggle plays.
///
/// # Errors
/// A user-facing message for an unknown track or a track without a prepped file.
#[tauri::command]
pub fn prep_set_variant(
    project_id: String,
    track_id: String,
    variant: String,
) -> Result<(), String> {
    state::set_variant(&project_dir(&project_id)?, &track_id, &variant)
}

/// What made the project's stems (`None` before the first run): the preset, its knobs, quality.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn prep_applied(project_id: String) -> Result<Option<AppliedPrep>, String> {
    Ok(state::load(&project_dir(&project_id)?)?.map(|s| s.applied))
}

/// The rows of the project's last prep run (`None` before the first), e.g. after a restart.
///
/// # Errors
/// A user-facing message when a file cannot be read.
#[tauri::command]
pub async fn prep_tracks(
    engine: State<'_, Arc<Engine>>,
    project_id: String,
) -> Result<Option<Vec<PrepTrack>>, String> {
    let project: PathBuf = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || {
        state::load(&project)?
            .map(|s| tracks::rows(&engine, &project, &s))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
