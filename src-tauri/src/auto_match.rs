//! Auto-Match's commands (SPEC §4.8.13, Appendix A.1): `hybrid_auto_match` runs the engine's
//! `hybrid.autoMatch` as a job and hands its answer back.
//!
//! The answer is a patch, root-relative JSON Pointers to values, and the `AutoMatchRecord` that
//! says what it was made from. Nothing is written to `project.json` here: the panel applies the
//! patch and the record to the document as one undo step.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::drum_loop::{call_reporting, engine_err, failed, read_document, start, Report};
use crate::engine::{engine_message, Engine};
use crate::separate::commands::project_dir;
use crate::separate::errors::SepError;
use crate::separate::queue::Queues;
use crate::separate::service::Registry;

/// The glue bisect and the analyses of a 4-minute track take seconds; this is for a stuck engine.
const MATCH_TIMEOUT: Duration = Duration::from_secs(300);
/// Hashing three files takes well under a second, after the calls ahead of it.
const HASH_TIMEOUT: Duration = Duration::from_secs(120);

/// `fill` leaves what the user edited (`hybridBus.touched`) alone; `reset` overwrites it too
/// ("Reset & Match", §4.8.13 H3).
fn check_mode(mode: &str) -> Result<&str, SepError> {
    match mode {
        "fill" | "reset" => Ok(mode),
        _ => Err(SepError::new(
            "E_MATCH_BAD_MODE",
            "Auto-Match runs in `fill` or `reset` mode.",
            false,
        )),
    }
}

/// The engine's phases (`aligning`, `analyzing`, `glue`) as the job's `phase`.
fn phase(engine_phase: &str) -> &'static str {
    match engine_phase {
        "aligning" => "aligning",
        "analyzing" => "analyzing",
        "glue" => "fitting-glue",
        _ => "matching",
    }
}

/// `pct` of a job that is `fraction` of the way through, never 100 before the result is in.
pub(crate) fn pct(fraction: f64) -> u32 {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let whole = (fraction.clamp(0.0, 1.0) * 100.0).round() as u32;
    whole.min(99)
}

/// The engine's reply is `{ patch, record }`; anything else is a bug on its side.
fn check_reply(reply: Value) -> Result<Value, SepError> {
    if reply["patch"].is_object() && reply["record"].is_object() {
        Ok(reply)
    } else {
        Err(failed(
            "E_MATCH_FAILED",
            "The engine's Auto-Match reply is incomplete.",
        ))
    }
}

/// Runs Auto-Match on the project as it is saved: the engine reads the document and the files, so
/// the job needs nothing from the UI. Returns `{ patch, record }`.
///
/// # Errors
/// The reason, worded for the user: an unknown mode, no Hybrid Bus or key track, no tempo, or the
/// engine's.
pub fn run(
    engine: &Engine,
    project: &Path,
    mode: &str,
    report: Report<'_>,
) -> Result<Value, SepError> {
    let mode = check_mode(mode)?;
    let doc = read_document(project).map_err(|m| failed("E_MATCH_FAILED", m))?;
    report("aligning", 1);
    let params = json!({ "doc": doc, "projectDir": project, "mode": mode });
    let reply = call_reporting(
        engine,
        "hybrid.autoMatch",
        params,
        MATCH_TIMEOUT,
        &|engine_phase, fraction| report(phase(engine_phase), pct(fraction)),
    )
    .map_err(|e| engine_err("E_MATCH_FAILED", e))?;
    report("done", 99);
    check_reply(reply)
}

/// Matches the drum loop to the guide: timing, swing, bandwidth, tone, loudness, ducking, room
/// and glue (§4.8.13). Progress and the outcome (`{ patch, record }`) arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown. A `mode` that is not `fill` or `reset` ends
/// the job with `job://error` and `E_MATCH_BAD_MODE` (a command's own `Err` is only a message).
#[tauri::command]
pub fn hybrid_auto_match(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    mode: String,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    Ok(start(
        app,
        &queues,
        &registry,
        "analyze",
        &project_id,
        move |report| run(&engine, &project, &mode, report),
    ))
}

/// Auto-Match's `inputsHash` for `doc`, which need not be saved.
///
/// # Errors
/// The engine's message: no Hybrid Bus, no key track, no tempo, or a missing file.
pub fn inputs_hash(engine: &Engine, project: &Path, doc: &Value) -> Result<String, String> {
    let params = json!({ "doc": doc, "projectDir": project });
    let reply = engine
        .call_with_timeout("hybrid.inputsHash", params, HASH_TIMEOUT)
        .map_err(engine_message)?;
    reply["inputsHash"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "The engine's reply has no `inputsHash`.".to_owned())
}

/// The `inputsHash` a match of the document as the UI has it now would record: a different one
/// from the last match's means that its inputs changed.
///
/// # Errors
/// A user-facing message (see [`inputs_hash`]).
#[tauri::command]
pub async fn hybrid_inputs_hash(
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    doc: Value,
) -> Result<String, String> {
    let project = project_dir(doc["id"].as_str().unwrap_or_default())?;
    let (engine, queues) = (Arc::clone(&engine), Arc::clone(&queues));
    tauri::async_runtime::spawn_blocking(move || {
        queues.engine.run(|| inputs_hash(&engine, &project, &doc))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineError;

    #[test]
    fn only_fill_and_reset_are_modes() {
        assert_eq!(check_mode("fill").unwrap(), "fill");
        assert_eq!(check_mode("reset").unwrap(), "reset");
        for bad in ["", "Fill", "overwrite", "fill "] {
            assert_eq!(
                check_mode(bad).unwrap_err().code,
                "E_MATCH_BAD_MODE",
                "{bad}"
            );
        }
    }

    #[test]
    fn the_engines_phases_are_the_jobs() {
        assert_eq!(phase("aligning"), "aligning");
        assert_eq!(phase("analyzing"), "analyzing");
        assert_eq!(phase("glue"), "fitting-glue");
        assert_eq!(phase("something new"), "matching");
    }

    #[test]
    fn progress_is_a_whole_percent_that_is_not_done_until_the_result_is() {
        assert_eq!(pct(0.0), 0);
        assert_eq!(pct(0.2), 20);
        assert_eq!(pct(0.555), 56);
        assert_eq!(pct(1.0), 99);
        assert_eq!(pct(7.0), 99);
        assert_eq!(pct(-1.0), 0);
    }

    #[test]
    fn a_reply_without_a_patch_and_a_record_is_a_failure() {
        let ok =
            json!({ "patch": { "/hybridBus/glue/enabled": true }, "record": { "version": 1 } });
        assert_eq!(check_reply(ok.clone()).unwrap(), ok);
        for bad in [
            json!({}),
            json!({ "patch": {} }),
            json!({ "patch": [], "record": {} }),
        ] {
            assert_eq!(check_reply(bad).unwrap_err().code, "E_MATCH_FAILED");
        }
    }

    #[test]
    fn the_engines_own_words_reach_the_user() {
        let err = engine_err(
            "E_MATCH_FAILED",
            EngineError::Rpc {
                code: -32065,
                message: "This project has no Hybrid Bus to match.".into(),
            },
        );
        assert_eq!(err.message, "This project has no Hybrid Bus to match.");
        assert!(engine_err("E_MATCH_FAILED", EngineError::Crashed)
            .message
            .contains("engine"));
    }
}
