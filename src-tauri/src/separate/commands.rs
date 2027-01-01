//! Tauri glue: `separate` and `job_cancel` (Appendix A.1) and the `job://*` events (A.2).

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use super::errors::SepError;
use super::plan::{Advanced, Request};
use super::queue::Queues;
use super::service::{run_job, EnvSpec, JobSink, Progress, Registry};
use crate::import::projects_root;
use crate::profile;
use crate::sidecar::{self, Sidecar};
use crate::splitter;

pub(crate) struct TauriSink(pub(crate) AppHandle);

impl JobSink for TauriSink {
    fn progress(&self, event: &Progress) {
        let _ = self.0.emit("job://progress", event);
    }

    fn done(&self, job_id: &str, result: &Value) {
        let _ = self
            .0
            .emit("job://done", json!({ "jobId": job_id, "result": result }));
    }

    fn stems(&self, job_id: &str, stage: &str, tracks: &Value) {
        let _ = self.0.emit(
            "job://stems",
            json!({ "jobId": job_id, "stage": stage, "tracks": tracks }),
        );
    }

    fn error(&self, job_id: &str, error: &SepError) {
        let _ = self.0.emit(
            "job://error",
            json!({
                "jobId": job_id,
                "code": error.code,
                "message": error.message,
                "retryable": error.retryable,
                "details": error.details,
            }),
        );
    }
}

/// `<projects root>/<id>`; the id is a folder name, never a path.
pub(crate) fn project_dir(project_id: &str) -> Result<PathBuf, String> {
    if project_id.is_empty() || project_id.contains(['/', '\\']) || project_id.starts_with('.') {
        return Err("Unknown project.".into());
    }
    let dir = projects_root()
        .ok_or("Cannot find your home folder.")?
        .join(project_id);
    dir.is_dir()
        .then_some(dir)
        .ok_or_else(|| "Unknown project.".to_owned())
}

/// The engine inside the app, with the bundled ffmpeg.
pub(crate) fn bundled_env(app: &AppHandle) -> Result<EnvSpec, String> {
    let ffmpeg = sidecar::path_of(Sidecar::Ffmpeg).map_err(|e| e.to_string())?;
    Ok(EnvSpec::bundled(
        splitter::active(),
        profile::app_splitter_dir(app),
        ffmpeg,
        sidecar::path_of(Sidecar::Ffprobe).ok(),
    ))
}

/// Starts a separation; progress and the outcome arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn separate(
    app: AppHandle,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    stem_count: u8,
    model: Option<String>,
    advanced: Option<Advanced>,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let env = bundled_env(&app)?;
    let request = Request {
        stem_count,
        model,
        advanced,
    };
    let (job_id, control) = registry.register("separate", std::slice::from_ref(&project_id));
    let (queues, registry, id) = (Arc::clone(&queues), Arc::clone(&registry), job_id.clone());
    thread::spawn(move || {
        run_job(
            &id,
            &project,
            &request,
            &env,
            &queues.separation,
            &control,
            &TauriSink(app),
        );
        registry.finish(&id);
    });
    Ok(json!({ "jobId": job_id }))
}

/// Cancels a queued or running job (kills the splitter's process group).
#[tauri::command]
pub fn job_cancel(registry: State<'_, Arc<Registry>>, job_id: String) {
    registry.cancel(&job_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_ids_are_folder_names_not_paths() {
        for bad in ["", "..", "../x", "a/b", ".hidden"] {
            assert!(project_dir(bad).is_err(), "{bad}");
        }
    }
}
