//! "Make exact preview" (SPEC §4.7.3, Appendix A.1): one job that has the engine cut a part of the
//! finished song. The engine keeps that song in the project's `cache/master/`, so only the first
//! preview after a change renders.

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::auto_match::pct;
use crate::drum_loop::{
    call_cancellable_reporting, engine_err, failed, read_document, start_cancellable, Report,
};
use crate::engine::{Engine, EngineError};
use crate::separate::commands::project_dir;
use crate::separate::errors::{SepError, CANCELLED};
use crate::separate::queue::Queues;
use crate::separate::service::Registry;

/// A 30-minute song takes minutes at worst; this is for a stuck engine.
const RENDER_TIMEOUT: Duration = Duration::from_secs(600);
const FOLDER: &str = "cache/master";

/// Cuts `start_sec` to `end_sec` from the finished song of the project as it is saved. Returns
/// `{ path, startSec, durationSec, lufsI, shortTermMaxLufs, truePeakDbtp, lra, mixLufsI,
/// songMixLufsI, renderMs }`.
/// Setting `cancel` stops the engine.
///
/// # Errors
/// `E_PREVIEW_FAILED` with the reason, worded for the user, or `E_JOB_CANCELLED`.
pub fn run(
    engine: &Engine,
    project: &Path,
    (start_sec, end_sec): (f64, f64),
    cancel: &AtomicBool,
    report: Report<'_>,
) -> Result<Value, SepError> {
    let doc = read_document(project).map_err(|m| failed("E_PREVIEW_FAILED", m))?;
    report("rendering", 1);
    let params = json!({
        "doc": doc, "projectDir": project,
        "range": { "startSec": start_sec, "endSec": end_sec },
    });
    let mut result = call_cancellable_reporting(
        engine,
        "render.preview",
        params,
        RENDER_TIMEOUT,
        cancel,
        || || remove_halves(&project.join(FOLDER)),
        &|_, fraction| report("rendering", pct(fraction).max(1)),
    )
    .map_err(|e| match e {
        EngineError::Cancelled => SepError::new(CANCELLED, "Cancelled.", true),
        other => engine_err("E_PREVIEW_FAILED", other),
    })?;
    result["startSec"] = json!(start_sec);
    Ok(result)
}

/// What a killed engine leaves half written: its own names only, as `finished.py` has them, such as
/// `<32 hex digits>.wav.tmp` for a song and `<32 hex digits>-<from>-<to>.wav.tmp` for a preview.
fn is_half(name: &str) -> bool {
    let whole = |s: &&str| s.ends_with(".wav") || s.ends_with(".npy");
    let Some(stem) = name.strip_suffix(".tmp").filter(whole) else {
        return false;
    };
    let mut parts = stem[..stem.len() - 4].split('-');
    let key = parts.next().unwrap_or_default();
    key.len() == 32
        && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && parts.all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Frees the space at once; the engine itself would do it only before its next render.
fn remove_halves(folder: &Path) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(is_half) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Starts "Make exact preview"; progress (`kind: "render"`) and the outcome (see [`run`]) arrive
/// as `job://*` events. `job_cancel` ends it at once.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn render_preview(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    start_sec: f64,
    end_sec: f64,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    Ok(start_cancellable(
        app,
        &queues,
        &registry,
        "render",
        &project_id,
        move |report, cancel| run(&engine, &project, (start_sec, end_sec), cancel, report),
    ))
}

#[cfg(test)]
mod tests {
    use super::is_half;

    #[test]
    fn only_the_engines_own_halves_are_removed() {
        let key = "0123456789abcdef0123456789abcdef";
        for name in [".wav.tmp", ".npy.tmp", "-0-1323000.wav.tmp"] {
            assert!(is_half(&format!("{key}{name}")), "{name}");
        }
        for name in [".wav", ".json.tmp", "-x.wav.tmp", "-.wav.tmp", "0.wav.tmp"] {
            assert!(!is_half(&format!("{key}{name}")), "{name}");
        }
        assert!(!is_half("mine.wav.tmp") && !is_half(".tmp"));
    }
}
